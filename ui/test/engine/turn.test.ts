import { describe, expect, it } from "bun:test";
import type { ExecOptions, Harness, HostConn, Proc } from "../../server/core/services.ts";
import { runTurn } from "../../server/engine/turn.ts";
import { claudeHarness } from "../../server/harness/claude.ts";
import { codexHarness } from "../../server/harness/index.ts";

/** A conn whose spawn records its options and exits 0 with no output. */
function recordingConn(): { conn: HostConn; spawns: ExecOptions[] } {
  const spawns: ExecOptions[] = [];
  const proc: Proc = { pid: 1, onStdoutLine() {}, onStderrLine() {}, exited: Promise.resolve(0), kill() {} };
  const conn = { spawn: (_argv: string[], opts: ExecOptions = {}) => { spawns.push(opts); return proc; } } as unknown as HostConn;
  return { conn, spawns };
}

const spec = (harness: "claude-code" | "codex") => ({ runner: { harness, model: "default", effort: "high" as const }, prompt: "p", cwd: "/w" });

describe("runTurn env", () => {
  it("gives every Claude Code turn CLAUDE_CODE_ARTIFACT=1 under the run env", async () => {
    const { conn, spawns } = recordingConn();
    await runTurn(conn, claudeHarness(), spec("claude-code"), { env: { FACTORY_RUN_ID: "r1" } });
    await runTurn(conn, claudeHarness(), { ...spec("claude-code"), readOnly: true });   // preflight passes no run env
    expect(spawns[0].env).toEqual({ CLAUDE_CODE_ARTIFACT: "1", FACTORY_RUN_ID: "r1" });
    expect(spawns[1].env).toEqual({ CLAUDE_CODE_ARTIFACT: "1" });
  });
  it("lets the run env win on a clash", async () => {
    const { conn, spawns } = recordingConn();
    await runTurn(conn, claudeHarness(), spec("claude-code"), { env: { CLAUDE_CODE_ARTIFACT: "0" } });
    expect(spawns[0].env).toEqual({ CLAUDE_CODE_ARTIFACT: "0" });
  });
  it("adds nothing for a harness without env, and passes no env when there is none", async () => {
    const { conn, spawns } = recordingConn();
    await runTurn(conn, codexHarness(), spec("codex"), { env: { A: "1" } });
    await runTurn(conn, codexHarness(), spec("codex"));
    const bare: Harness = { ...codexHarness(), env: () => ({}) };
    await runTurn(conn, bare, spec("codex"));
    expect(spawns.map((s) => s.env)).toEqual([{ A: "1" }, undefined, undefined]);
  });
});
