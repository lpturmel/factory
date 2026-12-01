import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUpdater, defaultRun, type Run, type TickResult } from "../../server/update/index.ts";

// A bare "origin" and a clone of it standing in for the factory checkout. git runs for real;
// the bun commands (install, build) are faked so a test decides whether they pass.
let root: string, origin: string, repo: string, other: string;
let calls: string[][];
let buildOk: boolean, installOk: boolean, running: number, restarts: number;

const sh = (cwd: string, ...argv: string[]) => {
  const p = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
};
const commit = (dir: string, file: string, text: string) => {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
  sh(dir, "git", "add", "-A");
  sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", `change ${file}`);
};
/** A merge lands upstream: committed in another clone and pushed. */
const merge = (file = "ui/server/x.ts", text = String(Math.random())) => {
  commit(other, file, text);
  sh(other, "git", "push", "-q", "origin", "main");
  return sh(other, "git", "rev-parse", "HEAD");
};
const head = () => sh(repo, "git", "rev-parse", "HEAD");
const reason = (r: TickResult) => ("reason" in r ? r.reason : "");

const run: Run = async (argv, cwd) => {
  if (argv[0] !== "bun") return defaultRun(argv, cwd);
  calls.push(argv.slice(1));
  if (argv[1] === "install") return installOk ? { code: 0, out: "" } : { code: 1, out: "lockfile mismatch" };
  if (!buildOk) { mkdirSync(join(cwd, "dist.next"), { recursive: true }); return { code: 1, out: "error TS2304" }; }
  mkdirSync(join(cwd, "dist.next"), { recursive: true });
  writeFileSync(join(cwd, "dist.next", "index.html"), `built ${sh(cwd, "git", "rev-parse", "HEAD")}`);
  return { code: 0, out: "" };
};

const updater = () => createUpdater({ repo, run, bun: "bun", running: async () => running, restart: () => { restarts++; }, log: () => {} });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "factory-update-"));
  origin = join(root, "origin.git");
  repo = join(root, "factory");
  other = join(root, "other");
  sh(root, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "git", "clone", "-q", origin, other);
  sh(other, "git", "checkout", "-q", "-b", "main");
  commit(other, "ui/package.json", "{}");
  sh(other, "git", "push", "-q", "-u", "origin", "main");
  sh(root, "git", "clone", "-q", origin, repo);
  mkdirSync(join(repo, "ui", "dist"), { recursive: true });
  writeFileSync(join(repo, "ui", "dist", "index.html"), "old build");
  calls = []; buildOk = true; installOk = true; running = 0; restarts = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("self-update after a merge", () => {
  test("does nothing while up to date", async () => {
    expect(await updater().tick()).toEqual({ action: "none", reason: "up to date" });
    expect(calls).toEqual([]);
    expect(restarts).toBe(0);
  });

  test("fast-forwards, builds into dist.next, swaps it in and restarts", async () => {
    const before = head();
    const to = merge();
    expect(await updater().tick()).toEqual({ action: "restarting", from: before, to });
    expect(head()).toBe(to);
    expect(calls).toEqual([["--bun", "vite", "build", "--outDir", "dist.next", "--emptyOutDir", "--logLevel", "warn"]]);
    expect(readFileSync(join(repo, "ui", "dist", "index.html"), "utf8")).toBe(`built ${to}`);
    expect(existsSync(join(repo, "ui", "dist.next"))).toBe(false);
    expect(existsSync(join(repo, "ui", "dist.old"))).toBe(false);
    expect(restarts).toBe(1);
  });

  test("reinstalls packages when the lockfile changed", async () => {
    merge("ui/bun.lock", "lock v2");
    expect((await updater().tick()).action).toBe("restarting");
    expect(calls.map((c) => c[0])).toEqual(["install", "--bun"]);
    expect(calls[0]).toEqual(["install", "--frozen-lockfile"]);
  });

  test("waits for running runs before updating, then updates", async () => {
    const before = head();
    merge();
    running = 2;
    const u = updater();
    expect((await u.tick()).action).toBe("waiting");
    expect(head()).toBe(before);
    expect(calls).toEqual([]);
    running = 0;
    expect((await u.tick()).action).toBe("restarting");
  });

  test("a run that starts during the build delays the restart, not the update", async () => {
    const to = merge();
    let checks = 0;
    const u = createUpdater({ repo, run, bun: "bun", running: async () => (checks++ === 0 ? 0 : running), restart: () => { restarts++; }, log: () => {} });
    running = 1;
    expect((await u.tick()).action).toBe("waiting");
    expect(head()).toBe(to);
    expect(restarts).toBe(0);
    running = 0;
    expect(await u.tick()).toMatchObject({ action: "restarting", to });
    expect(restarts).toBe(1);
  });

  test("a failed build rolls back, keeps the old UI, and doesn't retry that commit", async () => {
    const before = head();
    merge();
    buildOk = false;
    const u = updater();
    const r = await u.tick();
    expect(r.action).toBe("failed");
    expect(head()).toBe(before);
    expect(readFileSync(join(repo, "ui", "dist", "index.html"), "utf8")).toBe("old build");
    expect(existsSync(join(repo, "ui", "dist.next"))).toBe(false);
    expect(restarts).toBe(0);

    buildOk = true;
    expect(reason(await u.tick())).toContain("failed to build");
    const fixed = merge();
    expect(await u.tick()).toMatchObject({ action: "restarting", to: fixed });
  });

  test("a failed install rolls back and reinstalls the old packages", async () => {
    const before = head();
    merge("ui/bun.lock", "lock v2");
    installOk = false;
    expect((await updater().tick()).action).toBe("failed");
    expect(head()).toBe(before);
    expect(calls.map((c) => c[0])).toEqual(["install", "install"]);
    expect(restarts).toBe(0);
  });

  test("leaves a checkout with uncommitted changes alone", async () => {
    const before = head();
    merge();
    writeFileSync(join(repo, "ui", "package.json"), "{ \"edited\": true }");
    expect(await updater().tick()).toEqual({ action: "none", reason: "uncommitted changes in the checkout" });
    expect(head()).toBe(before);
  });

  test("leaves a checkout with local commits alone", async () => {
    commit(repo, "local.txt", "mine");
    const before = head();
    merge();
    expect(reason(await updater().tick())).toContain("commits its upstream lacks");
    expect(head()).toBe(before);
  });

  test("leaves a detached HEAD or a branch without an upstream alone", async () => {
    merge();
    sh(repo, "git", "checkout", "-q", "-b", "wip");
    expect(reason(await updater().tick())).toBe("wip has no upstream");
    sh(repo, "git", "checkout", "-q", "--detach");
    expect(reason(await updater().tick())).toBe("detached HEAD");
    expect(restarts).toBe(0);
  });
});
