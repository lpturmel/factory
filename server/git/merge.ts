import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckRunResult, CiGateResult, DiffSummary, ReviewResult, ScreenshotItem } from "../../shared/types.ts";
import { localHost } from "../core/host.ts";
import { runScreenshotsDir } from "../core/paths.ts";
import { checkMergeClean } from "./worktree.ts";
import { closeGithubIssue } from "./github.ts";

const SCREENSHOTS_BRANCH = "factory-screenshots";

/**
 * Publishes run screenshots to a dedicated orphan branch (`factory-screenshots`) so the PR code
 * diff stays completely clean, and returns GitHub-native blob URLs (`?raw=true`) that render
 * natively on both public and private GitHub repositories.
 */
export async function publishScreenshotsToGithub(
  repoPath: string,
  repoSlug: string,
  projectSlug: string,
  runId: string,
  screenshots: ScreenshotItem[],
): Promise<ScreenshotItem[]> {
  if (!screenshots.length) return screenshots;

  const tempDir = join(tmpdir(), `factory-shots-git-${runId}-${Date.now()}`);
  try {
    // Fetch existing orphan branch if present on origin
    const fetched = await localHost.exec(["git", "fetch", "origin", SCREENSHOTS_BRANCH], { cwd: repoPath });
    if (fetched.exitCode === 0) {
      await localHost.exec(["git", "worktree", "add", "--detach", tempDir, "FETCH_HEAD"], { cwd: repoPath });
      await localHost.exec(["git", "checkout", "-B", SCREENSHOTS_BRANCH], { cwd: tempDir });
    } else {
      await localHost.exec(["git", "worktree", "add", "--orphan", "-b", SCREENSHOTS_BRANCH, tempDir], { cwd: repoPath });
    }

    const destDir = join(tempDir, runId);
    mkdirSync(destDir, { recursive: true });
    const srcRoot = runScreenshotsDir(projectSlug, runId);

    const updated: ScreenshotItem[] = [];
    let copied = 0;
    for (const shot of screenshots) {
      const srcFile = join(srcRoot, shot.id);
      if (!existsSync(srcFile)) {
        updated.push(shot);
        continue;
      }
      const flatName = shot.id.replace(/\//g, "-");
      copyFileSync(srcFile, join(destDir, flatName));
      copied++;
      updated.push({
        ...shot,
        prUrl: `https://github.com/${repoSlug}/blob/${SCREENSHOTS_BRANCH}/${runId}/${encodeURIComponent(flatName)}?raw=true`,
      });
    }

    if (copied === 0) return screenshots;

    await localHost.exec(["git", "add", runId], { cwd: tempDir });
    await localHost.exec(["git", "commit", "-m", `Add visual check screenshots for ${runId}`], { cwd: tempDir });
    const push = await localHost.exec(["git", "push", "origin", `HEAD:refs/heads/${SCREENSHOTS_BRANCH}`], { cwd: tempDir });
    if (push.exitCode !== 0) {
      return screenshots; // Best-effort; fall back gracefully without breaking PR creation
    }
    return updated;
  } catch {
    return screenshots;
  } finally {
    await localHost.exec(["git", "worktree", "remove", "--force", tempDir], { cwd: repoPath });
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function buildPrBody(params: {
  taskTitle: string;
  mode: "normal" | "goal";
  scopeReason: string | null;
  mergePolicy: "auto-merge" | "human-review";
  whatChanged: string[];
  checks: CheckRunResult | null;
  review: ReviewResult | null;
  ci?: CiGateResult | null;
  diff: DiffSummary | null;
  screenshots: ScreenshotItem[];
  issueNumber: number | null;
}): string {
  const lines: string[] = [];
  const ciVerified = Boolean(params.ci && params.ci.passed && !params.ci.skipped);
  const passSummary = ciVerified ? "All checks, review & CI passed" : "All checks & review passed";

  if (params.mergePolicy === "human-review") {
    lines.push(
      `> **${passSummary}** — requesting your review because of scope${params.scopeReason ? `: ${params.scopeReason}` : "."}`,
    );
  } else {
    lines.push(`> **${passSummary}** — flagged for auto-merge${params.scopeReason ? ` (${params.scopeReason})` : ""}.`);
  }
  lines.push("");

  if (params.whatChanged.length) {
    lines.push("## What changed");
    for (const bullet of params.whatChanged) {
      lines.push(`- ${bullet.replace(/^[-*]\s*/, "")}`);
    }
    lines.push("");
  }

  if (params.checks && params.checks.checks.length) {
    lines.push("## Checks");
    for (const c of params.checks.checks) {
      const icon = c.passed ? "PASS" : "FAIL";
      const secs = (c.durationMs / 1000).toFixed(1);
      lines.push(`- **${c.name}** — ${icon} (${secs}s)`);
    }
    if (params.ci && !params.ci.skipped) {
      const secs = (params.ci.durationMs / 1000).toFixed(1);
      lines.push(`- **GitHub CI** — ${params.ci.passed ? "PASS" : "FAIL"} (${secs}s)${params.ci.summary ? ` · ${params.ci.summary}` : ""}`);
    }
    lines.push("");
  } else if (params.ci && !params.ci.skipped) {
    lines.push("## Checks");
    const secs = (params.ci.durationMs / 1000).toFixed(1);
    lines.push(`- **GitHub CI** — ${params.ci.passed ? "PASS" : "FAIL"} (${secs}s)${params.ci.summary ? ` · ${params.ci.summary}` : ""}`);
    lines.push("");
  }

  if (params.review && params.review.findings.length) {
    lines.push(params.mode === "goal" ? "## Goal Checklist" : "## Review");
    for (const f of params.review.findings) {
      lines.push(`- [${f.passed ? "x" : " "}] ${f.item}${f.finding ? ` — ${f.finding}` : ""}`);
    }
    lines.push("");
  }

  const prShots = params.screenshots.filter((s) => s.prUrl);
  if (prShots.length) {
    lines.push("## Visual Checks");
    for (const s of prShots) {
      lines.push(`### ${s.label}`);
      lines.push(`![${s.label}](${s.prUrl})`);
      lines.push("");
    }
  }

  if (params.diff) {
    lines.push(`_${params.diff.filesChanged} files changed (+${params.diff.additions} / -${params.diff.deletions})_`);
    lines.push("");
  }

  if (params.issueNumber) {
    lines.push(`Closes #${params.issueNumber}`);
  }

  return lines.join("\n").trim() + "\n";
}

export async function pushAndOpenPr(params: {
  repoPath: string;
  worktree: string;
  repoSlug: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
  draft?: boolean;
}): Promise<{ prUrl: string; prNumber: number }> {
  const push = await localHost.exec(["git", "push", "--force-with-lease", "-u", "origin", params.branch], {
    cwd: params.worktree,
  });
  if (push.exitCode !== 0) {
    throw new Error(`git push failed: ${push.stderr.trim() || push.stdout.trim()}`);
  }

  // Check if a PR already exists for this branch
  const existing = await localHost.exec(
    ["gh", "pr", "view", params.branch, "--repo", params.repoSlug, "--json", "number,url,isDraft,state"],
    { cwd: params.worktree },
  );
  if (existing.exitCode === 0 && existing.stdout.trim()) {
    const data = JSON.parse(existing.stdout) as { number: number; url: string; isDraft?: boolean; state?: string };
    if (data.state === "OPEN") {
      await localHost.exec(
        ["gh", "pr", "edit", String(data.number), "--repo", params.repoSlug, "--title", params.title, "--body", params.body],
        { cwd: params.worktree },
      );
      if (!params.draft && data.isDraft) {
        const ready = await localHost.exec(["gh", "pr", "ready", String(data.number), "--repo", params.repoSlug], {
          cwd: params.worktree,
        });
        if (ready.exitCode !== 0) {
          throw new Error(`gh pr ready failed: ${ready.stderr.trim() || ready.stdout.trim()}`);
        }
      }
      return { prUrl: data.url, prNumber: data.number };
    }
  }

  const createArgs = [
    "gh",
    "pr",
    "create",
    "--repo",
    params.repoSlug,
    "--base",
    params.baseBranch,
    "--head",
    params.branch,
    "--title",
    params.title,
    "--body",
    params.body,
  ];
  if (params.draft) createArgs.push("--draft");
  const created = await localHost.exec(createArgs, { cwd: params.worktree });
  if (created.exitCode !== 0) {
    throw new Error(`gh pr create failed: ${created.stderr.trim() || created.stdout.trim()}`);
  }
  const prUrl = created.stdout.trim().split(/\s+/).pop() ?? "";
  const m = /\/pull\/(\d+)$/.exec(prUrl);
  if (!m) throw new Error(`Could not parse PR URL: ${prUrl}`);
  return { prUrl, prNumber: Number(m[1]) };
}

export async function mergeGithubPr(
  repoSlug: string,
  prNumber: number,
  issueNumber: number | null,
): Promise<{ merged: boolean; autoMergeEnabled?: boolean; mergeConflict?: boolean; error?: string }> {
  // Try immediate squash-merge first
  const res = await localHost.exec([
    "gh",
    "pr",
    "merge",
    String(prNumber),
    "--repo",
    repoSlug,
    "--squash",
    "--delete-branch",
  ]);
  if (res.exitCode === 0) {
    if (issueNumber) {
      await closeGithubIssue(repoSlug, issueNumber, `Merged via PR #${prNumber}.`).catch(() => {});
    }
    return { merged: true };
  }
  // Base can advance after green CI. Only a confirmed conflict is fixable by Builder.
  const state = await localHost.exec([
    "gh", "pr", "view", String(prNumber), "--repo", repoSlug, "--json", "mergeable", "-q", ".mergeable",
  ]);
  if (state.exitCode === 0 && state.stdout.trim() === "CONFLICTING") {
    return { merged: false, mergeConflict: true, error: "PR conflicts with its base" };
  }
  // If repo requires CI checks, fall back to GitHub auto-merge
  const auto = await localHost.exec([
    "gh",
    "pr",
    "merge",
    String(prNumber),
    "--repo",
    repoSlug,
    "--squash",
    "--auto",
    "--delete-branch",
  ]);
  if (auto.exitCode === 0) {
    return { merged: true, autoMergeEnabled: true };
  }
  return { merged: false, error: (res.stderr || auto.stderr || "gh pr merge failed").trim() };
}

export async function mergeLocalBranch(
  repoPath: string,
  baseBranch: string,
  branch: string,
  commitMessage: string,
): Promise<{ ok: boolean; conflictFiles?: string[]; error?: string }> {
  const check = await checkMergeClean(repoPath, baseBranch, branch);
  if (!check.clean) {
    return { ok: false, conflictFiles: check.conflictFiles, error: `Merge conflicts in: ${check.conflictFiles.join(", ")}` };
  }

  const cur = await localHost.exec(["git", "branch", "--show-current"], { cwd: repoPath });
  const prevBranch = cur.stdout.trim();
  if (prevBranch !== baseBranch) {
    const co = await localHost.exec(["git", "checkout", baseBranch], { cwd: repoPath });
    if (co.exitCode !== 0) {
      return { ok: false, error: `Could not checkout ${baseBranch}: ${co.stderr.trim()}` };
    }
  }

  const merge = await localHost.exec(["git", "merge", "--squash", branch], { cwd: repoPath });
  if (merge.exitCode !== 0) {
    await localHost.exec(["git", "merge", "--abort"], { cwd: repoPath });
    return { ok: false, error: `git merge --squash failed: ${merge.stderr.trim()}` };
  }

  const commit = await localHost.exec(["git", "commit", "-m", commitMessage], { cwd: repoPath });
  if (commit.exitCode !== 0) {
    return { ok: false, error: `git commit after squash failed: ${commit.stderr.trim()}` };
  }

  await localHost.exec(["git", "branch", "-D", branch], { cwd: repoPath });
  return { ok: true };
}
