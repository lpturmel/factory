import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBus } from "../../server/core/bus.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Services, TurnSpec } from "../../server/core/services.ts";
import { CLAUDE_MCP_READ_TOOLS, CLAUDE_TURN_ENV } from "../../server/harness/claude.ts";
import { antigravityHarness, claudeHarness, codexHarness, createHarnesses, readAntigravityConfig } from "../../server/harness/index.ts";
import { createHosts } from "../../server/hosts/index.ts";

const spec = (p: Partial<TurnSpec> = {}): TurnSpec => ({
  runner: { harness: "claude-code", model: "opus", effort: "high" }, prompt: "# Factory step: do it", cwd: "/w", ...p,
});

describe("claude-code adapter", () => {
  const h = claudeHarness();
  it("builds a stream-json command with acceptEdits and the worktree tools", () => {
    const argv = h.command(spec({ extraArgs: ["--add-dir", "/x"] }));
    expect(argv.slice(0, 6)).toEqual(["claude", "-p", "# Factory step: do it", "--output-format", "stream-json", "--verbose"]);
    expect(argv).toContain("--model");
    expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(argv.find((a) => a.startsWith("--allowedTools="))).toBe("--allowedTools=Bash,Read,Edit,MultiEdit,Write,Glob,Grep,TodoWrite,mcp__claude_ai_Claude_Docs__read,mcp__claude_ai_Claude_Docs__query,mcp__claude_ai_Claude_Docs__guide");
    expect(argv.slice(-2)).toEqual(["--add-dir", "/x"]);
    expect(argv).not.toContain("--resume");
  });
  it("resumes, omits a default model, and uses plan mode for read-only turns", () => {
    const argv = h.command(spec({ runner: { harness: "claude-code", model: "default", effort: "max" }, resumeSession: "abc", readOnly: true }));
    expect(argv).not.toContain("--model");
    expect(argv[argv.indexOf("--resume") + 1]).toBe("abc");
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(argv.find((a) => a.startsWith("--allowedTools="))).toBe("--allowedTools=Read,Glob,Grep,mcp__claude_ai_Claude_Docs__read,mcp__claude_ai_Claude_Docs__query,mcp__claude_ai_Claude_Docs__guide");
  });
  const allowed = (argv: string[]) => {
    const flags = argv.filter((a) => a.startsWith("--allowedTools"));
    expect(flags.length).toBe(1);
    return flags[0]!.slice("--allowedTools=".length).split(",");
  };
  const DOCS_WRITE = ["batch", "update", "create", "delete", "export"].map((t) => `mcp__claude_ai_Claude_Docs__${t}`);
  it("allows only the Claude Docs read tools by default, never a write tool or the whole server", () => {
    expect(CLAUDE_MCP_READ_TOOLS).toEqual(["mcp__claude_ai_Claude_Docs__read", "mcp__claude_ai_Claude_Docs__query", "mcp__claude_ai_Claude_Docs__guide"]);
    for (const readOnly of [true, false]) {
      const tools = allowed(h.command(spec({ readOnly })));
      for (const t of [...DOCS_WRITE, "mcp__claude_ai_Claude_Docs", "WebFetch"]) expect(tools).not.toContain(t);
      expect(tools.slice(-3)).toEqual(CLAUDE_MCP_READ_TOOLS);
    }
    const ro = allowed(h.command(spec({ readOnly: true })));
    expect(ro).toEqual(["Read", "Glob", "Grep", ...CLAUDE_MCP_READ_TOOLS]);
    for (const t of ["Bash", "Edit", "MultiEdit", "Write", "TodoWrite"]) expect(ro).not.toContain(t);
  });
  it("merges a project's extra tools into the one --allowedTools value on write turns", () => {
    const argv = h.command(spec({ allowedTools: ["mcp__figma", "Read", "WebFetch"], extraArgs: ["--add-dir", "/x"] }));
    expect(allowed(argv)).toEqual(["Bash", "Read", "Edit", "MultiEdit", "Write", "Glob", "Grep", "TodoWrite", ...CLAUDE_MCP_READ_TOOLS, "mcp__figma", "WebFetch"]);
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(argv.slice(-2)).toEqual(["--add-dir", "/x"]);
  });
  it("merges a project's extra tools into the one --allowedTools value on read-only turns", () => {
    const argv = h.command(spec({ readOnly: true, allowedTools: ["mcp__figma", "mcp__claude_ai_Claude_Docs__read"] }));
    expect(allowed(argv)).toEqual(["Read", "Glob", "Grep", ...CLAUDE_MCP_READ_TOOLS, "mcp__figma"]);
    expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("plan");
  });
  it("turns on the built-in Artifact tools on every turn kind; other harnesses set no env", () => {
    for (const readOnly of [true, false]) expect(h.env!(spec({ readOnly }))).toEqual({ CLAUDE_CODE_ARTIFACT: "1" });
    expect(CLAUDE_TURN_ENV).toEqual({ CLAUDE_CODE_ARTIFACT: "1" });
    expect(codexHarness().env).toBeUndefined();
    expect(antigravityHarness("/nope.md").env).toBeUndefined();
  });
  it("drops empty or comma-bearing extra tool entries", () => {
    expect(allowed(h.command(spec({ readOnly: true, allowedTools: [" mcp__x ", "", "A,B"] })))).toEqual(["Read", "Glob", "Grep", ...CLAUDE_MCP_READ_TOOLS, "mcp__x"]);
  });
  it("parses stream-json lines", () => {
    expect(h.parse(JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "claude-haiku-5-5" }))).toEqual([{ kind: "session", sessionId: "s1", text: "model claude-haiku-5-5" }]);
    expect(h.parse(JSON.stringify({ type: "system", subtype: "hook_started", session_id: "s1" }))).toEqual([]);
    expect(h.parse(JSON.stringify({ type: "assistant", message: { content: [
      { type: "thinking", thinking: "hmm" }, { type: "text", text: "OK" }, { type: "tool_use", name: "Bash", input: { command: "ls -la" } },
    ] } }))).toEqual([{ kind: "text", text: "OK" }, { kind: "tool", text: "Bash ls -la" }]);
    expect(h.parse(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: [{ type: "text", text: "file.txt" }] }] } })))
      .toEqual([{ kind: "tool-result", text: "file.txt" }]);
    const res = h.parse(JSON.stringify({ type: "result", subtype: "success", session_id: "s1", total_cost_usd: 0.0825, usage: { input_tokens: 2, cache_creation_input_tokens: 20011, cache_read_input_tokens: 24748, output_tokens: 4 }, result: "OK" }));
    expect(res[0]).toEqual({ kind: "usage", costUsd: 0.0825, tokens: { input: 2, output: 4, cacheRead: 24748, cacheWrite: 20011 }, sessionId: "s1" });
    expect(res.at(-1)).toEqual({ kind: "done", text: "OK", sessionId: "s1" });
    expect(h.parse(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, session_id: "s1" })).some((e) => e.kind === "error")).toBe(true);
    const rl = h.parse(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: {
      five_hour: { utilization: 0.23, resetsAt: 1796149200 }, seven_day: { utilization: 0.03, resetsAt: 1796734800 },
    } } }));
    expect(rl).toEqual([{ kind: "usage", limits: [
      { label: "5-hour session", usedPercent: 23, resetsAt: "2026-12-01T18:20:00Z" },
      { label: "Weekly", usedPercent: 3, resetsAt: "2026-12-08T13:00:00Z" },
    ] }]);
    expect(h.parse("not json")).toEqual([{ kind: "text", text: "not json" }]);
    expect(h.parse("")).toEqual([]);
  });
});

