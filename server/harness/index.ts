import type { HarnessId, HarnessInfo } from "../../shared/types.ts";
import { localHost } from "../core/host.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { antigravityAdapter } from "./antigravity.ts";
import { clip, type HarnessAdapter, type HarnessEvent, type TurnSpec } from "./types.ts";

export type { HarnessAdapter, HarnessEvent, TurnSpec };

const ADAPTERS: Record<HarnessId, HarnessAdapter> = {
  "claude-code": claudeAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
};

export function getHarness(id: HarnessId): HarnessAdapter {
  const a = ADAPTERS[id];
  if (!a) throw new Error(`Unknown harness: ${id}`);
  return a;
}

export async function listHarnesses(): Promise<HarnessInfo[]> {
  const ids: HarnessId[] = ["claude-code", "codex", "antigravity"];
  return Promise.all(
    ids.map(async (id) => {
      const a = ADAPTERS[id];
      try {
        const res = await localHost.exec(a.versionCommand(), { timeoutMs: 5000 });
        const version = res.exitCode === 0 ? res.stdout.trim().split(/\r?\n/)[0] || "installed" : null;
        return a.info(res.exitCode === 0, version);
      } catch {
        return a.info(false, null);
      }
    }),
  );
}

export interface TurnRunResult {
  costUsd?: number;
  exitCode: number;
  sessionId?: string;
  finalText: string;
  allText: string;
  error?: string;
  pid: number;
}

export interface TurnCallbacks {
  onSpawn?: (pid: number) => void;
  onEvent?: (ev: HarnessEvent) => void;
  signal?: AbortSignal;
}

/**
 * Spawns a harness CLI turn and streams normalized NDJSON events line by line.
 * Supports clean abort via AbortSignal (kills child process).
 */
export async function runHarnessTurn(spec: TurnSpec, cb: TurnCallbacks = {}): Promise<TurnRunResult> {
  const adapter = getHarness(spec.runner.harness);
  const argv = adapter.command(spec);
  const parser = adapter.createParser();
  const env = {
    ...(adapter.env?.() ?? {}),
    ...(spec.env ?? {}),
  };

  const proc = localHost.spawn(argv, { cwd: spec.cwd, env });
  cb.onSpawn?.(proc.pid);

  const onAbort = () => {
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  };
  if (cb.signal) {
    if (cb.signal.aborted) onAbort();
    else cb.signal.addEventListener("abort", onAbort, { once: true });
  }

  let sessionId = spec.resumeSession;
  const textChunks: string[] = [];
  let costUsd: number | undefined;
  let doneText = "";
  let errorText = "";
  let doneSeen = false;
  let doneIsError = false;

  const handleEvent = (ev: HarnessEvent) => {
    if (ev.costUsd != null) costUsd = ev.costUsd;
    if (ev.sessionId) sessionId = ev.sessionId;
    if (ev.kind === "text" && ev.text) textChunks.push(ev.text);
    if (ev.kind === "done") {
      doneSeen = true;
      if (ev.isError) {
        doneIsError = true;
      } else {
        doneIsError = false;
        errorText = "";
        if (ev.text) doneText = ev.text;
      }
    }
    if (ev.kind === "error" && ev.text) errorText = ev.text;
    cb.onEvent?.(ev);
  };

  const readStdout = async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        for (const ev of parser(line)) handleEvent(ev);
      }
    }
    if (buf.trim()) {
      for (const ev of parser(buf)) handleEvent(ev);
    }
  };

  const readStderr = new Response(proc.stderr).text();
  const [, stderr, exitCode] = await Promise.all([readStdout(), readStderr, proc.exited]);
  if (cb.signal) cb.signal.removeEventListener("abort", onAbort);

  const allText = textChunks.join("\n\n").trim();
  const failed = doneIsError || exitCode !== 0 || (!doneSeen && Boolean(errorText));
  const finalText = failed ? "" : (doneText || textChunks[textChunks.length - 1] || allText).trim();
  const error = failed
    ? errorText || stderr.trim() || (allText ? clip(allText, 1500) : "") || `Harness exited with code ${exitCode}`
    : undefined;

  return {
    exitCode,
    costUsd,
    sessionId,
    finalText,
    allText,
    error,
    pid: proc.pid,
  };
}
