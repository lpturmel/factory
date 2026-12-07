import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  BacklogBackend,
  InspectRepoResult,
  NamedCheck,
  ProjectConfig,
  ProjectRecord,
  RoleRunners,
} from "../../shared/types.ts";
import { parseRunnerString, runnerToString, ROLES } from "../../shared/types.ts";
import { readMd, writeFileAtomic, writeMdAtomic } from "../core/md.ts";
import {
  projectMetaPath,
  projectsDir,
  repoBacklogDir,
  repoChecksPath,
  repoFactoryDir,
  repoProjectConfigPath,
  slugify,
} from "../core/paths.ts";
import { loadSettings } from "../core/settings.ts";
import { bus } from "../core/bus.ts";
import { detectRepoProfile } from "../checks/detect.ts";
import { formatChecksMd, parseChecksMd } from "../checks/parser.ts";
import {
  checkGithubIssuesEnabled,
  cloneGithubRepo,
  ensureGithubLabel,
  hasGhCli,
  parseGithubRepoInput,
} from "../git/github.ts";
import { detectBaseBranch, detectGithubRepo, ensureFactoryGitignore, isGitRepo } from "../git/worktree.ts";

function parseProjectConfig(repoPath: string): ProjectConfig {
  const parsed = readMd<Record<string, any>>(repoProjectConfigPath(repoPath));
  const d = parsed?.data ?? {};
  const runners: Partial<RoleRunners> = {};
  if (d.runners && typeof d.runners === "object") {
    for (const role of ROLES) {
      const raw = (d.runners as Record<string, unknown>)[role];
      if (typeof raw === "string") {
        const parsedRunner = parseRunnerString(raw);
        if (parsedRunner) runners[role] = parsedRunner;
      }
    }
  }

  return {
    backlog: d.backlog === "github" ? "github" : "local",
    backlogLabel: typeof d.backlog_label === "string" && d.backlog_label.trim() ? d.backlog_label.trim() : "factory",
    baseBranch: typeof d.base_branch === "string" && d.base_branch.trim() ? d.base_branch.trim() : "main",
    visual: Boolean(d.visual),
    devCommand: typeof d.dev_command === "string" && d.dev_command.trim() ? d.dev_command.trim() : undefined,
    devUrl: typeof d.dev_url === "string" && d.dev_url.trim() ? d.dev_url.trim() : undefined,
    maxIterationsNormal: typeof d.max_iterations_normal === "number" ? d.max_iterations_normal : 3,
    checkTimeoutSeconds: Number.isSafeInteger(d.check_timeout_seconds) && d.check_timeout_seconds > 0 ? d.check_timeout_seconds : undefined,
    checkIdleSeconds: Number.isSafeInteger(d.check_idle_seconds) && d.check_idle_seconds > 0 ? d.check_idle_seconds : undefined,
    maxIterationsGoal: typeof d.max_iterations_goal === "number" ? d.max_iterations_goal : 8,
    runners: Object.keys(runners).length ? runners : undefined,
  };
}

function saveProjectConfig(repoPath: string, config: ProjectConfig): void {
  const runnersOut: Record<string, string> = {};
  if (config.runners) {
    for (const role of ROLES) {
      if (config.runners[role]) runnersOut[role] = runnerToString(config.runners[role]!);
    }
  }
  writeMdAtomic(
    repoProjectConfigPath(repoPath),
    {
      backlog: config.backlog,
      backlog_label: config.backlogLabel,
      base_branch: config.baseBranch,
      visual: config.visual,
      dev_command: config.devCommand,
      dev_url: config.devUrl,
      max_iterations_normal: config.maxIterationsNormal,
      max_iterations_goal: config.maxIterationsGoal,
      check_timeout_seconds: config.checkTimeoutSeconds,
      check_idle_seconds: config.checkIdleSeconds,
      runners: Object.keys(runnersOut).length ? runnersOut : undefined,
    },
    "# Factory Project Config\n",
  );
}

export function getProject(slug: string): ProjectRecord | null {
  const meta = readMd<Record<string, any>>(projectMetaPath(slug));
  if (!meta) return null;
  const repoPath = String(meta.data.path ?? "");
  if (!repoPath || !existsSync(repoPath)) return null;

  const config = parseProjectConfig(repoPath);
  const checks = existsSync(repoChecksPath(repoPath))
    ? parseChecksMd(readFileSync(repoChecksPath(repoPath), "utf8"))
    : [];

  return {
    slug: String(meta.data.slug ?? slug),
    name: String(meta.data.name ?? slug),
    path: repoPath,
    repo: typeof meta.data.repo === "string" && meta.data.repo ? meta.data.repo : null,
    addedAt: String(meta.data.added_at ?? new Date().toISOString()),
    config,
    checks,
  };
}

