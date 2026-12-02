// One harness turn on a host: spawn the harness's argv, parse stdout lines in order, collect the result.
import type { Harness, HarnessEvent, HostConn, Proc, TurnSpec } from "../core/services.ts";

export interface TurnResult {
  code: number;
  session: string | null;
  stderr: string[];
  /** Every text event, in order (preflight answers are read from here). */
  texts: string[];
}

export interface TurnHooks {
  env?: Record<string, string>;
  timeoutMs?: number;
  onSpawn?: (p: Proc) => void;
  /** Called in stdout order; awaited before the next line is handled. */
  onEvent?: (ev: HarnessEvent) => void | Promise<void>;
}

export async function runTurn(conn: HostConn, harness: Harness, spec: TurnSpec, hooks: TurnHooks = {}): Promise<TurnResult> {
  const argv = harness.command(spec);
  const merged = { ...(harness.env?.(spec) ?? {}), ...(hooks.env ?? {}) };
  const env = Object.keys(merged).length ? merged : undefined;
  const proc = conn.spawn(argv, { cwd: spec.cwd, env, timeoutMs: hooks.timeoutMs });
  hooks.onSpawn?.(proc);
  const out: TurnResult = { code: 1, session: spec.resumeSession ?? null, stderr: [], texts: [] };
  let chain: Promise<void> = Promise.resolve();
  proc.onStdoutLine((line) => {
    chain = chain.then(async () => {
      let evs: HarnessEvent[] = [];
      try { evs = harness.parse(line); } catch { evs = []; }
      for (const ev of evs) {
        if (ev.kind === "session" && ev.sessionId) out.session = ev.sessionId;
        if (ev.kind === "text" && ev.text) out.texts.push(ev.text);
        if (ev.kind === "done" && ev.text && !out.texts.includes(ev.text)) out.texts.push(ev.text);
        try { await hooks.onEvent?.(ev); } catch (e) { console.error("[engine] event handler:", e); }
      }
    });
  });
  proc.onStderrLine((line) => {
    out.stderr.push(line);
    if (out.stderr.length > 40) out.stderr.shift();
  });
  out.code = await proc.exited;
  await chain;
  return out;
}
