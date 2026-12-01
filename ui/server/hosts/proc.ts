// Process plumbing shared by the local and ssh connections: Bun.spawn wrapped as `Proc`
// (line callbacks, group kill) and a buffered `run` for short commands.
import type { ExecOptions, ExecResult, Proc } from "../core/services.ts";

/** Splits a byte stream into lines; the last partial line is flushed at the end. */
async function pumpLines(stream: ReadableStream<Uint8Array> | null | undefined, emit: (line: string) => void): Promise<void> {
  if (!stream) return;
  const dec = new TextDecoder();
  let buf = "";
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        emit(line);
      }
    }
  } catch { /* stream closed under us (killed) */ }
  buf += dec.decode();
  if (buf) emit(buf.replace(/\r$/, ""));
}

/** A listener list that buffers what arrives before the first listener registers. */
function lineHub() {
  const fns: ((l: string) => void)[] = [];
  const early: string[] = [];
  return {
    on(fn: (l: string) => void) {
      fns.push(fn);
      if (fns.length === 1) for (const l of early.splice(0)) fn(l);
    },
    emit(l: string) {
      if (!fns.length) { early.push(l); return; }
      for (const fn of fns) { try { fn(l); } catch { /* a listener never breaks the pump */ } }
    },
  };
}

/** The server's own settings, never inherited by what it spawns (harnesses, scripts, ssh). */
export const SERVER_ONLY_ENV = ["FACTORY_VAULT_KEY", "FACTORY_SECRETS_BACKEND", "FACTORY_HOME", "FACTORY_PORT", "FACTORY_AGENT_PORT"];

/**
 * Per-run variables the engine sets for each step it spawns. When the server itself runs inside
 * a factory step (tests started by `factory check`, a dev server started by an agent), the outer
 * run's values must not leak into what this server spawns: a step only gets the ones its own
 * engine sets (e.g. a stray FACTORY_REVIEW_LANE would turn every step into a review lane).
 */
export const RUN_ENV = [
  "FACTORY_URL", "FACTORY_RUN_TOKEN", "FACTORY_RUN_ID", "FACTORY_PROJECT", "FACTORY_PROJECT_ROOT",
  "FACTORY_OUT_DIR", "FACTORY_BASE_BRANCH", "FACTORY_BASE_REF", "FACTORY_TASK", "FACTORY_TASK_TITLE",
  "FACTORY_BRANCH", "FACTORY_STEP", "FACTORY_ITERATION", "FACTORY_REVIEW_LANE",
];

/** The server's environment minus SERVER_ONLY_ENV and inherited RUN_ENV, plus `env` (the run vars the engine sets on purpose). */
export function mergedEnv(env?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && !SERVER_ONLY_ENV.includes(k) && !RUN_ENV.includes(k)) out[k] = v;
  }
  return { ...out, ...(env ?? {}) };
}

/** Spawns argv as its own process group so kill() takes its children with it. */
export function spawnProc(argv: string[], opts: ExecOptions = {}): Proc {
  const out = lineHub();
  const err = lineHub();
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(argv, {
      cwd: opts.cwd,
      env: mergedEnv(opts.env),
      stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (e) {
    const msg = `cannot start ${argv[0]}: ${(e as Error).message}`;
    return {
      pid: null,
      onStdoutLine() {},
      onStderrLine(fn) { fn(msg); },
      exited: Promise.resolve(127),
      kill() {},
    };
  }
  const pumps = Promise.all([
    pumpLines(child.stdout as ReadableStream<Uint8Array>, out.emit),
    pumpLines(child.stderr as ReadableStream<Uint8Array>, err.emit),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const kill = (signal: NodeJS.Signals = "SIGTERM") => {
    try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
  };
  if (opts.timeoutMs) timer = setTimeout(() => kill("SIGKILL"), opts.timeoutMs);
  const exited = Promise.all([child.exited, pumps]).then(([code]) => {
    if (timer) clearTimeout(timer);
    return typeof code === "number" ? code : 1;
  });
  return { pid: child.pid, onStdoutLine: out.on, onStderrLine: err.on, exited, kill };
}

/** Runs argv to completion and buffers its output. A missing binary is exit 127, never a throw. */
export async function runProc(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const p = spawnProc(argv, opts);
  const out: string[] = [];
  const err: string[] = [];
  p.onStdoutLine((l) => out.push(l));
  p.onStderrLine((l) => err.push(l));
  const code = await p.exited;
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

/** POSIX single-quote quoting for one shell word. */
export function shq(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
