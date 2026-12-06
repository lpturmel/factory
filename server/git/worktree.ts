import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import type { DiffFileSummary, DiffSummary } from "../../shared/types.ts";
import { localHost } from "../core/host.ts";
import { repoFactoryDir, repoWorktreesDir } from "../core/paths.ts";
import { parseGithubRepoInput } from "./github.ts";

export async function isGitRepo(dir: string): Promise<boolean> {
  const res = await localHost.exec(["git", "rev-parse", "--is-inside-work-tree"], { cwd: dir });
  return res.exitCode === 0 && res.stdout.trim() === "true";
}

export async function detectBaseBranch(dir: string): Promise<string> {
  // Check origin/HEAD symbolic ref first
  const sym = await localHost.exec(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: dir });
  if (sym.exitCode === 0 && sym.stdout.trim()) {
    return sym.stdout.trim().replace(/^origin\//, "");
  }
  const cur = await localHost.exec(["git", "branch", "--show-current"], { cwd: dir });
  if (cur.exitCode === 0 && cur.stdout.trim()) return cur.stdout.trim();
  return "main";
}

export async function detectGithubRepo(dir: string): Promise<string | null> {
  const res = await localHost.exec(["git", "remote", "get-url", "origin"], { cwd: dir });
  if (res.exitCode !== 0 || !res.stdout.trim()) return null;
  return parseGithubRepoInput(res.stdout.trim());
}

export async function hasOriginRemote(dir: string): Promise<boolean> {
  const res = await localHost.exec(["git", "remote", "get-url", "origin"], { cwd: dir });
  return res.exitCode === 0 && !!res.stdout.trim();
}

export function ensureFactoryGitignore(repoPath: string): void {
  const fDir = repoFactoryDir(repoPath);
  mkdirSync(fDir, { recursive: true });
  const giPath = join(fDir, ".gitignore");
  if (!existsSync(giPath)) {
    appendFileSync(giPath, "worktrees/\n", "utf8");
    return;
  }
  const raw = readFileSync(giPath, "utf8");
  if (!raw.includes("worktrees/")) {
    appendFileSync(giPath, `${raw.endsWith("\n") ? "" : "\n"}worktrees/\n`, "utf8");
  }
}

export async function createRunWorktree(
  repoPath: string,
  runId: string,
  baseBranch: string,
  useRemoteBase: boolean,
): Promise<{ worktree: string; branch: string; baseRef: string }> {
  ensureFactoryGitignore(repoPath);
  const wtRoot = repoWorktreesDir(repoPath);
  mkdirSync(wtRoot, { recursive: true });

  let baseRef = baseBranch;
  if (useRemoteBase) {
    const fetchRes = await localHost.exec(["git", "fetch", "origin", baseBranch], { cwd: repoPath });
    if (fetchRes.exitCode === 0) {
      baseRef = `origin/${baseBranch}`;
    }
  }

  const branch = `factory/${runId}`;
  const worktree = join(wtRoot, runId);

  // Clean up any stale worktree or branch with the same id
  if (existsSync(worktree)) {
    await localHost.exec(["git", "worktree", "remove", "--force", worktree], { cwd: repoPath });
  }
  await localHost.exec(["git", "branch", "-D", branch], { cwd: repoPath });

  const add = await localHost.exec(["git", "worktree", "add", "-b", branch, worktree, baseRef], { cwd: repoPath });
  if (add.exitCode !== 0) {
    throw new Error(`git worktree add failed: ${add.stderr.trim() || add.stdout.trim()}`);
  }

  return { worktree, branch, baseRef };
}

export async function removeRunWorktree(repoPath: string, worktree: string | null): Promise<void> {
  if (!worktree) return;
  await localHost.exec(["git", "worktree", "remove", "--force", worktree], { cwd: repoPath });
  await localHost.exec(["git", "worktree", "prune"], { cwd: repoPath });
}

export async function getHeadSha(worktree: string): Promise<string> {
  const res = await localHost.exec(["git", "rev-parse", "HEAD"], { cwd: worktree });
  return res.stdout.trim();
}

export async function isWorktreeClean(worktree: string): Promise<boolean> {
  const res = await localHost.exec(["git", "status", "--porcelain"], { cwd: worktree });
  return res.exitCode === 0 && res.stdout.trim().length === 0;
}

export async function commitDirtyWorktree(worktree: string, message: string): Promise<boolean> {
  if (await isWorktreeClean(worktree)) return false;
  await localHost.exec(["git", "add", "-A"], { cwd: worktree });
  const res = await localHost.exec(["git", "commit", "-m", message], { cwd: worktree });
  return res.exitCode === 0;
}

export async function commitsAhead(worktree: string, baseRef: string): Promise<number> {
  const res = await localHost.exec(["git", "rev-list", "--count", `${baseRef}..HEAD`], { cwd: worktree });
  if (res.exitCode !== 0) return 0;
  return Number.parseInt(res.stdout.trim(), 10) || 0;
}

export async function computeDiffSummary(worktree: string, baseRef: string): Promise<DiffSummary> {
  const [numstat, nameStatus] = await Promise.all([
    localHost.exec(["git", "diff", "--numstat", `${baseRef}...HEAD`], { cwd: worktree }),
    localHost.exec(["git", "diff", "--name-status", `${baseRef}...HEAD`], { cwd: worktree }),
  ]);

  const statusMap = new Map<string, DiffFileSummary["status"]>();
  for (const line of nameStatus.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0]?.[0] ?? "M";
    const filePath = parts[parts.length - 1] ?? "";
    const status: DiffFileSummary["status"] =
      code === "A" ? "added" : code === "D" ? "deleted" : code === "R" ? "renamed" : "modified";
    if (filePath) statusMap.set(filePath, status);
  }

  const files: DiffFileSummary[] = [];
  let totalAdd = 0;
  let totalDel = 0;
  for (const line of numstat.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const deletions = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const filePath = parts.slice(2).join("\t");
    totalAdd += additions;
    totalDel += deletions;
    files.push({
      path: filePath,
      additions,
      deletions,
      status: statusMap.get(filePath) ?? "modified",
    });
  }

  return {
    filesChanged: files.length,
    additions: totalAdd,
    deletions: totalDel,
    files,
  };
}

export async function computeFullDiff(worktree: string, baseRef: string, maxChars = 250_000): Promise<string> {
  const res = await localHost.exec(["git", "diff", `${baseRef}...HEAD`], { cwd: worktree });
  if (res.exitCode !== 0) return "";
  if (res.stdout.length <= maxChars) return res.stdout;
  return `${res.stdout.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} chars]`;
}

export async function checkMergeClean(repoPath: string, baseRef: string, branch: string): Promise<{ clean: boolean; conflictFiles: string[] }> {
  const res = await localHost.exec(["git", "merge-tree", "--write-tree", "--name-only", baseRef, branch], { cwd: repoPath });
  if (res.exitCode === 0) return { clean: true, conflictFiles: [] };
  const conflictFiles = res.stdout
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("CONFLICT") && !l.startsWith("Auto-merging"));
  return { clean: false, conflictFiles };
}
