import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRig, type Rig, sh, STEP } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  if (rig) { await rig.engine.idle(); rig.cleanup(); rig = null; }
});

/**
 * Puts a fake `gh` first on PATH: it logs its args, answers `pr create` with a PR URL, and saves the body it
 * gets on stdin (`pr create` to gh-create.md, each `pr edit` appended to gh-edit.md). `editFails` makes
 * `pr edit` exit 1.
 */
async function withFakeGh(r: Rig, fn: (log: string) => Promise<void>, prView = "", o: { editFails?: boolean } = {}) {
  const bin = join(r.root, "bin");
  const log = join(r.root, "gh.log");
  mkdirSync(bin, { recursive: true });
  const view = prView ? `if [ "$1 $2" = "pr view" ]; then echo '${prView}'; fi\n` : "";
  const create = `if [ "$1 $2" = "pr create" ]; then cat > '${join(r.root, "gh-create.md")}'; echo https://github.com/acme/demo/pull/7; fi\n`;
  const edit = `if [ "$1 $2" = "pr edit" ]; then echo "===== edit $3" >> '${join(r.root, "gh-edit.md")}'; cat >> '${join(r.root, "gh-edit.md")}'; ${o.editFails ? "echo 'edit refused' >&2; exit 1; " : ""}fi\n`;
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> '${log}'\n${view}${create}${edit}exit 0\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  try { await fn(log); } finally { process.env.PATH = old; }
}

const ghBody = (r: Rig, which: "create" | "edit") => {
  const p = join(r.root, `gh-${which}.md`);
  return existsSync(p) ? readFileSync(p, "utf8") : "";
};

/** A bare origin the repo pushes to, so the PR modes can push. */
function addOrigin(r: Rig): string {
  const origin = join(r.root, "origin.git");
  sh(r.root, "git", "init", "-q", "--bare", origin);
  sh(r.repo, "git", "remote", "add", "origin", origin);
  sh(r.repo, "git", "push", "-q", "origin", "main");
  return origin;
}

