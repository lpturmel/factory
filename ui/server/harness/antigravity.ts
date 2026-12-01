// Antigravity adapter. There is no stable CLI contract yet, so the command line is a template from
// $FACTORY_HOME/settings.md front matter:
//
//   harness:
//     antigravity:
//       command: ["agy", "run", "--model", "{model}", "--cwd", "{cwd}", "{prompt}"]
//       resume: ["agy", "resume", "{session}", "{prompt}"]     # optional
//       version: ["agy", "--version"]                          # optional
//
// A string template is split on whitespace. Placeholders: {prompt} {model} {effort} {cwd} {session}.
// Output lines are text events (a JSON line with a `text`/`session_id` field is understood too).
import { readFileSync } from "node:fs";
import type { Harness, HarnessEvent, TurnSpec } from "../core/services.ts";
import { EFFORTS } from "../../src/shared/model.ts";
import { parseMd } from "../core/md.ts";

export const ANTIGRAVITY_DEFAULT = ["antigravity", "--prompt", "{prompt}"];

interface AgConfig { command: string[]; resume: string[] | null; version: string[] | null }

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
  return { command: pick("command") ?? ANTIGRAVITY_DEFAULT, resume: pick("resume"), version: pick("version") };
}

function fill(tpl: string[], vars: Record<string, string>): string[] {
  return tpl.map((a) => a.replace(/\{(prompt|model|effort|cwd|session)\}/g, (_, k: string) => vars[k] ?? ""));
}

export function antigravityHarness(settingsPath: string): Harness {
  return {
    info: (installed) => ({ id: "antigravity", label: "Antigravity", models: ["default"], efforts: [...EFFORTS], installed }),
    versionCommand: () => {
      const c = readAntigravityConfig(settingsPath);
      return c.version ?? [c.command[0], "--version"];
    },
    command(spec: TurnSpec): string[] {
      const c = readAntigravityConfig(settingsPath);
      const tpl = spec.resumeSession && c.resume ? c.resume : c.command;
      const vars = { prompt: spec.prompt, model: spec.runner.model, effort: spec.runner.effort, cwd: spec.cwd, session: spec.resumeSession ?? "" };
      return [...fill(tpl, vars), ...(spec.extraArgs ?? [])];
    },
    parse(line: string): HarnessEvent[] {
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
    },
  };
}
