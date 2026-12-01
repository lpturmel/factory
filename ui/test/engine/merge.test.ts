import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRig, type Rig, sh, STEP } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  if (rig) { await rig.engine.idle(); rig.cleanup(); rig = null; }
});

/** Puts a fake `gh` first on PATH: it logs its args and answers `pr create` with a PR URL. */
async function withFakeGh(r: Rig, fn: (log: string) => Promise<void>) {
  const bin = join(r.root, "bin");
  const log = join(r.root, "gh.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> '${log}'\nif [ "$1 $2" = "pr create" ]; then cat > /dev/null; echo https://github.com/acme/demo/pull/7; fi\nexit 0\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  try { await fn(log); } finally { process.env.PATH = old; }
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
      });
    }, 30_000);
  }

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
