import { homedir } from "node:os";
import { join } from "node:path";
import type { GlobalSettings, RoleRunners, RunnerSpec } from "../../shared/types.ts";
import { parseRunnerString, runnerToString, ROLES } from "../../shared/types.ts";
import { readMd, writeMdAtomic } from "./md.ts";
import { settingsPath } from "./paths.ts";
import { bus } from "./bus.ts";

export const DEFAULT_ROLE_RUNNERS: RoleRunners = {
  spec: { harness: "claude-code", model: "opus", effort: "high" },
  build: { harness: "claude-code", model: "sonnet", effort: "medium" },
  review: { harness: "claude-code", model: "opus", effort: "high" },
  chat: { harness: "claude-code", model: "sonnet", effort: "medium" },
};

export function defaultSettings(): GlobalSettings {
  return {
    workspacesDir: join(homedir(), "dev2"),
    githubPollSeconds: 60,
    runners: {
      spec: { ...DEFAULT_ROLE_RUNNERS.spec },
      build: { ...DEFAULT_ROLE_RUNNERS.build },
      review: { ...DEFAULT_ROLE_RUNNERS.review },
      chat: { ...DEFAULT_ROLE_RUNNERS.chat },
    },
  };
}

function parseRunnerField(val: unknown, fallback: RunnerSpec): RunnerSpec {
  if (typeof val === "string") return parseRunnerString(val) ?? { ...fallback };
  if (val && typeof val === "object") {
    const o = val as Record<string, unknown>;
    if (typeof o.harness === "string") {
      const parsed = parseRunnerString(`${o.harness}/${o.model ?? "default"}/${o.effort ?? "high"}`);
      if (parsed) return parsed;
    }
  }
  return { ...fallback };
}

export function loadSettings(): GlobalSettings {
  const def = defaultSettings();
  const parsed = readMd(settingsPath());
  if (!parsed) return def;
  const d = parsed.data as Record<string, unknown>;
  const rawRunners = (d.runners && typeof d.runners === "object" ? d.runners : {}) as Record<string, unknown>;
  const runners: RoleRunners = {
    spec: parseRunnerField(rawRunners.spec, def.runners.spec),
    build: parseRunnerField(rawRunners.build, def.runners.build),
    review: parseRunnerField(rawRunners.review, def.runners.review),
    chat: parseRunnerField(rawRunners.chat, def.runners.chat),
  };
  return {
    workspacesDir: typeof d.workspaces_dir === "string" && d.workspaces_dir.trim() ? d.workspaces_dir.trim() : def.workspacesDir,
    githubPollSeconds: typeof d.github_poll_seconds === "number" && d.github_poll_seconds >= 0 ? d.github_poll_seconds : def.githubPollSeconds,
    runners,
  };
}

export function saveSettings(patch: Partial<GlobalSettings>): GlobalSettings {
  const current = loadSettings();
  const mergedRunners: RoleRunners = { ...current.runners };
  if (patch.runners) {
    for (const role of ROLES) {
      if (patch.runners[role]) mergedRunners[role] = patch.runners[role];
    }
  }
  const next: GlobalSettings = {
    workspacesDir: patch.workspacesDir?.trim() || current.workspacesDir,
    githubPollSeconds: typeof patch.githubPollSeconds === "number" ? Math.max(0, patch.githubPollSeconds) : current.githubPollSeconds,
    runners: mergedRunners,
  };
  writeMdAtomic(
    settingsPath(),
    {
      workspaces_dir: next.workspacesDir,
      github_poll_seconds: next.githubPollSeconds,
      runners: {
        spec: runnerToString(next.runners.spec),
        build: runnerToString(next.runners.build),
        review: runnerToString(next.runners.review),
        chat: runnerToString(next.runners.chat),
      },
    },
    "# Factory v4 Settings\n\nEdit via the Settings page or directly here.\n",
  );
  bus.emit({ type: "settings:updated" });
  return next;
}

export function resolveRunners(
  projectOverride?: Partial<RoleRunners>,
  dispatchOverride?: Partial<RoleRunners>,
): RoleRunners {
  const global = loadSettings().runners;
  return {
    spec: dispatchOverride?.spec ?? projectOverride?.spec ?? global.spec,
    build: dispatchOverride?.build ?? projectOverride?.build ?? global.build,
    review: dispatchOverride?.review ?? projectOverride?.review ?? global.review,
    chat: dispatchOverride?.chat ?? projectOverride?.chat ?? global.chat,
  };
}