describe("codex adapter", () => {
  const h = codexHarness();
  const cx = (p: Partial<TurnSpec> = {}) => spec({ runner: { harness: "codex", model: "default", effort: "high" }, ...p });
  it("builds `codex exec --json` with the workspace-write sandbox", () => {
    const argv = h.command(cx({ extraArgs: ["--enable", "x"] }));
    expect(argv.slice(0, 3)).toEqual(["codex", "exec", "--json"]);
    expect(argv).not.toContain("-m");
    expect(argv).toContain("model_reasoning_effort=high");
    expect(argv[argv.indexOf("-C") + 1]).toBe("/w");
    expect(argv[argv.indexOf("--sandbox") + 1]).toBe("workspace-write");
    expect(argv).toContain("--skip-git-repo-check");
    expect(argv).toContain("sandbox_workspace_write.network_access=true");
    expect(argv.at(-1)).toBe("# Factory step: do it");
    expect(argv.slice(-3, -1)).toEqual(["--enable", "x"]);
  });
  it("resumes with `codex exec resume <id>` and a model when given", () => {
    const argv = h.command(cx({ runner: { harness: "codex", model: "gpt-x", effort: "low" }, resumeSession: "t-1" }));
    expect(argv.slice(0, 4)).toEqual(["codex", "exec", "resume", "--json"]);
    expect(argv[argv.indexOf("-m") + 1]).toBe("gpt-x");
    expect(argv).toContain('sandbox_mode="workspace-write"');
    expect(argv).not.toContain("-C");
    expect(argv.slice(-2)).toEqual(["t-1", "# Factory step: do it"]);
  });
  it("read-only turns use the read-only sandbox", () => {
    const argv = h.command(cx({ readOnly: true }));
    expect(argv[argv.indexOf("--sandbox") + 1]).toBe("read-only");
    expect(argv).not.toContain("sandbox_workspace_write.network_access=true");
  });
  it("parses exec --json events", () => {
    expect(h.parse('{"type":"thread.started","thread_id":"01a2"}')).toEqual([{ kind: "session", sessionId: "01a2" }]);
    expect(h.parse('{"type":"turn.started"}')).toEqual([]);
    expect(h.parse('{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK"}}')).toEqual([{ kind: "text", text: "OK" }]);
    expect(h.parse('{"type":"item.started","item":{"type":"command_execution","command":"bash -lc ls"}}')).toEqual([{ kind: "tool", text: "shell bash -lc ls" }]);
    expect(h.parse('{"type":"item.completed","item":{"type":"command_execution","command":"ls","aggregated_output":"a\\nb","exit_code":0}}')).toEqual([{ kind: "tool-result", text: "exit 0: a\nb" }]);
    expect(h.parse('{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"a.ts","kind":"update"}]}}')).toEqual([{ kind: "tool", text: "edit update a.ts" }]);
    expect(h.parse('{"type":"item.completed","item":{"type":"reasoning","text":"…"}}')).toEqual([]);
    expect(h.parse('{"type":"turn.completed","usage":{"input_tokens":27177,"cached_input_tokens":3,"output_tokens":5}}')).toEqual([
      { kind: "usage", tokens: { input: 27177, output: 5, cacheRead: 3, cacheWrite: undefined } }, { kind: "done" },
    ]);
    expect(h.parse('{"type":"turn.failed","error":{"message":"boom"}}')[0]).toEqual({ kind: "error", text: "boom" });
    expect(h.parse('{"type":"error","message":"reconnecting"}')).toEqual([{ kind: "error", text: "reconnecting" }]);
  });
  it("surfaces token_count rate limits in every wrapper", () => {
    const rl = { primary: { used_percent: 1, window_minutes: 10080, resets_at: 1796399609 }, secondary: { used_percent: 40, window_minutes: 300, resets_in_seconds: 60 } };
    const want = [{ label: "Weekly", usedPercent: 1, resetsAt: "2026-12-04T15:53:29Z" }];
    for (const line of [
      { type: "event_msg", payload: { type: "token_count", info: {}, rate_limits: rl } },
      { id: "0", msg: { type: "token_count", rate_limits: rl } },
      { type: "token_count", rate_limits: rl },
    ]) {
      const evs = h.parse(JSON.stringify(line));
      expect(evs.length).toBe(1);
      expect(evs[0].kind).toBe("usage");
      expect(evs[0].limits![0]).toEqual(want[0]);
      expect(evs[0].limits![1].label).toBe("5-hour session");
      expect(evs[0].limits![1].usedPercent).toBe(40);
      expect(evs[0].limits![1].resetsAt).not.toBeNull();
    }
    expect(h.parse('{"type":"event_msg","payload":{"type":"token_count","info":{}}}')).toEqual([]);
  });
});

