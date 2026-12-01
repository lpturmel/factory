// Git on the project's host: one worktree per run, and the three merge modes.
import type { HostConn } from "../core/services.ts";

export class GitError extends Error {}

async function git(conn: HostConn, cwd: string, args: string[], opts: { stdin?: string; timeoutMs?: number } = {}) {
  return conn.exec(["git", "-C", cwd, ...args], { timeoutMs: opts.timeoutMs ?? 120_000, stdin: opts.stdin });
}

async function gitOk(conn: HostConn, cwd: string, args: string[]): Promise<string> {
  const r = await git(conn, cwd, args);
  if (r.code !== 0) throw new GitError(`git ${args.join(" ")}: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  return r.stdout.trim();
}

export const worktreePath = (repo: string, runId: string) => `${repo}/.factory/worktrees/${runId}`;
export const branchName = (runId: string) => `factory/${runId}`;

/**
 * The ref a run branches from. With `fetch` (PR merge modes) it fetches `origin/<base>` and uses it, so a run
 * starts from what is on GitHub, not from a local branch that may be days old; it never moves local branches.
 * Falls back to the local `<base>` when there is no origin or the fetch fails.
 */
export async function resolveBaseRef(conn: HostConn, repo: string, base: string, fetch: boolean): Promise<string> {
  if (!fetch) return base;
  await git(conn, repo, ["fetch", "-q", "origin", base], { timeoutMs: 180_000 }).catch(() => null);
  const r = await git(conn, repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`]);
  return r.code === 0 ? `origin/${base}` : base;
}

