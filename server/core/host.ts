import type { Subprocess } from "bun";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
}

export type PipedSubprocess = Subprocess<"ignore", "pipe", "pipe">;

/**
 * HostAdapter abstraction seam: Phase 1 uses LocalHostAdapter;
 * Phase 2 SSH remote hosts plug in cleanly behind this interface.
 */
export interface HostAdapter {
  readonly id: string;
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  spawn(argv: string[], opts?: { cwd?: string; env?: Record<string, string | undefined> }): PipedSubprocess;
}

export function cleanEnv(extra?: Record<string, string | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) merged[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
  }
  return merged;
}

export class LocalHostAdapter implements HostAdapter {
  readonly id = "local";

  async exec(argv: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const started = Date.now();
    const proc = Bun.spawn(argv, {
      cwd: opts.cwd,
      env: cleanEnv(opts.env),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.pid) opts.onSpawn?.(proc.pid);

    let timedOut = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const killProc = () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    };
    const onAbort = () => {
      aborted = true;
      killProc();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProc();
      }, opts.timeoutMs);
    }

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timer) clearTimeout(timer);
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);

    return {
      exitCode: aborted ? 130 : timedOut ? 124 : exitCode,
      stdout,
      stderr: timedOut ? `${stderr}\n[timed out after ${opts.timeoutMs}ms]`.trim() : stderr,
      durationMs: Date.now() - started,
    };
  }

  spawn(argv: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): PipedSubprocess {
    return Bun.spawn(argv, {
      cwd: opts.cwd,
      env: cleanEnv(opts.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  }
}

export const localHost = new LocalHostAdapter();
