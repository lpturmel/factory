// `.factory/project.md` front matter <-> ProjectSettings, with validation that names the bad field.
import type { ProjectSettings } from "../../src/shared/model.ts";
import { BACKLOG_SOURCES, DEFAULT_BACKLOG_LABEL, formatRunner } from "../../src/shared/model.ts";
import { badRequest } from "../core/http.ts";
import { coerceRunner, coerceSecretNames } from "./util.ts";

export const DEFAULT_SETTINGS: ProjectSettings = {
  runner: { harness: "claude-code", model: "default", effort: "high" },
  merge: "pr",
  base_branch: "main",
  max_iterations: 4,
  goal_max_iterations: 8,
  preflight: "agent",
  secrets: [],
  backlog: "local",
  backlog_label: DEFAULT_BACKLOG_LABEL,
};

const MERGES: ProjectSettings["merge"][] = ["pr", "pr-auto", "pr-merge", "local"];
const PREFLIGHTS: ProjectSettings["preflight"][] = ["agent", "declared"];
const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof ProjectSettings)[];
// Git ref names: no whitespace, no ~^:?*[\ , no leading dash, no "..".
const BRANCH = /^(?!-)(?!.*\.\.)[^\s~^:?*[\\]+$/;

function oneOf<T extends string>(v: unknown, allowed: T[], field: string): T {
  if (typeof v === "string" && (allowed as string[]).includes(v)) return v as T;
  throw badRequest(`${field}: expected one of ${allowed.join(", ")}, got ${JSON.stringify(v)}`);
}

function posInt(v: unknown, field: string): number {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v;
  if (typeof n === "number" && Number.isInteger(n) && n >= 1) return n;
  throw badRequest(`${field}: expected a whole number of at least 1, got ${JSON.stringify(v)}`);
}

/** Validates one settings key. Throws 400 naming the field. */
export function validateField<K extends keyof ProjectSettings>(key: K, v: unknown): ProjectSettings[K] {
  const f = key as keyof ProjectSettings;
  switch (f) {
    case "runner": return coerceRunner(v, "runner") as ProjectSettings[K];
    case "merge": return oneOf(v, MERGES, "merge") as ProjectSettings[K];
    case "preflight": return oneOf(v, PREFLIGHTS, "preflight") as ProjectSettings[K];
    case "max_iterations":
    case "goal_max_iterations": return posInt(v, f) as ProjectSettings[K];
    case "secrets": return coerceSecretNames(v, "secrets") as ProjectSettings[K];
    case "backlog": return oneOf(v, BACKLOG_SOURCES, "backlog") as ProjectSettings[K];
    case "backlog_label": {
      // GitHub's label filter splits on commas; keep names short and printable.
      const t = typeof v === "string" ? v.trim() : "";
      if (!t || t.length > 50 || /[,\n\r]/.test(t)) throw badRequest(`backlog_label: ${JSON.stringify(v)} is not a label name (1-50 characters, no commas)`);
      return t as ProjectSettings[K];
    }
    case "base_branch": {
      if (typeof v !== "string" || !BRANCH.test(v.trim())) throw badRequest(`base_branch: ${JSON.stringify(v)} is not a branch name`);
      return v.trim() as ProjectSettings[K];
    }
  }
  throw badRequest(`${String(key)}: unknown setting`);
}

/** Front matter → settings. Missing keys take defaults; present but invalid keys throw 400. */
export function parseSettings(data: Record<string, unknown>): ProjectSettings {
  const out = { ...DEFAULT_SETTINGS, secrets: [] } as ProjectSettings;
  for (const k of KEYS) {
    if (data[k] === undefined || data[k] === null) continue;
    (out as unknown as Record<string, unknown>)[k] = validateField(k, data[k]);
  }
  return out;
}

/** Validates the known keys of a partial patch (unknown keys are ignored). */
export function validatePatch(p: Record<string, unknown>): Partial<ProjectSettings> {
  if (!p || typeof p !== "object" || Array.isArray(p)) throw badRequest("settings: expected an object");
  const out: Partial<ProjectSettings> = {};
  for (const k of KEYS) {
    if (p[k] === undefined) continue;
    (out as Record<string, unknown>)[k] = validateField(k, p[k]);
  }
  return out;
}

/** Writes settings into front matter, keeping every other key. */
export function settingsToData(data: Record<string, unknown>, s: ProjectSettings): Record<string, unknown> {
  return {
    ...data,
    runner: formatRunner(s.runner),
    merge: s.merge,
    base_branch: s.base_branch,
    max_iterations: s.max_iterations,
    goal_max_iterations: s.goal_max_iterations,
    preflight: s.preflight,
    secrets: s.secrets,
    backlog: s.backlog,
    backlog_label: s.backlog_label,
  };
}
