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

/** The worktree's HEAD commit; null when git cannot say. */
export async function headOf(conn: HostConn, wt: string): Promise<string | null> {
  const r = await git(conn, wt, ["rev-parse", "HEAD"], { timeoutMs: 60_000 }).catch(() => null);
  return r && r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * The git tree id of everything in the worktree right now: committed, staged, modified and untracked files
 * (ignored ones left out), through a copy of the index so the real one is never touched (the copy keeps its
 * stat cache, so only changed files are hashed). Two equal ids mean the code is the same, however it got there
 * (no commits, or a commit and its revert). Null when git cannot say.
 */
export async function contentId(conn: HostConn, wt: string): Promise<string | null> {
  const script = [
    "set -e",
    'idx="$(mktemp)"',
    'trap \'rm -f "$idx"\' EXIT',
    'real="$(git rev-parse --git-path index)"',
    'if [ -f "$real" ]; then cp "$real" "$idx"; else rm -f "$idx"; GIT_INDEX_FILE="$idx" git read-tree HEAD; fi',
    'GIT_INDEX_FILE="$idx" git add -A',
    'GIT_INDEX_FILE="$idx" git write-tree',
  ].join("\n");
  const r = await conn.exec(["sh", "-c", script], { cwd: wt, timeoutMs: 120_000 }).catch(() => null);
  const id = r && r.code === 0 ? r.stdout.trim().split("\n").at(-1)?.trim() ?? "" : "";
  return /^[0-9a-f]{40,64}$/.test(id) ? id : null;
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

/** `git push --force-with-lease -u origin <branch>`. Never throws. */
export async function pushBranch(conn: HostConn, wt: string, branch: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const r = await git(conn, wt, ["push", "--force-with-lease", "-u", "origin", branch], { timeoutMs: 300_000 });
    if (r.code !== 0) return { ok: false, error: `push failed: ${(r.stderr || r.stdout).trim().slice(-300)}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `push failed: ${(e as Error).message}` };
  }
}

/** The branch's open PR, from `gh pr view <branch>`; null when there is none or gh fails. Never throws. */
export async function findOpenPr(conn: HostConn, wt: string, branch: string): Promise<{ number: number; url: string; draft: boolean } | null> {
  try {
    const found = await conn.exec(["gh", "pr", "view", branch, "--json", "number,url,state,isDraft"], { cwd: wt, timeoutMs: 60_000 });
    if (found.code !== 0) return null;
    const j = JSON.parse(found.stdout) as { number: number; url: string; state: string; isDraft: boolean };
    return j.state === "OPEN" && Number.isInteger(j.number) ? { number: j.number, url: j.url, draft: !!j.isDraft } : null;
  } catch { return null; }
}

/** `gh pr create`; returns the new PR or why it failed. */
async function createPr(conn: HostConn, wt: string, o: { base: string; branch: string; title: string; body: string; draft: boolean }): Promise<{ ok: true; pr: { number: number; url: string } } | { ok: false; error: string }> {
  const r = await conn.exec(["gh", "pr", "create", ...(o.draft ? ["--draft"] : []), "--base", o.base, "--head", o.branch, "--title", o.title, "--body-file", "-"], { cwd: wt, stdin: o.body, timeoutMs: 120_000 });
  const url = r.stdout.trim().split("\n").pop() ?? "";
  const m = /\/pull\/(\d+)/.exec(url);
  if (r.code !== 0 || !m) return { ok: false, error: `gh pr create${o.draft ? " --draft" : ""} failed: ${(r.stderr || r.stdout).trim().slice(-300)}` };
  return { ok: true, pr: { number: Number(m[1]), url } };
}

/**
 * Opens the run's draft PR early, while the steps still run: reuses the branch's open PR when there is one
 * (and rewrites its description), else `gh pr create --draft`. Never throws.
 */
export async function openDraftPr(conn: HostConn, wt: string, o: { base: string; branch: string; title: string; body: string }): Promise<{ ok: true; pr: { number: number; url: string }; created: boolean; note: string } | { ok: false; error: string }> {
  try {
    const found = await findOpenPr(conn, wt, o.branch);
    if (found) {
      const e = await editPrBody(conn, wt, found.number, o.body);
      return { ok: true, pr: { number: found.number, url: found.url }, created: false, note: e.ok ? "" : `description not updated: ${e.error}` };
    }
    const c = await createPr(conn, wt, { ...o, draft: true });
    return c.ok ? { ok: true, pr: c.pr, created: true, note: "" } : c;
  } catch (e) {
    return { ok: false, error: `opening the draft PR failed: ${(e as Error).message}` };
  }
}

/**
 * Whether HEAD merges cleanly into `ref`, without touching the worktree or the index
 * (`git merge-tree --write-tree`). Throws GitError when git cannot tell.
 */
export async function conflictsWith(conn: HostConn, wt: string, ref: string): Promise<{ clean: true } | { clean: false; files: string[] }> {
  const r = await git(conn, wt, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", ref]);
  if (r.code === 0) return { clean: true };
  if (r.code !== 1) throw new GitError(`git merge-tree HEAD ${ref}: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  // Exit 1: the first line is the tree, then one conflicted path per line.
  const files = [...new Set(r.stdout.split("\n").slice(1).map((l) => l.trim()).filter(Boolean))];
  return { clean: false, files };
}

/** Aborts a merge left in progress in the worktree (no-op when there is none). Never throws. */
export async function abortMerge(conn: HostConn, wt: string): Promise<boolean> {
  try {
    const head = await git(conn, wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    if (head.code !== 0) return false;
    await git(conn, wt, ["merge", "--abort"]);
    return true;
  } catch { return false; }
}

/** Push the branch and open (or reuse) a PR; `auto` turns on auto-merge, `now` squash-merges it at once. */
export async function mergePr(conn: HostConn, wt: string, o: { base: string; branch: string; title: string; body: string; existing: { number: number; url: string } | null; how: "open" | "auto" | "now" }): Promise<MergeResult> {
  const push = await pushBranch(conn, wt, o.branch);
  if (!push.ok) return { ok: false, note: push.error };
  let pr = o.existing;
  // The engine opened a draft PR while the steps ran (or a step did): reuse it and mark it ready.
  let draft = false;
  const found = await findOpenPr(conn, wt, o.branch);
  if (found) { pr = { number: found.number, url: found.url }; draft = found.draft; }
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
    const c = await createPr(conn, wt, { base: o.base, branch: o.branch, title: o.title, body: o.body, draft: false });
    if (!c.ok) return { ok: false, note: c.error };
    pr = c.pr;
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
