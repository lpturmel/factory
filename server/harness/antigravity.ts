import { EFFORTS } from "../../shared/types.ts";
import { clip, describeToolInput, type HarnessAdapter, type HarnessEvent, type TurnSpec } from "./types.ts";

export const antigravityAdapter: HarnessAdapter = {
  id: "antigravity",
  info: (installed, version) => ({
    id: "antigravity",
    label: "Antigravity (agy)",
    models: ["default"],
    efforts: [...EFFORTS],
    installed,
    version,
  }),
  versionCommand: () => ["agy", "--version"],
  command(spec: TurnSpec): string[] {
    const argv = ["agy", "-p", spec.prompt, "--output-format", "stream-json"];
    if (spec.runner.model && spec.runner.model !== "default") {
      argv.push("--model", spec.runner.model);
    }
    argv.push("--effort", spec.runner.effort);
    if (spec.resumeSession) argv.push("--conversation", spec.resumeSession);
    if (spec.readOnly) argv.push("--mode", "plan");
    else argv.push("--dangerously-skip-permissions");
    return argv;
  },
  createParser() {
    const buffers = new Map<string, string>();
    return (line: string): HarnessEvent[] => {
      if (!line.trim()) return [];
      let o: Record<string, any>;
      try {
        o = JSON.parse(line);
      } catch {
        return [{ kind: "text", text: line }];
      }
      if (!o || typeof o !== "object") return [];
      switch (o.event) {
        case "init":
          return typeof o.conversation_id === "string" ? [{ kind: "session", sessionId: o.conversation_id }] : [];
        case "step_update": {
          const s = o.step_update;
          if (!s || typeof s !== "object") return [];
          if (s.step_type === "agent_response") {
            const key = `${s.conversation_id ?? ""}:${s.step_index ?? ""}`;
            let text = buffers.get(key) ?? "";
            if (typeof s.text_delta === "string") text += s.text_delta;
            if (s.state === "DONE" || s.state === "ERROR") {
              buffers.delete(key);
              return text.trim() ? [{ kind: "text", text: text.trim() }] : [];
            }
            if (text) buffers.set(key, text);
            return [];
          }
          if (s.step_type === "tool") {
            const info = s.tool_info ?? {};
            const name = String(s.tool_name ?? info.name ?? "tool");
            if (s.state === "ACTIVE") return [{ kind: "tool", text: `${name}${describeToolInput(info.parameters)}` }];
            if (s.state === "ERROR") {
              const msg = typeof info.error?.message === "string" ? info.error.message : String(info.error ?? "failed");
              return [{ kind: "tool-result", text: `${clip(msg, 1500)} (error)` }];
            }
            if (s.state === "DONE" && info.output != null) {
              const out = typeof info.output === "string" ? info.output : JSON.stringify(info.output);
              return [{ kind: "tool-result", text: clip(out, 1500) }];
            }
          }
          return [];
        }
        case "result": {
          const r = o.result ?? {};
          const sid = typeof r.conversation_id === "string" ? r.conversation_id : undefined;
          const out: HarnessEvent[] = [];
          const isError = r.status !== "SUCCESS";
          if (isError) {
            out.push({ kind: "error", text: clip(String(r.error?.message ?? r.error ?? r.status ?? "error"), 1500) });
          }
          const resp = !isError && typeof r.response === "string" ? r.response.trim() : "";
          out.push({ kind: "done", text: resp || undefined, sessionId: sid, isError });
          return out;
        }
        default:
          return [];
      }
    };
  },
};
