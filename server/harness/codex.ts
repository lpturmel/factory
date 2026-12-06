import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { reportUsage } from "./usage.ts";
import { EFFORTS } from "../../shared/types.ts";
import { clip, type HarnessAdapter, type HarnessEvent, type TurnSpec } from "./types.ts";

function localCodexModel(): string | null {
  try {
    const p = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
    if (!existsSync(p)) return null;
    const m = /^\s*model\s*=\s*"([^"]+)"/m.exec(readFileSync(p, "utf8"));
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function itemEvents(item: Record<string, any>, phase: "started" | "completed"): HarnessEvent[] {
  switch (item.type) {
    case "agent_message":
      return phase === "completed" && typeof item.text === "string" && item.text.trim()
        ? [{ kind: "text", text: item.text }]
        : [];
    case "command_execution":
      if (phase === "started") return [{ kind: "tool", text: `shell ${clip(String(item.command ?? ""), 180)}` }];
      return [
        {
          kind: "tool-result",
          text: clip(`exit ${item.exit_code ?? "?"}${item.aggregated_output ? `: ${String(item.aggregated_output)}` : ""}`, 1500),
        },
      ];
    case "file_change":
      if (phase !== "completed") return [];
      return [
        {
          kind: "tool",
          text: `edit ${((item.changes ?? []) as any[]).map((c) => `${c.kind ?? ""} ${c.path ?? ""}`.trim()).join(", ")}`,
        },
      ];
    case "error":
      return [{ kind: "error", text: String(item.message ?? "error") }];
    default:
      return [];
  }
}

export const codexAdapter: HarnessAdapter = {
  id: "codex",
  info: (installed, version) => {
    const m = localCodexModel();
    return {
      id: "codex",
      label: "Codex",
      models: ["default", ...(m ? [m] : []), "gpt-5.3-codex", "o3"],
      efforts: [...EFFORTS],
      installed,
      version,
    };
  },
  versionCommand: () => ["codex", "--version"],
  command(spec: TurnSpec): string[] {
    const sandbox = spec.readOnly ? "read-only" : "workspace-write";
    const common = [
      "--json",
      ...(spec.runner.model && spec.runner.model !== "default" ? ["-m", spec.runner.model] : []),
      "-c",
      `model_reasoning_effort=${spec.runner.effort}`,
      "--skip-git-repo-check",
    ];
    const net = spec.readOnly ? [] : ["-c", "sandbox_workspace_write.network_access=true"];
    if (spec.resumeSession) {
      return ["codex", "exec", "resume", ...common, "-c", `sandbox_mode="${sandbox}"`, ...net, spec.resumeSession, spec.prompt];
    }
    return ["codex", "exec", ...common, "-C", spec.cwd, "--sandbox", sandbox, ...net, spec.prompt];
  },
  createParser() {
    let lastAgentText = "";
    return (line: string): HarnessEvent[] => {
      if (!line.trim()) return [];
      let o: Record<string, any>;
      try {
        o = JSON.parse(line);
      } catch {
        return [];
      }
      if (!o || typeof o !== "object") return [];
      const window = o.rate_limits?.primary ?? o.payload?.rate_limits?.primary;
      if (window) reportUsage("codex", window.used_percent, window.resets_at);
      switch (o.type) {
        case "thread.started":
          return typeof o.thread_id === "string" ? [{ kind: "session", sessionId: o.thread_id }] : [];
        case "item.started":
          return o.item ? itemEvents(o.item, "started") : [];
        case "item.completed": {
          const evs = o.item ? itemEvents(o.item, "completed") : [];
          for (const e of evs) {
            if (e.kind === "text" && e.text) lastAgentText = e.text;
          }
          return evs;
        }
        case "turn.completed":
          return [{ kind: "done", text: lastAgentText || undefined, isError: false }];
        case "turn.failed":
          return [{ kind: "error", text: String(o.error?.message ?? "turn failed") }, { kind: "done", isError: true }];
        case "error":
          return [{ kind: "error", text: String(o.message ?? "error") }];
        default:
          return [];
      }
    };
  },
};