describe("antigravity adapter", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-ag-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const settings = join(dir, "settings.md");

  const ag = (p: Partial<TurnSpec> = {}) => spec({ runner: { harness: "antigravity", model: "default", effort: "high" }, ...p });
  it("drives agy natively without settings", () => {
    const h = antigravityHarness(join(dir, "missing.md"));
    expect(h.command(ag())).toEqual(["agy", "-p", "# Factory step: do it", "--output-format", "stream-json", "--effort", "high", "--dangerously-skip-permissions"]);
    expect(h.versionCommand()).toEqual(["agy", "--version"]);
  });
  it("builds write turns with a model, extra args last, and no plan mode", () => {
    const argv = antigravityHarness(join(dir, "missing.md")).command(ag({ runner: { harness: "antigravity", model: "gemini-x", effort: "max" }, extraArgs: ["--foo", "bar"] }));
    expect(argv.slice(0, 5)).toEqual(["agy", "-p", "# Factory step: do it", "--output-format", "stream-json"]);
    expect(argv[argv.indexOf("--model") + 1]).toBe("gemini-x");
    expect(argv[argv.indexOf("--effort") + 1]).toBe("max");
    expect(argv).toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("--mode");
    expect(argv).not.toContain("--conversation");
    expect(argv.slice(-2)).toEqual(["--foo", "bar"]);
  });
  it("uses plan mode without skipping permissions for read-only turns, and resumes a conversation", () => {
    const argv = antigravityHarness(join(dir, "missing.md")).command(ag({ readOnly: true, resumeSession: "c42" }));
    expect(argv[argv.indexOf("--mode") + 1]).toBe("plan");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("--model");
    expect(argv[argv.indexOf("--conversation") + 1]).toBe("c42");
  });
  it("parses agy stream-json", () => {
    const h = antigravityHarness(join(dir, "missing.md"));
    const L = (o: unknown) => h.parse(JSON.stringify(o));
    const step = (s: Record<string, unknown>) => L({ event: "step_update", step_update: { conversation_id: "c1", ...s } });
    expect(L({ event: "init", conversation_id: "c1", init: { cwd: "/w", tools: [], permission_mode: "request-review" } })).toEqual([{ kind: "session", sessionId: "c1" }]);
    expect(step({ step_index: 1, state: "DONE", step_type: "agent_response", duration_seconds: 3.8, usage: { input_tokens: 1 } })).toEqual([]);
    expect(step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "/tmp/x/a.txt" } } }))
      .toEqual([{ kind: "tool", text: "read_file /tmp/x/a.txt" }]);
    expect(step({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "/tmp/x/a.txt" }, output: "1 lines, 6 bytes" } }))
      .toEqual([{ kind: "tool-result", text: "1 lines, 6 bytes" }]);
    expect(step({ step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "echo hi > b.txt" } } }))
      .toEqual([{ kind: "tool", text: "run_command echo hi > b.txt" }]);
    expect(step({ step_index: 3, state: "ERROR", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "echo hi > b.txt" }, error: { type: "TOOL_ERROR", message: "permission check failed" } } }))
      .toEqual([{ kind: "tool-result", text: "permission check failed (error)" }]);
    expect(step({ step_index: 4, state: "ACTIVE", step_type: "agent_response", text_delta: "hel" })).toEqual([]);
    expect(step({ step_index: 4, state: "ACTIVE", step_type: "agent_response", text_delta: "lo" })).toEqual([]);
    expect(step({ step_index: 4, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: {} })).toEqual([{ kind: "text", text: "hello" }]);
    const res = L({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "hello\n", num_turns: 1, usage: { input_tokens: 18632, output_tokens: 278, thinking_tokens: 214, cache_read_tokens: 14225, total_tokens: 18910 } } });
    expect(res).toEqual([
      { kind: "usage", tokens: { input: 18632, output: 278, cacheRead: 14225 }, sessionId: "c1" },
      { kind: "done", text: "hello", sessionId: "c1" },
    ]);
    expect(L({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "", usage: {} } }).at(-1)).toEqual({ kind: "done", text: undefined, sessionId: "c1" });
    const denied = L({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "x", usage: {}, denied_actions: [{ action: "command", display_name: "Bash" }] } });
    expect(denied.map((e) => e.kind)).toEqual(["usage", "error", "done"]);
    expect(denied[1]!.text).toContain("Bash");
    const failed = L({ event: "result", result: { conversation_id: "c1", status: "ERROR", response: "", usage: {} } });
    expect(failed.map((e) => e.kind)).toEqual(["usage", "error", "done"]);
    expect(h.parse("jetski: no output produced")).toEqual([{ kind: "text", text: "jetski: no output produced" }]);
    expect(h.parse("   ")).toEqual([]);
    expect(L({ event: "something_new", x: 1 })).toEqual([]);
  });
  it("keeps text deltas of interleaved conversations apart and drops them on result", () => {
    const h = antigravityHarness(join(dir, "missing.md"));
    const d = (cid: string, idx: number, state: string, text_delta?: string) =>
      h.parse(JSON.stringify({ event: "step_update", step_update: { conversation_id: cid, step_index: idx, state, step_type: "agent_response", text_delta } }));
    d("a", 1, "ACTIVE", "alpha ");
    d("b", 1, "ACTIVE", "beta ");
    d("a", 1, "ACTIVE", "one");
    expect(d("b", 1, "DONE", "two")).toEqual([{ kind: "text", text: "beta two" }]);
    expect(d("a", 1, "DONE")).toEqual([{ kind: "text", text: "alpha one" }]);
    d("a", 2, "ACTIVE", "stale");
    h.parse(JSON.stringify({ event: "result", result: { conversation_id: "a", status: "SUCCESS", response: "", usage: {} } }));
    expect(d("a", 2, "DONE")).toEqual([]);
  });
  it("fills the command template from settings.md (nested or dotted key, array or string)", () => {
    writeFileSync(settings, `---\nharness:\n  antigravity:\n    command: ["agy", "run", "-m", "{model}", "--cwd", "{cwd}", "{prompt}"]\n    resume: agy resume {session} {prompt}\n---\n`);
    const h = antigravityHarness(settings);
    expect(h.command(spec({ runner: { harness: "antigravity", model: "gem", effort: "low" } }))).toEqual(["agy", "run", "-m", "gem", "--cwd", "/w", "# Factory step: do it"]);
    expect(h.command(spec({ resumeSession: "s9" }))).toEqual(["agy", "resume", "s9", "# Factory step: do it"]);
    expect(h.versionCommand()).toEqual(["agy", "--version"]);
    writeFileSync(settings, `---\n"harness.antigravity.command": "ag2 {prompt}"\n---\n`);
    expect(readAntigravityConfig(settings).command).toEqual(["ag2", "{prompt}"]);
  });
  it("treats plain lines as text and understands JSON lines", () => {
    const h = antigravityHarness(settings);
    expect(h.parse("Working on it")).toEqual([{ kind: "text", text: "Working on it" }]);
    expect(h.parse('{"session_id":"x","text":"hi"}')).toEqual([{ kind: "session", sessionId: "x" }, { kind: "text", text: "hi" }]);
    expect(h.parse("   ")).toEqual([]);
  });
  it("is reported not installed when its binary is missing", async () => {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "settings.md"), `---\nharness:\n  antigravity:\n    command: ["definitely-not-a-binary-xyz", "{prompt}"]\n---\n`);
    const s = { paths: makePaths(home), bus: makeBus(), port: 1 } as Services;
    s.hosts = createHosts(s);
    s.harnesses = createHarnesses(s);
    const list = await s.harnesses.list();
    expect(list.map((x) => x.id)).toEqual(["claude-code", "codex", "antigravity"]);
    expect(list.find((x) => x.id === "antigravity")!.installed).toBe(false);
    expect(s.harnesses.parseRunner("codex/default/high")).toEqual({ harness: "codex", model: "default", effort: "high" });
    expect(s.harnesses.formatRunner({ harness: "codex", model: "m", effort: "low" })).toBe("codex/m/low");
  });
});
