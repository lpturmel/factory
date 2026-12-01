// Antigravity adapter. By default it drives the `agy` CLI natively:
//
//   agy -p <prompt> --output-format stream-json [--model M] --effort E
//       [--conversation <id>]            resume
//       [--mode plan]                    read-only turns (edits and commands are denied)
//       [--dangerously-skip-permissions] write turns: headless agy cannot prompt, and
//                                        accept-edits denies shell commands (git, factory check)
//
// agy runs in the process cwd (the engine spawns it in the worktree). Its stdout is NDJSON:
// `init`, `step_update` (agent_response text deltas, tool steps ACTIVE/DONE/ERROR) and `result`.
//
// Escape hatch for other agy versions: a command template in $FACTORY_HOME/settings.md front matter
//
//   harness:
//     antigravity:
//       command: ["agy", "run", "--model", "{model}", "--cwd", "{cwd}", "{prompt}"]
//       resume: ["agy", "resume", "{session}", "{prompt}"]     # optional
//       version: ["agy", "--version"]                          # optional
//
// A string template is split on whitespace. Placeholders: {prompt} {model} {effort} {cwd} {session}.
// With a template, output lines are text events (a JSON line with a `text`/`session_id` field is
// understood too).
import { readFileSync, statSync } from "node:fs";
import type { Harness, HarnessEvent, TurnSpec } from "../core/services.ts";
import { EFFORTS } from "../../src/shared/model.ts";
import { parseMd } from "../core/md.ts";
import { clip, describeInput } from "./util.ts";

export const AGY_BIN = "agy";

/** `command` is null when settings.md has no override: the native `agy` contract is used. */
interface AgConfig { command: string[] | null; resume: string[] | null; version: string[] | null }

function asArgv(v: unknown): string[] | null {
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return v as string[];
  if (typeof v === "string" && v.trim()) return v.trim().split(/\s+/);
  return null;
}

export function readAntigravityConfig(settingsPath: string): AgConfig {
  let data: Record<string, any> = {};
  try { data = parseMd(readFileSync(settingsPath, "utf8")).data as Record<string, any>; } catch { /* no settings yet */ }
  const nested = data.harness?.antigravity ?? {};
  const pick = (k: string) => asArgv(data[`harness.antigravity.${k}`]) ?? asArgv(nested[k]);
  return { command: pick("command"), resume: pick("resume"), version: pick("version") };
}

function fill(tpl: string[], vars: Record<string, string>): string[] {
  return tpl.map((a) => a.replace(/\{(prompt|model|effort|cwd|session)\}/g, (_, k: string) => vars[k] ?? ""));
}

export function agyCommand(spec: TurnSpec): string[] {
  const r = spec.runner;
  const argv = [AGY_BIN, "-p", spec.prompt, "--output-format", "stream-json"];
  if (r.model && r.model !== "default") argv.push("--model", r.model);
  argv.push("--effort", r.effort);
  if (spec.resumeSession) argv.push("--conversation", spec.resumeSession);
  if (spec.readOnly) argv.push("--mode", "plan");
  else argv.push("--dangerously-skip-permissions");
  argv.push(...(spec.extraArgs ?? []));
  return argv;
}

/** Template-mode parser: plain lines are text; a JSON line may carry `session_id`/`text`. */
function parseTemplateLine(line: string): HarnessEvent[] {
  if (!line.trim()) return [];
  if (line.trimStart().startsWith("{")) {
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      const out: HarnessEvent[] = [];
      const sid = o.session_id ?? o.sessionId;
      if (typeof sid === "string") out.push({ kind: "session", sessionId: sid });
      if (typeof o.text === "string") out.push({ kind: "text", text: o.text });
      return out;
    } catch { /* plain text */ }
  }
  return [{ kind: "text", text: line }];
}

/** Cap on buffered response steps, so a turn killed before its `result` cannot grow the map forever. */
const MAX_BUFFERED_STEPS = 256;

