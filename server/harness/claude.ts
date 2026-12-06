import { reportUsage } from "./usage.ts";
import { EFFORTS } from "../../shared/types.ts";
import { clip, describeToolInput, type HarnessAdapter, type HarnessEvent, type TurnSpec } from "./types.ts";

const WRITE_TOOLS = ["Bash", "Read", "Edit", "MultiEdit", "Write", "Glob", "Grep", "TodoWrite"];
const READ_TOOLS = ["Read", "Glob", "Grep"];

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" && typeof (c as any).text === "string" ? (c as any).text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export const claudeAdapter: HarnessAdapter = {
  id: "claude-code",
  info: (installed, version) => ({
    id: "claude-code",
    label: "Claude Code",
    models: ["opus", "sonnet", "haiku", "default"],
    efforts: [...EFFORTS],
    installed,
    version,
  }),
  versionCommand: () => ["claude", "--version"],
  env: () => ({ CLAUDE_CODE_ARTIFACT: "1" }),
  command(spec: TurnSpec): string[] {
    const argv = ["claude", "-p", spec.prompt, "--output-format", "stream-json", "--verbose"];
    if (spec.runner.model && spec.runner.model !== "default") {
      argv.push("--model", spec.runner.model);
    }
    argv.push("--effort", spec.runner.effort);
    if (spec.resumeSession) argv.push("--resume", spec.resumeSession);
    const tools = spec.readOnly ? READ_TOOLS : WRITE_TOOLS;
    argv.push("--permission-mode", spec.readOnly ? "plan" : "acceptEdits", `--allowedTools=${tools.join(",")}`);
    return argv;
  },
  createParser() {
    return (line: string): HarnessEvent[] => {
      if (!line.trim()) return [];
      let o: Record<string, any>;
      try {
        o = JSON.parse(line);
      } catch {
        return [{ kind: "text", text: line }];
      }
      if (!o || typeof o !== "object") return [];

      switch (o.type) {
        case "rate_limit_event": {
          const info = o.rate_limit_info;
          if (info?.rateLimitType === "five_hour" && typeof info.utilization === "number") {
            reportUsage("claude-code", info.utilization * 100, info.resetsAt);
          }
          return [];
        }
        case "system":
          return o.subtype === "init" && typeof o.session_id === "string"
            ? [{ kind: "session", sessionId: o.session_id }]
            : [];
        case "assistant": {
          const out: HarnessEvent[] = [];
          for (const c of (o.message?.content ?? []) as any[]) {
            if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) {
              out.push({ kind: "text", text: c.text });
            } else if (c?.type === "tool_use") {
              out.push({ kind: "tool", text: `${c.name}${describeToolInput(c.input)}` });
            }
          }
          return out;
        }
        case "user": {
          const out: HarnessEvent[] = [];
          const content = o.message?.content;
          if (Array.isArray(content)) {
            for (const c of content) {
              if (c?.type === "tool_result") {
                out.push({
                  kind: "tool-result",
                  text: clip(toolResultText(c.content), 1500) + (c.is_error ? " (error)" : ""),
                });
              }
            }
          }
          return out;
        }
        case "result": {
          const out: HarnessEvent[] = [];
          const isError = Boolean(o.is_error || (o.subtype && o.subtype !== "success"));
          if (isError) {
            out.push({ kind: "error", text: clip(String(o.result ?? o.subtype ?? "error"), 1500) });
          }
          out.push({
            kind: "done",
            ...(Number.isFinite(o.total_cost_usd) && o.total_cost_usd >= 0 ? { costUsd: o.total_cost_usd } : {}),
            text: !isError && typeof o.result === "string" ? o.result : undefined,
            sessionId: typeof o.session_id === "string" ? o.session_id : undefined,
            isError,
          });
          return out;
        }
        default:
          return [];
      }
    };
  },
};
