// Codex adapter: `codex exec --json`, resume with `codex exec resume <id>`.
// Events: thread.started, turn.started, item.started/updated/completed, turn.completed, turn.failed, error.
// Rate limits arrive as `token_count` events (rollout `event_msg` payloads, or a bare/`msg` form).
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Harness, HarnessEvent, TurnSpec } from "../core/services.ts";
import type { UsageWindow } from "../../src/shared/model.ts";
import { EFFORTS } from "../../src/shared/model.ts";
import { clip, epochToIso } from "./util.ts";

function localDefaultModel(): string | null {
  try {
    const p = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
    if (!existsSync(p)) return null;
    const m = /^\s*model\s*=\s*"([^"]+)"/m.exec(readFileSync(p, "utf8"));
    return m ? m[1] : null;
  } catch { return null; }
}

function windowLabel(minutes: unknown): string {
  if (minutes === 300) return "5-hour session";
  if (minutes === 10080) return "Weekly";
  if (typeof minutes === "number") return minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`;
  return "Limit";
}

export function codexLimits(rl: unknown): UsageWindow[] {
  if (!rl || typeof rl !== "object") return [];
  const out: UsageWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = (rl as Record<string, any>)[key];
    if (!w || typeof w !== "object") continue;
    let resetsAt = epochToIso(w.resets_at);
    if (!resetsAt && typeof w.resets_in_seconds === "number") resetsAt = epochToIso(Date.now() / 1000 + w.resets_in_seconds);
    out.push({ label: windowLabel(w.window_minutes), usedPercent: typeof w.used_percent === "number" ? w.used_percent : null, resetsAt });
  }
  return out;
}

function itemEvents(item: Record<string, any>, phase: "started" | "completed"): HarnessEvent[] {
  switch (item.type) {
    case "agent_message":
      return phase === "completed" && typeof item.text === "string" && item.text.trim() ? [{ kind: "text", text: item.text }] : [];
    case "command_execution":
      if (phase === "started") return [{ kind: "tool", text: `shell ${clip(String(item.command ?? ""), 300)}` }];
      return [{ kind: "tool-result", text: clip(`exit ${item.exit_code ?? "?"}${item.aggregated_output ? ": " + String(item.aggregated_output) : ""}`, 2000) }];
    case "file_change":
      if (phase !== "completed") return [];
      return [{ kind: "tool", text: `edit ${((item.changes ?? []) as any[]).map((c) => `${c.kind ?? ""} ${c.path ?? ""}`.trim()).join(", ")}` }];
    case "mcp_tool_call":
      return phase === "started" ? [{ kind: "tool", text: `${item.server ?? "mcp"}.${item.tool ?? "?"}` }] : [];
    case "web_search":
      return phase === "started" ? [{ kind: "tool", text: `web_search ${item.query ?? ""}` }] : [];
    case "error":
      return [{ kind: "error", text: String(item.message ?? "error") }];
    default:
      return [];
  }
}

export function codexHarness(): Harness {
  return {
    info: (installed) => {
      const m = localDefaultModel();
      return { id: "codex", label: "Codex", models: ["default", ...(m ? [m] : [])], efforts: [...EFFORTS], installed };
    },
    versionCommand: () => ["codex", "--version"],
    command(spec: TurnSpec): string[] {
      const r = spec.runner;
      const sandbox = spec.readOnly ? "read-only" : "workspace-write";
      const common = [
        "--json",
        ...(r.model && r.model !== "default" ? ["-m", r.model] : []),
        "-c", `model_reasoning_effort=${r.effort}`,
        "--skip-git-repo-check",
      ];
      // The agent calls the factory CLI over http://127.0.0.1, so the sandbox needs the network.
      const net = spec.readOnly ? [] : ["-c", "sandbox_workspace_write.network_access=true"];
      const extra = spec.extraArgs ?? [];
      if (spec.resumeSession) {
        return ["codex", "exec", "resume", ...common, "-c", `sandbox_mode="${sandbox}"`, ...net, ...extra, spec.resumeSession, spec.prompt];
      }
      return ["codex", "exec", ...common, "-C", spec.cwd, "--sandbox", sandbox, ...net, ...extra, spec.prompt];
    },
    parse(line: string): HarnessEvent[] {
      let o: Record<string, any>;
      try { o = JSON.parse(line); } catch { return []; }
      if (!o || typeof o !== "object") return [];
      // token_count in any of its wrappers.
      const tc = o.type === "event_msg" ? o.payload : o.msg && typeof o.msg === "object" ? o.msg : o;
      if (tc?.type === "token_count") {
        const lim = codexLimits(tc.rate_limits);
        return lim.length ? [{ kind: "usage", limits: lim }] : [];
      }
      switch (o.type) {
        case "thread.started":
          return typeof o.thread_id === "string" ? [{ kind: "session", sessionId: o.thread_id }] : [];
        case "item.started":
          return o.item ? itemEvents(o.item, "started") : [];
        case "item.completed":
          return o.item ? itemEvents(o.item, "completed") : [];
        case "turn.completed": {
          const u = o.usage ?? {};
          return [
            { kind: "usage", tokens: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cached_input_tokens, cacheWrite: u.cache_write_input_tokens } },
            { kind: "done" },
          ];
        }
        case "turn.failed":
          return [{ kind: "error", text: String(o.error?.message ?? "turn failed") }, { kind: "done" }];
        case "error":
          return [{ kind: "error", text: String(o.message ?? "error") }];
        default:
          return [];
      }
    },
  };
}
