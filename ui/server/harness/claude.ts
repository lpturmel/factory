// Claude Code adapter: `claude -p --output-format stream-json --verbose`, parsed line by line.
import type { Harness, HarnessEvent, TurnSpec } from "../core/services.ts";
import type { UsageWindow } from "../../src/shared/model.ts";
import { EFFORTS } from "../../src/shared/model.ts";
import { clip, describeInput, epochToIso, toolResultText } from "./util.ts";

/** Tools a background turn may use without a prompt: everything it needs inside the worktree. */
export const CLAUDE_WRITE_TOOLS = ["Bash", "Read", "Edit", "MultiEdit", "Write", "Glob", "Grep", "TodoWrite"];
export const CLAUDE_READ_TOOLS = ["Read", "Glob", "Grep"];
/**
 * Claude Docs tools that only read, allowed on every turn so a step can open a Claude Docs link (other
 * artifacts go through the built-in Artifact tool, see CLAUDE_TURN_ENV). Never a whole-server `mcp__claude_ai_Claude_Docs` rule: that would also allow
 * `batch`, `update`, `create` and `delete`.
 */
export const CLAUDE_MCP_READ_TOOLS = ["mcp__claude_ai_Claude_Docs__read", "mcp__claude_ai_Claude_Docs__query", "mcp__claude_ai_Claude_Docs__guide"];

/**
 * Env for every Claude Code turn. `claude -p` turns the built-in Artifact tools (Artifact, ArtifactComments,
 * ArtifactData) off by default; CLAUDE_CODE_ARTIFACT=1 turns them on, as in an interactive session, so a step
 * can read any claude.ai artifact link (HTML pages, Design canvases, decks), not only Claude Docs docs.
 * Reads need no allow rule; publishing or deleting still asks, and nobody can approve that in `-p`.
 */
export const CLAUDE_TURN_ENV: Readonly<Record<string, string>> = Object.freeze({ CLAUDE_CODE_ARTIFACT: "1" });

/** The single `--allowedTools` list for a turn: built-ins for the turn kind, MCP read tools, then the project's extras, deduplicated. */
export function claudeAllowedTools(readOnly: boolean, extra: string[] = []): string[] {
  const all = [...(readOnly ? CLAUDE_READ_TOOLS : CLAUDE_WRITE_TOOLS), ...CLAUDE_MCP_READ_TOOLS, ...extra];
  return [...new Set(all.map((t) => t.trim()).filter((t) => t && !t.includes(",")))];
}

const WINDOW_LABELS: Record<string, string> = { five_hour: "5-hour session", seven_day: "Weekly", seven_day_opus: "Weekly (Opus)", seven_day_sonnet: "Weekly (Sonnet)" };

export function claudeHarness(): Harness {
  return {
    info: (installed) => ({ id: "claude-code", label: "Claude Code", models: ["opus", "sonnet", "haiku", "fable", "default"], efforts: [...EFFORTS], installed }),
    versionCommand: () => ["claude", "--version"],
    env: () => ({ ...CLAUDE_TURN_ENV }),
    command(spec: TurnSpec): string[] {
      const r = spec.runner;
      const argv = ["claude", "-p", spec.prompt, "--output-format", "stream-json", "--verbose"];
      if (r.model && r.model !== "default") argv.push("--model", r.model);
      argv.push("--effort", r.effort);
      if (spec.resumeSession) argv.push("--resume", spec.resumeSession);
      argv.push("--permission-mode", spec.readOnly ? "plan" : "acceptEdits", `--allowedTools=${claudeAllowedTools(!!spec.readOnly, spec.allowedTools).join(",")}`);
      argv.push(...(spec.extraArgs ?? []));
      return argv;
    },
    parse(line: string): HarnessEvent[] {
      let o: Record<string, any>;
      try { o = JSON.parse(line); } catch { return line.trim() ? [{ kind: "text", text: line }] : []; }
      if (!o || typeof o !== "object") return [];
      switch (o.type) {
        case "system":
          return o.subtype === "init" && typeof o.session_id === "string" ? [{ kind: "session", sessionId: o.session_id, text: o.model ? `model ${o.model}` : undefined }] : [];
        case "assistant": {
          const out: HarnessEvent[] = [];
          for (const c of (o.message?.content ?? []) as any[]) {
            if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) out.push({ kind: "text", text: c.text });
            else if (c?.type === "tool_use") out.push({ kind: "tool", text: `${c.name}${describeInput(c.input)}` });
          }
          return out;
        }
        case "user": {
          const out: HarnessEvent[] = [];
          const content = o.message?.content;
          if (Array.isArray(content)) for (const c of content) {
            if (c?.type === "tool_result") out.push({ kind: "tool-result", text: clip(toolResultText(c.content), 2000) + (c.is_error ? " (error)" : "") });
          }
          return out;
        }
        case "result": {
          const u = o.usage ?? {};
          const out: HarnessEvent[] = [{
            kind: "usage",
            costUsd: typeof o.total_cost_usd === "number" ? o.total_cost_usd : undefined,
            tokens: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens },
            sessionId: typeof o.session_id === "string" ? o.session_id : undefined,
          }];
          if (o.is_error || (o.subtype && o.subtype !== "success")) out.push({ kind: "error", text: clip(String(o.result ?? o.subtype ?? "error"), 2000) });
          out.push({ kind: "done", text: typeof o.result === "string" ? clip(o.result, 2000) : undefined, sessionId: o.session_id });
          return out;
        }
        case "rate_limit_event": {
          const info = o.rate_limit_info ?? {};
          const wins = info.unifiedWindows && typeof info.unifiedWindows === "object" ? info.unifiedWindows : null;
          const windows: UsageWindow[] = [];
          if (wins) for (const [k, w] of Object.entries(wins as Record<string, any>)) {
            windows.push({ label: WINDOW_LABELS[k] ?? k, usedPercent: typeof w?.utilization === "number" ? Math.round(w.utilization * 1000) / 10 : null, resetsAt: epochToIso(w?.resetsAt) });
          } else if (info.rateLimitType) {
            windows.push({ label: WINDOW_LABELS[info.rateLimitType] ?? info.rateLimitType, usedPercent: typeof info.utilization === "number" ? info.utilization * 100 : null, resetsAt: epochToIso(info.resetsAt) });
          }
          return windows.length ? [{ kind: "usage", limits: windows }] : [];
        }
        default:
          return [];
      }
    },
  };
}
