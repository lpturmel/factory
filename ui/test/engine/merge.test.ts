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
 * `pr edit` exit 1. Without a fixed `prView` answer, `pr view` answers with the PR `pr create` made (a draft
 * when created with `--draft`, until `pr ready`), and exits 1 before there is one, as gh does.
 */
async function withFakeGh(r: Rig, fn: (log: string) => Promise<void>, prView = "", o: { editFails?: boolean } = {}) {
  const bin = join(r.root, "bin");
  const log = join(r.root, "gh.log");
  const state = join(r.root, "gh-pr.json");
  mkdirSync(bin, { recursive: true });
  const view = prView
    ? `if [ "$1 $2" = "pr view" ]; then echo '${prView}'; fi\n`
    : `if [ "$1 $2" = "pr view" ]; then if [ -f '${state}' ]; then cat '${state}'; exit 0; fi; echo 'no pull requests found' >&2; exit 1; fi\n`;
  const pr7 = (draft: string) => `{"number":7,"url":"https://github.com/acme/demo/pull/7","state":"OPEN","isDraft":${draft}}`;
  const create = `if [ "$1 $2" = "pr create" ]; then cat > '${join(r.root, "gh-create.md")}'; d=false; case " $* " in *" --draft "*) d=true;; esac; echo '${pr7("'$d'")}' > '${state}'; echo https://github.com/acme/demo/pull/7; fi\n` +
    `if [ "$1 $2" = "pr ready" ] && [ -f '${state}' ]; then echo '${pr7("false")}' > '${state}'; fi\n`;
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
        // The draft PR is opened right after the build step pushed; at merge it is reused and marked ready.
        expect(gh).toContain(`pr create --draft --base main --head factory/${run.id}`);
        expect(gh.split("\n").filter((l) => l.startsWith("pr create")).length).toBe(1);
        expect(gh).toContain("pr ready 7");
        expect(gh.indexOf("pr create --draft")).toBeLessThan(gh.indexOf("pr ready 7"));
        if (mode === "pr-auto") expect(gh).toContain("pr merge 7 --auto --squash");
        else expect(gh).not.toContain("pr merge");
        expect(d.run.note).toContain("PR #7");
        expect(ghBody(r, "create")).toContain("Status: draft, still building");
        expect(ghBody(r, "create")).toContain("- made pr.txt");
        // At merge the description is rewritten as a brief: what needs you first, then what changed, then the step summaries.
        const body = ghBody(r, "edit");
        expect(body).toContain("ready for your review");
        expect(body.indexOf("## Needs your attention")).toBeGreaterThanOrEqual(0);
        expect(body.indexOf("## Needs your attention")).toBeLessThan(body.indexOf("## What changed"));
        expect(body.indexOf("## What changed")).toBeLessThan(body.indexOf("## Steps"));
        expect(body).toContain("pr.txt");
        expect(body).toContain("- made pr.txt");
        expect(body).toContain(`Factory run \`${run.id}\``);
        expect(gh.split("\n").filter((l) => l.startsWith("pr edit")).length).toBe(1);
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

  it("refreshes an open PR's description after each step verdict", async () => {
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
      // First pass: the draft PR is opened after the build (with its description), so the only edit is the
      // ready brief at merge.
      expect(readFileSync(log, "utf8")).toContain("pr create --draft");
      expect(readFileSync(log, "utf8")).toContain("pr ready 7");
      expect(ghBody(r, "edit").split("===== edit ").filter(Boolean).length).toBe(1);
      expect((await r.engine.get(run.id))!.run.pr?.number).toBe(7);

      await r.engine.message(run.id, "Also handle retries.");
      await r.waitFor(run.id, (s) => s === "done");
      const gh = readFileSync(log, "utf8");
      expect(gh.split("\n").filter((l) => l.startsWith("pr create")).length).toBe(1);
      const edits = ghBody(r, "edit").split("===== edit ").filter(Boolean).slice(1);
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
    // The conflict session starts the merge, then gives up without resolving it, both times.
    r.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- edit\n", commit: "README.md", sleepMs: 300 }],
      conflicts: [{ sh: "git merge --no-edit main", verdict: "BLOCKED" }],
    } });
    const run = await r.engine.dispatch("demo", { task: "conflict" });
    // Change README.md on main while the run builds (after its worktree exists).
    while (r.calls().length === 0) await Bun.sleep(20);
    writeFileSync(join(r.repo, "README.md"), "changed on main\n");
    sh(r.repo, "git", "commit", "-q", "-am", "main edit");
    await r.waitFor(run.id, (s) => s === "needs-you");
    const d = (await r.engine.get(run.id))!;
    expect(d.run.note).toContain("merge conflict with main");
    expect(d.run.note).toContain("README.md");
    // Two fresh conflict sessions ran, then the run stopped; the worktree is not left mid-merge.
    const sessions = r.calls().filter((c) => c.step === "conflicts");
    expect(sessions.length).toBe(2);
    expect(sessions.every((c) => c.resume === null)).toBe(true);
    expect(new Set(sessions.map((c) => c.session)).size).toBe(2);
    expect(existsSync(join(d.worktree!, ".git"))).toBe(true);
    expect(Bun.spawnSync(["git", "-C", d.worktree!, "rev-parse", "-q", "--verify", "MERGE_HEAD"]).exitCode).not.toBe(0);
    expect(sh(d.worktree!, "git", "status", "--porcelain").trim()).toBe("");
    expect(sh(d.worktree!, "git", "log", "--format=%s", "main..HEAD")).toContain("fake: README.md");
    expect(d.steps.find((x) => x.file === "conflicts")).toMatchObject({ verdict: "BLOCKED", iterations: 2, state: "failed" });
  }, 30_000);

  it("local: a merge conflict is resolved in a new session, then the base is fast-forwarded", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    r.addTask("resolve");
    r.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- edit\n", commit: "README.md", sleepMs: 300 }],
      conflicts: [{ sh: "git merge --no-edit main; printf 'both sides\\n' > README.md; git add -A; git commit -q --no-edit", verdict: "RESOLVED" }],
    } });
    const run = await r.engine.dispatch("demo", { task: "resolve" });
    while (r.calls().length === 0) await Bun.sleep(20);
    writeFileSync(join(r.repo, "README.md"), "changed on main\n");
    sh(r.repo, "git", "commit", "-q", "-am", "main edit");
    await r.waitFor(run.id, (s) => s === "done");
    const d = (await r.engine.get(run.id))!;
    const calls = r.calls();
    const conflict = calls.filter((c) => c.step === "conflicts");
    expect(conflict.length).toBe(1);
    expect(conflict[0].resume).toBeNull();
    expect(conflict[0].session).not.toBe(calls.find((c) => c.step === "01-build.md")!.session);
    expect(conflict[0].prompt).toContain("Merge: main into factory/");
    expect(conflict[0].prompt).toContain("Conflicting files: README.md");
    expect(conflict[0].prompt).toContain("/.factory/run/conflicts-1.md");
    expect(readFileSync(join(r.home, "runs", "demo", run.id, "run.md"), "utf8")).toContain(`conflicts: ${conflict[0].session}`);
    // main now has the run's commit, main's own edit and the merge that resolved them.
    expect(sh(r.repo, "git", "log", "--format=%s", "main")).toContain("fake: README.md");
    expect(sh(r.repo, "git", "log", "--format=%s", "main")).toContain("main edit");
    expect(sh(r.repo, "git", "log", "--merges", "--oneline", "main").trim()).not.toBe("");
    expect(sh(r.repo, "git", "show", "main:README.md").trim()).toBe("both sides");
    expect(d.steps.find((x) => x.file === "conflicts")).toMatchObject({ verdict: "RESOLVED", output: "conflicts-1.md", state: "done", iterations: 1 });
    const ev = JSON.stringify(await r.engine.events(run.id));
    expect(ev).toContain("merge conflict with main: README.md; resolving in a new session");
  }, 30_000);

  it("pr: pushes after each step and opens the draft PR before the next step starts", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build.md" }),
      "02-check.md": STEP({ kind: "agent", writes: "check.md" }),
    } });
    const r = rig;
    const origin = addOrigin(r);
    r.addTask("early");
    const snap = join(r.root, "snap");
    r.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- made e.txt\n", commit: "e.txt" }],
      "02-check.md": [{ write: "## Summary\n\n- checked\n", sh: `git ls-remote '${origin}' > '${snap}-remote.txt'; cp '${join(r.root, "gh.log")}' '${snap}-gh.txt'` }],
    } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "early" });
      await r.waitFor(run.id, (s) => s === "done");
      // What the second step saw: the branch on origin and the draft PR already open.
      expect(readFileSync(`${snap}-remote.txt`, "utf8")).toContain(`refs/heads/factory/${run.id}`);
      const before = readFileSync(`${snap}-gh.txt`, "utf8");
      expect(before).toContain(`pr create --draft --base main --head factory/${run.id}`);
      expect(before).not.toContain("pr ready");
      const d = (await r.engine.get(run.id))!;
      expect(d.run.pr).toEqual({ number: 7, url: "https://github.com/acme/demo/pull/7" });
      const gh = readFileSync(log, "utf8");
      expect(gh.split("\n").filter((l) => l.startsWith("pr create")).length).toBe(1);
      expect(gh).toContain("pr ready 7");
      expect(ghBody(r, "create")).toContain("Status: draft, still building");
      expect(r.moves.at(-1)!.status).toBe("review");
    });
  }, 30_000);

  it("pr: a run without commits pushes nothing and opens no PR", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    const origin = addOrigin(r);
    r.addTask("empty");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- nothing to do\n" }] } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "empty" });
      await r.waitFor(run.id, (s) => s === "done");
      const d = (await r.engine.get(run.id))!;
      expect(d.run.note).toBe("finished with no commits to merge");
      expect(d.run.pr).toBeNull();
      expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("pr create");
      expect(sh(origin, "git", "branch", "--list", `factory/${run.id}`).trim()).toBe("");
    });
  }, 30_000);

  it("pr: a failed early push is a run event and the run carries on", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build.md" }),
      "02-check.md": STEP({ kind: "agent", writes: "check.md" }),
    } });
    const r = rig;
    const origin = addOrigin(r);
    sh(r.repo, "git", "remote", "set-url", "origin", join(r.root, "missing.git"));   // unreachable while the build runs
    r.addTask("pushfail");
    r.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- made p.txt\n", commit: "p.txt" }],
      "02-check.md": [{ write: "## Summary\n\n- checked\n", sh: `git remote set-url origin '${origin}'` }],
    } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "pushfail" });
      await r.waitFor(run.id, (s) => s === "done");
      const ev = await r.engine.events(run.id);
      expect(ev.some((e) => e.kind === "status" && e.text.startsWith("branch not pushed: push failed"))).toBe(true);
      const d = (await r.engine.get(run.id))!;
      expect(d.steps.filter((x) => x.state === "done").map((x) => x.file)).toEqual(["01-build.md", "02-check.md"]);
      // Once origin is reachable again, the next step's push goes through and the draft PR opens.
      expect(d.run.pr?.number).toBe(7);
      expect(readFileSync(log, "utf8")).toContain("pr create --draft");
      expect(sh(origin, "git", "branch", "--list", `factory/${run.id}`)).toContain(run.id);
    });
  }, 30_000);

  it("pr: a conflict with origin/<base> is resolved in a new session, pushed, and the PR marked ready", async () => {
    rig = makeRig({ settings: { merge: "pr" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    const origin = addOrigin(r);
    r.addTask("prconflict");
    r.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- edit\n", commit: "README.md", sleepMs: 300 }],
      conflicts: [{ sh: "git merge --no-edit origin/main; printf 'both sides\\n' > README.md; git add -A; git commit -q --no-edit", verdict: "RESOLVED" }],
    } });
    await withFakeGh(r, async (log) => {
      const run = await r.engine.dispatch("demo", { task: "prconflict" });
      while (r.calls().length === 0) await Bun.sleep(20);
      // Someone lands a conflicting README.md on GitHub's main while the run builds.
      const other = join(r.root, "other");
      sh(r.root, "git", "clone", "-q", origin, other);
      writeFileSync(join(other, "README.md"), "changed upstream\n");
      sh(other, "git", "commit", "-qam", "upstream edit");
      sh(other, "git", "push", "-q", "origin", "main");
      await r.waitFor(run.id, (s) => s === "done");
      const d = (await r.engine.get(run.id))!;
      const conflict = r.calls().filter((c) => c.step === "conflicts");
      expect(conflict.length).toBe(1);
      expect(conflict[0].prompt).toContain("Merge: origin/main into factory/");
      const branch = `factory/${run.id}`;
      expect(sh(origin, "git", "log", "--merges", "--oneline", branch).trim()).not.toBe("");
      expect(sh(origin, "git", "show", `${branch}:README.md`).trim()).toBe("both sides");
      const gh = readFileSync(log, "utf8");
      expect(gh).toContain("pr create --draft");
      expect(gh).toContain("pr ready 7");
      expect(d.run.pr?.number).toBe(7);
      expect(r.moves.at(-1)!.status).toBe("review");
    });
  }, 30_000);
});
