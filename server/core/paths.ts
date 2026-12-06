import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function factoryHome(): string {
  return resolve(process.env.FACTORY_HOME || join(homedir(), ".factory"));
}

export function settingsPath(): string {
  return join(factoryHome(), "settings.md");
}

export function projectsDir(): string {
  return join(factoryHome(), "projects");
}

export function projectMetaPath(slug: string): string {
  return join(projectsDir(), `${slug}.md`);
}

export function runsRootDir(): string {
  return join(factoryHome(), "runs");
}

export function projectRunsDir(projectSlug: string): string {
  return join(runsRootDir(), projectSlug);
}

export function runDir(projectSlug: string, runId: string): string {
  return join(projectRunsDir(projectSlug), runId);
}

export function runMdPath(projectSlug: string, runId: string): string {
  return join(runDir(projectSlug, runId), "run.md");
}

export function runEventsPath(projectSlug: string, runId: string): string {
  return join(runDir(projectSlug, runId), "events.jsonl");
}

export function runScreenshotsDir(projectSlug: string, runId: string): string {
  return join(runDir(projectSlug, runId), "screenshots");
}

export function chatsDir(projectSlug: string): string {
  return join(factoryHome(), "chats", projectSlug);
}

export function secretsDir(): string {
  return join(factoryHome(), "secrets");
}

export function schedulesDir(): string {
  return join(factoryHome(), "schedules");
}

export function githubBacklogCachePath(projectSlug: string): string {
  return join(factoryHome(), "cache", "github-backlog", `${projectSlug}.json`);
}

export function skillsDir(): string {
  return resolve(import.meta.dir, "../../skills");
}

// Inside a target project repo:
export function repoFactoryDir(repoPath: string): string {
  return join(repoPath, ".factory");
}

export function repoProjectConfigPath(repoPath: string): string {
  return join(repoFactoryDir(repoPath), "project.md");
}

export function repoChecksPath(repoPath: string): string {
  return join(repoFactoryDir(repoPath), "checks.md");
}

export function repoVerifyPath(repoPath: string): string {
  return join(repoFactoryDir(repoPath), "verify.md");
}

export function repoBacklogDir(repoPath: string): string {
  return join(repoFactoryDir(repoPath), "backlog");
}

export function repoWorktreesDir(repoPath: string): string {
  return join(repoFactoryDir(repoPath), "worktrees");
}

export function factoryBinDir(): string {
  return resolve(import.meta.dir, "../../bin");
}

export function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return s || "item";
}