/** Stateful agy stream-json parser. Text deltas are buffered per conversation + step and emitted once. */
export function agyParser(): (line: string) => HarnessEvent[] {
  const buffers = new Map<string, string>();
  const dropConversation = (cid: string) => {
    for (const k of [...buffers.keys()]) if (k.startsWith(cid + ":")) buffers.delete(k);
  };
  return (line: string): HarnessEvent[] => {
    if (!line.trim()) return [];
    let o: Record<string, any>;
    try { o = JSON.parse(line); } catch { return [{ kind: "text", text: line }]; }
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
          if (text) {
            buffers.set(key, text);
            if (buffers.size > MAX_BUFFERED_STEPS) buffers.delete(buffers.keys().next().value!);
          }
          return [];
        }
        if (s.step_type === "tool") {
          const info = s.tool_info ?? {};
          const name = String(s.tool_name ?? info.name ?? "tool");
          if (s.state === "ACTIVE") return [{ kind: "tool", text: `${name}${describeInput(info.parameters)}` }];
          if (s.state === "ERROR") {
            const msg = typeof info.error?.message === "string" ? info.error.message : typeof info.error === "string" ? info.error : "failed";
            return [{ kind: "tool-result", text: `${clip(msg, 2000)} (error)` }];
          }
          if (s.state === "DONE" && info.output != null) {
            const out = typeof info.output === "string" ? info.output : JSON.stringify(info.output);
            return [{ kind: "tool-result", text: clip(out, 2000) }];
          }
        }
        return [];
      }
      case "result": {
        const r = o.result ?? {};
        const sid = typeof r.conversation_id === "string" ? r.conversation_id : undefined;
        if (sid) dropConversation(sid);
        const u = r.usage ?? {};
        const out: HarnessEvent[] = [{ kind: "usage", tokens: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_tokens }, sessionId: sid }];
        if (r.status !== "SUCCESS") out.push({ kind: "error", text: clip(String(r.error?.message ?? r.error ?? r.status ?? "error"), 2000) });
        if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
          const names = r.denied_actions.map((d: any) => String(d?.display_name ?? d?.action ?? "?")).join(", ");
          out.push({ kind: "error", text: `agy denied: ${names}` });
        }
        const resp = typeof r.response === "string" ? clip(r.response, 2000).trim() : "";
        out.push({ kind: "done", text: resp || undefined, sessionId: sid });
        return out;
      }
      default:
        return [];
    }
  };
}

export function antigravityHarness(settingsPath: string): Harness {
  // Re-read settings.md only when it changes; parse() runs once per output line.
  let cached: { stamp: string; config: AgConfig } | null = null;
  const config = (): AgConfig => {
    let stamp = "none";
    try { const st = statSync(settingsPath); stamp = `${st.mtimeMs}:${st.size}`; } catch { /* no settings yet */ }
    if (!cached || cached.stamp !== stamp) cached = { stamp, config: readAntigravityConfig(settingsPath) };
    return cached.config;
  };
  const parseAgy = agyParser();
  return {
    info: (installed) => ({ id: "antigravity", label: "Antigravity", models: ["default"], efforts: [...EFFORTS], installed }),
    versionCommand: () => {
      const c = config();
      return c.version ?? [c.command?.[0] ?? AGY_BIN, "--version"];
    },
    command(spec: TurnSpec): string[] {
      const c = config();
      if (!c.command) return agyCommand(spec);
      const tpl = spec.resumeSession && c.resume ? c.resume : c.command;
      const vars = { prompt: spec.prompt, model: spec.runner.model, effort: spec.runner.effort, cwd: spec.cwd, session: spec.resumeSession ?? "" };
      return [...fill(tpl, vars), ...(spec.extraArgs ?? [])];
    },
    parse(line: string): HarnessEvent[] {
      return config().command ? parseTemplateLine(line) : parseAgy(line);
    },
  };
}