describe("engine: merge modes", () => {
  for (const mode of ["pr", "pr-auto"] as const) {
    it(`${mode}: pushes the branch, opens a PR${mode === "pr-auto" ? " with auto-merge" : ""}, card to review`, async () => {
      rig = makeRig({ settings: { merge: mode }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
      const r = rig;
      const origin = join(r.root, "origin.git");
      sh(r.root, "git", "init", "-q", "--bare", origin);
      sh(r.repo, "git", "remote", "add", "origin", origin);
      sh(r.repo, "git", "push", "-q", "origin", "main");
      r.addTask("pr");
      r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- made pr.txt\n", commit: "pr.txt" }] } });
      await withFakeGh(r, async (log) => {
        const run = await r.engine.dispatch("demo", { task: "pr" });
        await r.waitFor(run.id, (s) => s === "done");
        const d = (await r.engine.get(run.id))!;
        expect(d.run.pr).toEqual({ number: 7, url: "https://github.com/acme/demo/pull/7" });
        expect(d.worktree).not.toBeNull();
        expect(r.moves.at(-1)!.status).toBe("review");
        expect(sh(origin, "git", "branch", "--list", `factory/${run.id}`)).toContain(run.id);
        const gh = readFileSync(log, "utf8");
        expect(gh).toContain(`pr create --base main --head factory/${run.id}`);
        if (mode === "pr-auto") expect(gh).toContain("pr merge 7 --auto --squash");
        else expect(gh).not.toContain("pr merge");
        expect(d.run.note).toContain("PR #7");
        // The body is a brief: what needs you first, then what changed, then the step summaries.
        const body = ghBody(r, "create");
        expect(body).toContain("ready for your review");
        expect(body.indexOf("## Needs your attention")).toBeGreaterThanOrEqual(0);
        expect(body.indexOf("## Needs your attention")).toBeLessThan(body.indexOf("## What changed"));
        expect(body.indexOf("## What changed")).toBeLessThan(body.indexOf("## Steps"));
        expect(body).toContain("pr.txt");
        expect(body).toContain("- made pr.txt");
        expect(body).toContain(`Factory run \`${run.id}\``);
        expect(gh).not.toContain("pr edit");
      });
    }, 30_000);
  }

  it("pr-merge: squash-merges the PR at once, card to done, worktree removed", async () => {
    rig = makeRig({ settings: { merge: "pr-merge" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    const origin = join(r.root, "origin.git");
    sh(r.root, "git", "init", "-q", "--bare", origin);
    sh(r.repo, "git", "remote", "add", "origin", origin);
    sh(r.repo, "git", "push", "-q", "origin", "main");
    r.addTask("now");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- made n.txt\n", commit: "n.txt" }] } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "now" });
      await r.waitFor(run.id, (s) => s === "done");
      const d = (await r.engine.get(run.id))!;
      const gh = readFileSync(log, "utf8");
      expect(gh).toContain("pr merge 7 --squash");
      expect(gh).not.toContain("--auto");
      expect(d.run.note).toContain("merged PR #7");
      expect(d.worktree).toBeNull();
      expect(r.moves.at(-1)!.status).toBe("done");
    });
  }, 30_000);

  it("PR modes branch from a freshly fetched origin/<base>, not a stale local base", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    const origin = join(r.root, "origin.git");
    sh(r.root, "git", "init", "-q", "--bare", origin);
    sh(r.repo, "git", "remote", "add", "origin", origin);
    sh(r.repo, "git", "push", "-q", "origin", "main");
    // Someone else lands a commit on GitHub's main; the local main never hears of it.
    const other = join(r.root, "other");
    sh(r.root, "git", "clone", "-q", origin, other);
    writeFileSync(join(other, "upstream.txt"), "new on origin\n");
    sh(other, "git", "add", "-A");
    sh(other, "git", "-c", "user.email=o@x", "-c", "user.name=o", "commit", "-qm", "upstream");
    sh(other, "git", "push", "-q", "origin", "main");
    const upstream = sh(other, "git", "rev-parse", "HEAD").trim();
    r.addTask("fresh");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- made f.txt\n", commit: "f.txt", sleepMs: 200 }] } });
    await withFakeGh(r, async () => {
      const run = await r.engine.dispatch("demo", { task: "fresh" });
      while (!(await r.engine.get(run.id))?.worktree) await Bun.sleep(20);
      const wt = (await r.engine.get(run.id))!.worktree!;
      expect(existsSync(join(wt, "upstream.txt"))).toBe(true);
      await r.waitFor(run.id, (s) => s === "done");
      expect(sh(r.repo, "git", "rev-parse", "main").trim()).not.toBe(upstream);   // local main untouched
      expect(readFileSync(join(r.home, "runs", "demo", run.id, "run.md"), "utf8")).toContain("base_ref: origin/main");
    });
  }, 30_000);

  it("reuses a draft PR a step already opened: marks it ready instead of creating one", async () => {
    rig = makeRig({ settings: { merge: "pr-auto" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    const origin = join(r.root, "origin.git");
    sh(r.root, "git", "init", "-q", "--bare", origin);
    sh(r.repo, "git", "remote", "add", "origin", origin);
    sh(r.repo, "git", "push", "-q", "origin", "main");
    r.addTask("draft");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- made d.txt\n", commit: "d.txt" }] } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "draft" });
      await r.waitFor(run.id, (s) => s === "done");
      const d = (await r.engine.get(run.id))!;
      expect(d.run.pr).toEqual({ number: 12, url: "https://github.com/acme/demo/pull/12" });
      const gh = readFileSync(log, "utf8");
      expect(gh).not.toContain("pr create");
      expect(gh).toContain("pr ready 12");
      expect(gh).toContain("pr merge 12 --auto --squash");
      // The reused PR's description is rewritten with this run's brief.
      expect(gh).toContain("pr edit 12 --body-file -");
      const edit = ghBody(r, "edit");
      expect(edit).toContain("===== edit 12");
      expect(edit).toContain("## Needs your attention");
      expect(edit).toContain("- made d.txt");
    }, '{"number":12,"url":"https://github.com/acme/demo/pull/12","state":"OPEN","isDraft":true}');
  }, 30_000);

  it("a failed description edit of a reused PR does not stop the merge", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    addOrigin(r);
    r.addTask("editfail");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- made e.txt\n", commit: "e.txt" }] } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "editfail" });
      await r.waitFor(run.id, (s) => s === "done");
      const d = (await r.engine.get(run.id))!;
      expect(d.run.pr).toEqual({ number: 12, url: "https://github.com/acme/demo/pull/12" });
      expect(readFileSync(log, "utf8")).toContain("pr edit 12");
      expect(d.run.note).toContain("PR #12 open");
      expect(d.run.note).toContain("description not updated");
      expect(r.moves.at(-1)!.status).toBe("review");
    }, '{"number":12,"url":"https://github.com/acme/demo/pull/12","state":"OPEN","isDraft":false}', { editFails: true });
  }, 30_000);

  it("refreshes an open PR's description after each step verdict; a run without a PR makes no edits", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }) } });
    const r = rig;
    addOrigin(r);
    r.addTask("refresh");
    r.plan({ steps: { "01-build.md": [
      { write: "## Summary\n\n- first build\n", commit: "one.txt" },
      { write: "## Summary\n\n- second build\n\n## Notes for the review\n\nCheck the retry path.\n", commit: "two.txt" },
    ] } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "refresh" });
      await r.waitFor(run.id, (s) => s === "done");
      // First pass: no PR yet while the steps ran, so no edits; the PR is created at merge.
      expect(readFileSync(log, "utf8")).not.toContain("pr edit");
      expect((await r.engine.get(run.id))!.run.pr?.number).toBe(7);

      await r.engine.message(run.id, "Also handle retries.");
      await r.waitFor(run.id, (s) => s === "done");
      const gh = readFileSync(log, "utf8");
      expect(gh.split("\n").filter((l) => l.startsWith("pr create")).length).toBe(1);
      const edits = ghBody(r, "edit").split("===== edit ").filter(Boolean);
      expect(edits.length).toBe(2);
      // After the build verdict: an "updating" body, with the new build's notes.
      expect(edits[0].startsWith("7\n")).toBe(true);
      expect(edits[0]).toContain("Status: updating");
      expect(edits[0]).toContain("Check the retry path.");
      expect(edits[0]).toContain("- second build");
      // At merge: the reused PR gets the ready body.
      expect(edits[1]).toContain("ready for your review");
      expect(edits[1]).toContain("two.txt");
      const d = (await r.engine.get(run.id))!;
      expect(d.run.state).toBe("done");
      expect(d.run.pr?.number).toBe(7);
    });
  }, 30_000);

  it("redacts the run's secrets from the PR body", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    addOrigin(r);
    r.secretValues.set("LEAKY", "sk-leaky-value");
    r.addTask("leak");
    // The secret reaches the body through git: the file name is in the diff stat and the commit subject.
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- made a file\n", commit: "sk-leaky-value.txt" }] } });
    await withFakeGh(r, async () => {
      const run = await r.engine.dispatch("demo", { task: "leak" });
      await r.waitFor(run.id, (s) => s === "done");
      const body = ghBody(r, "create");
      expect(body).toContain("## What changed");
      expect(body).toContain("**Commits**");
      expect(body).not.toContain("sk-leaky-value");
      expect(body).toContain("[redacted]");
    });
  }, 30_000);

  it("a git failure while counting commits needs you and keeps the worktree (never 'no commits')", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    r.addTask("gitfail");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- nothing to commit\n", sleepMs: 300 }] } });
    const run = await r.engine.dispatch("demo", { task: "gitfail" });
    while (r.calls().length === 0) await Bun.sleep(20);
    sh(r.repo, "git", "branch", "-m", "main", "renamed");   // `git rev-list main..HEAD` now fails at merge
    await r.waitFor(run.id, (s) => s === "needs-you");
    const d = (await r.engine.get(run.id))!;
    expect(d.run.note).toContain("could not count the commits");
    expect(d.run.note).toContain("worktree is kept");
    expect(d.worktree).not.toBeNull();
    expect(existsSync(d.worktree!)).toBe(true);
    expect(r.moves.map((m) => m.status)).not.toContain("done");
  }, 30_000);

  it("local: a merge conflict with the base needs you", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    r.addTask("conflict");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- edit\n", commit: "README.md", sleepMs: 300 }] } });
    const run = await r.engine.dispatch("demo", { task: "conflict" });
    // Change README.md on main while the run builds (after its worktree exists).
    while (r.calls().length === 0) await Bun.sleep(20);
    writeFileSync(join(r.repo, "README.md"), "changed on main\n");
    sh(r.repo, "git", "commit", "-q", "-am", "main edit");
    await r.waitFor(run.id, (s) => s === "needs-you");
    const d = (await r.engine.get(run.id))!;
    expect(d.run.note).toContain("merge conflict with main");
    expect(d.run.note).toContain("README.md");
  }, 30_000);
});