export function listProjects(): ProjectRecord[] {
  const dir = projectsDir();
  if (!existsSync(dir)) return [];
  const out: ProjectRecord[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md")) continue;
    const slug = file.slice(0, -3);
    const proj = getProject(slug);
    if (proj) out.push(proj);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function inspectRepo(input: { path?: string; githubRepo?: string }): Promise<InspectRepoResult> {
  const hasGh = await hasGhCli();

  if (input.githubRepo && !input.path) {
    const parsedRepo = parseGithubRepoInput(input.githubRepo);
    if (!parsedRepo) throw new Error("Enter a valid GitHub repo (e.g. owner/repo or https://github.com/owner/repo).");
    const repoName = parsedRepo.split("/")[1];
    const destPath = join(loadSettings().workspacesDir, repoName);
    const alreadyCloned = existsSync(destPath) && (await isGitRepo(destPath));
    if (alreadyCloned) {
      return inspectRepo({ path: destPath });
    }
    const issuesOn = hasGh ? await checkGithubIssuesEnabled(parsedRepo) : false;
    return {
      path: destPath,
      name: repoName,
      slug: slugify(repoName),
      isGitRepo: true,
      baseBranch: "main",
      repo: parsedRepo,
      hasGithubCli: hasGh,
      githubIssuesEnabled: issuesOn,
      visual: false,
      visualReason: "Will auto-detect checks and UI framework immediately after cloning.",
      hasCi: false,
      suggestedChecks: [],
      existingFactory: false,
    };
  }

  const rawPath = (input.path ?? "").trim();
  if (!rawPath) throw new Error("Provide a local folder path or a GitHub repo.");
  const expanded = rawPath.startsWith("~/") ? join(process.env.HOME ?? "", rawPath.slice(2)) : rawPath;
  const absPath = resolve(expanded);
  if (!existsSync(absPath)) throw new Error(`Folder does not exist: ${absPath}`);

  const gitOk = await isGitRepo(absPath);
  const name = basename(absPath);
  const baseBranch = gitOk ? await detectBaseBranch(absPath) : "main";
  const repo = gitOk ? await detectGithubRepo(absPath) : null;
  const issuesOn = repo && hasGh ? await checkGithubIssuesEnabled(repo) : false;
  const existingFactory = existsSync(repoProjectConfigPath(absPath));

  const profile = detectRepoProfile(absPath);
  const existingChecks = existsSync(repoChecksPath(absPath))
    ? parseChecksMd(readFileSync(repoChecksPath(absPath), "utf8"))
    : null;

  return {
    path: absPath,
    name,
    slug: slugify(name),
    isGitRepo: gitOk,
    baseBranch,
    repo,
    hasGithubCli: hasGh,
    githubIssuesEnabled: issuesOn,
    visual: profile.visual,
    visualReason: profile.visualReason,
    hasCi: profile.hasCi,
    devCommand: profile.devCommand,
    devUrl: profile.devUrl,
    suggestedChecks: existingChecks && existingChecks.length ? existingChecks : profile.checks,
    existingFactory,
  };
}

export interface OnboardProjectRequest {
  path?: string;
  githubRepo?: string;
  repo?: string; // Explicit GitHub owner/repo override for issues & PRs
  name?: string;
  backlog: BacklogBackend;
  backlogLabel?: string;
  baseBranch?: string;
  visual?: boolean;
  devCommand?: string;
  devUrl?: string;
  checks?: NamedCheck[];
}

export async function onboardProject(req: OnboardProjectRequest): Promise<ProjectRecord> {
  let absPath: string;
  let detectedRepo: string | null = null;

  if (req.githubRepo && !req.path) {
    const parsedRepo = parseGithubRepoInput(req.githubRepo);
    if (!parsedRepo) throw new Error("Invalid GitHub repo format.");
    detectedRepo = parsedRepo;
    const repoName = parsedRepo.split("/")[1];
    const wsDir = loadSettings().workspacesDir;
    mkdirSync(wsDir, { recursive: true });
    absPath = resolve(join(wsDir, repoName));

    if (!existsSync(absPath)) {
      const cloned = await cloneGithubRepo(parsedRepo, absPath);
      if (!cloned.ok) throw new Error(cloned.error ?? `Failed to clone ${parsedRepo}`);
    }
  } else {
    const rawPath = (req.path ?? "").trim();
    const expanded = rawPath.startsWith("~/") ? join(process.env.HOME ?? "", rawPath.slice(2)) : rawPath;
    absPath = resolve(expanded);
    if (!existsSync(absPath)) throw new Error(`Folder does not exist: ${absPath}`);
  }

  if (!(await isGitRepo(absPath))) {
    throw new Error(`Folder is not a git repository: ${absPath}`);
  }

  const explicitRepo = req.repo?.trim() ? parseGithubRepoInput(req.repo) : null;
  const repo = explicitRepo ?? detectedRepo ?? (await detectGithubRepo(absPath));
  const baseBranch = req.baseBranch?.trim() || (await detectBaseBranch(absPath));
  const profile = detectRepoProfile(absPath);

  const backlog: BacklogBackend = req.backlog === "github" ? "github" : "local";
  const backlogLabel = (req.backlogLabel || "factory").trim() || "factory";

  if (backlog === "github") {
    if (!repo) throw new Error("GitHub Issues backlog requires a configured GitHub repository (owner/repo).");
    const ensured = await ensureGithubLabel(repo, backlogLabel);
    if (!ensured.ok) throw new Error(`Could not configure GitHub label '${backlogLabel}' on ${repo}: ${ensured.error}`);
  }

  const name = req.name?.trim() || basename(absPath);
  const slug = slugify(name);
  const visual = req.visual !== undefined ? req.visual : profile.visual;
  const checks = req.checks && req.checks.length > 0 ? req.checks : profile.checks;

  mkdirSync(repoFactoryDir(absPath), { recursive: true });
  // Only create local `.factory/backlog/` when backlog backend is local markdown!
  if (backlog === "local") {
    mkdirSync(repoBacklogDir(absPath), { recursive: true });
  }
  ensureFactoryGitignore(absPath);

  const config: ProjectConfig = {
    backlog,
    backlogLabel,
    baseBranch,
    visual,
    devCommand: req.devCommand?.trim() || profile.devCommand,
    devUrl: req.devUrl?.trim() || profile.devUrl,
    maxIterationsNormal: 3,
    maxIterationsGoal: 8,
  };

  saveProjectConfig(absPath, config);
  writeFileAtomic(repoChecksPath(absPath), formatChecksMd(checks));

  const addedAt = new Date().toISOString();
  writeMdAtomic(projectMetaPath(slug), {
    name,
    slug,
    path: absPath,
    repo,
    added_at: addedAt,
  });

  bus.emit({ type: "project:updated", project: slug });
  return getProject(slug)!;
}

export async function updateProjectSettings(
  slug: string,
  patch: {
    repo?: string | null;
    config?: Partial<ProjectConfig>;
    checks?: NamedCheck[];
  },
): Promise<ProjectRecord> {
  const proj = getProject(slug);
  if (!proj) throw new Error(`Project not found: ${slug}`);

  const nextRepo =
    patch.repo !== undefined
      ? patch.repo && patch.repo.trim()
        ? parseGithubRepoInput(patch.repo) ?? proj.repo
        : null
      : proj.repo;

  const nextConfig: ProjectConfig = {
    ...proj.config,
    ...(patch.config ?? {}),
  };

  if (nextConfig.backlog === "github") {
    if (!nextRepo) throw new Error("GitHub Issues backlog requires a configured GitHub repo (owner/repo).");
    await ensureGithubLabel(nextRepo, nextConfig.backlogLabel);
  } else {
    mkdirSync(repoBacklogDir(proj.path), { recursive: true });
  }

  saveProjectConfig(proj.path, nextConfig);
  if (patch.checks !== undefined) {
    writeFileAtomic(repoChecksPath(proj.path), formatChecksMd(patch.checks));
  }

  if (nextRepo !== proj.repo) {
    writeMdAtomic(projectMetaPath(slug), {
      name: proj.name,
      slug: proj.slug,
      path: proj.path,
      repo: nextRepo,
      added_at: proj.addedAt,
    });
  }

  bus.emit({ type: "project:updated", project: slug });
  return getProject(slug)!;
}

export function removeProject(slug: string): boolean {
  const p = projectMetaPath(slug);
  if (!existsSync(p)) return false;
  rmSync(p, { force: true });
  bus.emit({ type: "project:updated", project: slug });
  return true;
}