/** `git worktree add -b factory/<id> .factory/worktrees/<id> <base>`; reuses an existing one. */
export async function addWorktree(conn: HostConn, repo: string, runId: string, base: string): Promise<{ worktree: string; branch: string }> {
  const wt = worktreePath(repo, runId);
  const branch = branchName(runId);
  if (await conn.exists(`${wt}/.git`)) return { worktree: wt, branch };
  const has = await git(conn, repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (has.code === 0) await gitOk(conn, repo, ["worktree", "add", wt, branch]);
  else await gitOk(conn, repo, ["worktree", "add", "-b", branch, wt, base]);
  // Step outputs live in .factory/run/ inside the worktree; never let them be committed.
  await conn.writeFile(`${wt}/.factory/run/.gitignore`, "*\n");
  return { worktree: wt, branch };
}

export async function removeWorktree(conn: HostConn, repo: string, wt: string): Promise<void> {
  await git(conn, repo, ["worktree", "remove", "--force", wt]);
  if (await conn.exists(wt)) await conn.remove(wt);
  await git(conn, repo, ["worktree", "prune"]);
}

/** Commits on HEAD that `base` lacks. Throws GitError when git fails (never reads a failure as 0). */
export async function commitsAhead(conn: HostConn, wt: string, base: string): Promise<number> {
  const out = await gitOk(conn, wt, ["rev-list", "--count", `${base}..HEAD`]);
  const n = Number(out);
  if (!/^\d+$/.test(out) || !Number.isFinite(n)) throw new GitError(`git rev-list --count ${base}..HEAD: unexpected output ${JSON.stringify(out.slice(0, 80))}`);
  return n;
}

export type MergeResult =
  | { ok: true; note: string; pr?: { number: number; url: string }; merged: boolean }
  | { ok: false; note: string };

/** Push the branch and open (or reuse) a PR; `auto` turns on auto-merge, `now` squash-merges it at once. */
export async function mergePr(conn: HostConn, wt: string, o: { base: string; branch: string; title: string; body: string; existing: { number: number; url: string } | null; how: "open" | "auto" | "now" }): Promise<MergeResult> {
  const push = await git(conn, wt, ["push", "--force-with-lease", "-u", "origin", o.branch], { timeoutMs: 300_000 });
  if (push.code !== 0) return { ok: false, note: `push failed: ${(push.stderr || push.stdout).trim().slice(-300)}` };
  let pr = o.existing;
  // A step may already have opened a (draft) PR for this branch, e.g. so CI runs on it.
  let draft = false;
  const found = await conn.exec(["gh", "pr", "view", o.branch, "--json", "number,url,state,isDraft"], { cwd: wt, timeoutMs: 60_000 });
  if (found.code === 0) {
    try {
      const j = JSON.parse(found.stdout) as { number: number; url: string; state: string; isDraft: boolean };
      if (j.state === "OPEN") { pr = { number: j.number, url: j.url }; draft = j.isDraft; }
    } catch { /* not JSON: treat as no PR */ }
  }
  let editNote = "";
  if (pr) {
    // A reused PR keeps its old description unless it is rewritten; a failure here never stops the merge.
    const e = await editPrBody(conn, wt, pr.number, o.body);
    if (!e.ok) editNote = `; description not updated: ${e.error}`;
  }
  if (draft && pr) {
    const r = await conn.exec(["gh", "pr", "ready", String(pr.number)], { cwd: wt, timeoutMs: 60_000 });
    if (r.code !== 0) return { ok: false, note: `gh pr ready #${pr.number} failed: ${(r.stderr || r.stdout).trim().slice(-300)}` };
  }
  if (!pr) {
    const r = await conn.exec(["gh", "pr", "create", "--base", o.base, "--head", o.branch, "--title", o.title, "--body-file", "-"], { cwd: wt, stdin: o.body, timeoutMs: 120_000 });
    const url = r.stdout.trim().split("\n").pop() ?? "";
    const m = /\/pull\/(\d+)/.exec(url);
    if (r.code !== 0 || !m) return { ok: false, note: `gh pr create failed: ${(r.stderr || r.stdout).trim().slice(-300)}` };
    pr = { number: Number(m[1]), url };
  }
  if (o.how === "now") {
    const r = await conn.exec(["gh", "pr", "merge", String(pr.number), "--squash"], { cwd: wt, timeoutMs: 300_000 });
    if (r.code !== 0) return { ok: false, note: `PR #${pr.number} open; gh pr merge --squash failed: ${(r.stderr || r.stdout).trim().slice(-300)}${editNote}` };
    return { ok: true, pr, merged: true, note: `merged PR #${pr.number} (squash)${editNote}` };
  }
  if (o.how === "auto") {
    const r = await conn.exec(["gh", "pr", "merge", String(pr.number), "--auto", "--squash"], { cwd: wt, timeoutMs: 120_000 });
    if (r.code !== 0) return { ok: true, pr, merged: false, note: `PR #${pr.number} open; auto-merge failed: ${(r.stderr || r.stdout).trim().slice(-200)}${editNote}` };
    return { ok: true, pr, merged: false, note: `PR #${pr.number} open with auto-merge (squash)${editNote}` };
  }
  return { ok: true, pr, merged: false, note: `PR #${pr.number} open, awaiting merge${editNote}` };
}

/** `gh pr edit <n> --body-file -`: rewrites a PR's description. Never throws. */
export async function editPrBody(conn: HostConn, wt: string, number: number, body: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const r = await conn.exec(["gh", "pr", "edit", String(number), "--body-file", "-"], { cwd: wt, stdin: body, timeoutMs: 60_000 });
    if (r.code !== 0) return { ok: false, error: `gh pr edit #${number} failed: ${(r.stderr || r.stdout).trim().slice(-200)}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `gh pr edit #${number} failed: ${(e as Error).message}` };
  }
}

/** Merge the base into the branch, then fast-forward the base to the branch. */
export async function mergeLocal(conn: HostConn, repo: string, wt: string, o: { base: string; branch: string }): Promise<MergeResult> {
  const m = await git(conn, wt, ["merge", "--no-edit", o.base]);
  if (m.code !== 0) {
    const files = (await git(conn, wt, ["diff", "--name-only", "--diff-filter=U"])).stdout.trim().split("\n").filter(Boolean);
    await git(conn, wt, ["merge", "--abort"]);
    return { ok: false, note: `merge conflict with ${o.base}${files.length ? ": " + files.join(", ") : ""}` };
  }
  const sha = await gitOk(conn, wt, ["rev-parse", "HEAD"]);
  // Which checkout has the base branch checked out? Fast-forward there so its files follow.
  const list = (await git(conn, repo, ["worktree", "list", "--porcelain"])).stdout.split("\n");
  let cur: string | null = null;
  let holder: string | null = null;
  for (const l of list) {
    if (l.startsWith("worktree ")) cur = l.slice(9);
    else if (l === `branch refs/heads/${o.base}`) holder = cur;
  }
  if (holder) {
    const ff = await git(conn, holder, ["merge", "--ff-only", sha]);
    if (ff.code !== 0) return { ok: false, note: `could not fast-forward ${o.base} in ${holder}: ${(ff.stderr || ff.stdout).trim().slice(-300)}` };
  } else {
    const old = await gitOk(conn, repo, ["rev-parse", `refs/heads/${o.base}`]);
    await gitOk(conn, repo, ["update-ref", `refs/heads/${o.base}`, sha, old]);
  }
  return { ok: true, merged: true, note: `fast-forwarded ${o.base} to ${sha.slice(0, 10)}` };
}
