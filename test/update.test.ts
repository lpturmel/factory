import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMainUpdater, defaultCmdRunner, ensureMainBranch } from "../server/update/index.ts";

async function git(repo: string, ...args: string[]): Promise<string> {
  const res = await defaultCmdRunner(["git", "-C", repo, ...args], repo);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.out}`);
  return res.out.trim();
}

describe("main-branch guard and self-updater", () => {
  let tmp = "";
  let bareOrigin = "";
  let repo = "";

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "factory-upd-"));
    bareOrigin = join(tmp, "origin.git");
    repo = join(tmp, "checkout");
    await defaultCmdRunner(["git", "init", "--bare", "-b", "main", bareOrigin], tmp);
    await defaultCmdRunner(["git", "clone", bareOrigin, repo], tmp);
    await git(repo, "config", "user.email", "test@factory.local");
    await git(repo, "config", "user.name", "Factory Test");
    writeFileSync(join(repo, "version.txt"), "v1\n");
    mkdirSync(join(repo, "dist", "web"), { recursive: true });
    writeFileSync(join(repo, "dist", "web", "index.html"), "<h1>v1</h1>");
    await git(repo, "add", "version.txt");
    await git(repo, "commit", "-m", "v1");
    await git(repo, "push", "-u", "origin", "main");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test("ensureMainBranch switches clean non-main checkout back to main and rejects dirty non-main", async () => {
    await git(repo, "checkout", "-b", "feature/test");
    const res = await ensureMainBranch(repo, defaultCmdRunner, () => {});
    expect(res.branch).toBe("main");
    expect(await git(repo, "symbolic-ref", "--short", "HEAD")).toBe("main");

    // Now switch to feature branch with uncommitted tracked change -> must throw without clobbering
    await git(repo, "checkout", "feature/test");
    writeFileSync(join(repo, "version.txt"), "dirty\n");
    await expect(ensureMainBranch(repo, defaultCmdRunner, () => {})).rejects.toThrow("main");
  });

  test("detects remote merge into origin/main, fast-forwards, swaps dist/web, and triggers restart", async () => {
    // Push a new merge commit to origin/main from another clone
    const other = join(tmp, "other");
    await defaultCmdRunner(["git", "clone", bareOrigin, other], tmp);
    await git(other, "config", "user.email", "test@factory.local");
    await git(other, "config", "user.name", "Factory Test");
    writeFileSync(join(other, "version.txt"), "v2\n");
    await git(other, "add", "version.txt");
    await git(other, "commit", "-m", "merge PR #2");
    await git(other, "push", "origin", "main");

    let restarted = false;
    const updater = createMainUpdater({
      repo,
      runningCount: () => 0,
      restart: () => {
        restarted = true;
      },
      log: () => {},
      run: async (argv, cwd) => {
        // Fake vite build writing dist/web.next/index.html
        if (argv.includes("vite")) {
          mkdirSync(join(repo, "dist", "web.next"), { recursive: true });
          writeFileSync(join(repo, "dist", "web.next", "index.html"), "<h1>v2</h1>");
          return { code: 0, out: "built" };
        }
        return defaultCmdRunner(argv, cwd);
      },
    });

    const tick = await updater.tick();
    expect(tick.action).toBe("restarting");
    expect(restarted).toBe(true);
    expect(readFileSync(join(repo, "version.txt"), "utf8").trim()).toBe("v2");
    expect(readFileSync(join(repo, "dist", "web", "index.html"), "utf8")).toBe("<h1>v2</h1>");
  });

  test("detects local merge into main, waits while runs are active, then rebuilds and restarts", async () => {
    let activeRuns = 1;
    let restarted = false;
    const updater = createMainUpdater({
      repo,
      runningCount: () => activeRuns,
      restart: () => {
        restarted = true;
      },
      log: () => {},
      run: async (argv, cwd) => {
        if (argv.includes("vite")) {
          mkdirSync(join(repo, "dist", "web.next"), { recursive: true });
          writeFileSync(join(repo, "dist", "web.next", "index.html"), "<h1>v2-local</h1>");
          return { code: 0, out: "built" };
        }
        return defaultCmdRunner(argv, cwd);
      },
    });

    // Initial tick captures bootSha (up to date)
    expect((await updater.tick()).action).toBe("none");

    // Local merge lands on main while a run is active
    writeFileSync(join(repo, "version.txt"), "v2-local\n");
    await git(repo, "add", "version.txt");
    await git(repo, "commit", "-m", "local merge");

    const waiting = await updater.tick();
    expect(waiting.action).toBe("waiting");
    expect(restarted).toBe(false);

    // Once active run finishes, next tick rebuilds and restarts
    activeRuns = 0;
    const done = await updater.tick();
    expect(done.action).toBe("restarting");
    expect(restarted).toBe(true);
    expect(readFileSync(join(repo, "dist", "web", "index.html"), "utf8")).toBe("<h1>v2-local</h1>");
  });

  test("rolls back checkout cleanly if build fails after fast-forward", async () => {
    const v1Sha = await git(repo, "rev-parse", "HEAD");
    const other = join(tmp, "other-fail");
    await defaultCmdRunner(["git", "clone", bareOrigin, other], tmp);
    await git(other, "config", "user.email", "test@factory.local");
    await git(other, "config", "user.name", "Factory Test");
    writeFileSync(join(other, "version.txt"), "broken\n");
    await git(other, "add", "version.txt");
    await git(other, "commit", "-m", "broken commit");
    await git(other, "push", "origin", "main");

    let restarted = false;
    const updater = createMainUpdater({
      repo,
      runningCount: () => 0,
      restart: () => {
        restarted = true;
      },
      log: () => {},
      run: async (argv, cwd) => {
        if (argv.includes("vite")) return { code: 1, out: "SyntaxError: broken build" };
        return defaultCmdRunner(argv, cwd);
      },
    });

    const res = await updater.tick();
    expect(res.action).toBe("failed");
    expect(restarted).toBe(false);
    expect(await git(repo, "rev-parse", "HEAD")).toBe(v1Sha);
    expect(existsSync(join(repo, "dist", "web.next"))).toBe(false);
    expect(readFileSync(join(repo, "dist", "web", "index.html"), "utf8")).toBe("<h1>v1</h1>");

    // Second tick on same broken upstream SHA skips without retrying
    const second = await updater.tick();
    expect(second.action).toBe("none");
    if (second.action === "none") expect(second.reason).toContain("failed to build");
  });
});
