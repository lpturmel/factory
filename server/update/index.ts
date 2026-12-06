// Self-updater for Factory v4:
// - Runs strictly on the `main` branch.
// - Watches for BOTH remote merges (`origin/main` fast-forward) and local merges into `main`
//   (when HEAD on `main` advances past the SHA the server booted on).
// - Never touches a checkout that is on another branch or has uncommitted edits to tracked files.
// - Waits while any run is in `running` state so active runs are never interrupted mid-turn.
// - Reinstalls dependencies if `package.json` or `bun.lock` changed, builds UI into `dist/web.next`,
//   swaps it atomically into `dist/web` only on success (rolling back on failure), and exits with
//   RESTART_EXIT_CODE (75) so launchd (or scripts/supervise.ts) starts the new code immediately.

import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Non-zero exit code triggering launchd KeepAlive (SuccessfulExit=false) or scripts/supervise.ts. */
export const RESTART_EXIT_CODE = 75;
const DEFAULT_INTERVAL_MS = 30_000;

export type CmdRunner = (argv: string[], cwd: string) => Promise<{ code: number; out: string }>;

export interface UpdaterOptions {
  /** Root of the factory git checkout. */
  repo: string;
  /** Number of currently running runs that a restart would interrupt. */
  runningCount: () => Promise<number> | number;
  /** Called once the new build is swapped in and zero runs are active. */
  restart?: () => Promise<void> | void;
  /** Command runner (injectable for tests). */
  run?: CmdRunner;
  /** Bun executable path. */
  bun?: string;
  /** Poll interval in ms (default 30s). */
  intervalMs?: number;
  /** Logger callback. */
  log?: (msg: string) => void;
}

export type UpdateTickResult =
  | { action: "none"; reason: string }
  | { action: "waiting"; reason: string }
  | { action: "failed"; reason: string }
  | { action: "restarting"; from: string; to: string };

export interface MainUpdater {
  tick(): Promise<UpdateTickResult>;
  start(): void;
  stop(): void;
  status(): { bootSha: string | null; lastReason: string };
}

export const defaultCmdRunner: CmdRunner = async (argv, cwd) => {
  const proc = Bun.spawn(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: (stdout + "\n" + stderr).trim() };
};

const short = (sha: string) => sha.slice(0, 7);
const tail = (s: string) => s.split(/\r?\n/).slice(-5).join("\n");

/**
 * Ensures the factory repo is on `main` before booting (when FACTORY_REQUIRE_MAIN=1).
 * If currently on another branch with a clean working tree, switches to `main` automatically.
 * If dirty on another branch, throws so uncommitted work is never clobbered.
 */
export async function ensureMainBranch(
  repo: string,
  run: CmdRunner = defaultCmdRunner,
  log: (msg: string) => void = (m) => console.log(`[factory] ${m}`),
): Promise<{ branch: string; sha: string }> {
  const git = (...args: string[]) => run(["git", "-C", repo, ...args], repo);
  const branchRes = await git("symbolic-ref", "--short", "-q", "HEAD");
  let branch = branchRes.code === 0 ? branchRes.out.trim() : "";

  if (branch !== "main") {
    const dirty = await git("status", "--porcelain", "--untracked-files=no");
    if (dirty.code !== 0 || dirty.out.trim() !== "") {
      throw new Error(
        `Factory must run from the 'main' branch (currently on '${branch || "detached HEAD"}' with uncommitted changes). Commit/stash and switch to main.`,
      );
    }
    log(`switching checkout from '${branch || "detached HEAD"}' to 'main'…`);
    const co = await git("checkout", "-q", "main");
    if (co.code !== 0) {
      throw new Error(`Failed to checkout 'main': ${tail(co.out)}`);
    }
    branch = "main";
  }

  const shaRes = await git("rev-parse", "HEAD");
  return { branch, sha: shaRes.code === 0 ? shaRes.out.trim() : "" };
}

function swapWebDist(repo: string): void {
  const dist = join(repo, "dist", "web");
  const next = join(repo, "dist", "web.next");
  const old = join(repo, "dist", "web.old");
  rmSync(old, { recursive: true, force: true });
  if (existsSync(dist)) renameSync(dist, old);
  renameSync(next, dist);
  rmSync(old, { recursive: true, force: true });
}

export function createMainUpdater(opts: UpdaterOptions): MainUpdater {
  const run = opts.run ?? defaultCmdRunner;
  const bun = opts.bun ?? process.execPath;
  const log = opts.log ?? ((m: string) => console.log(`[factory:update] ${m}`));
  const restart = opts.restart ?? (() => process.exit(RESTART_EXIT_CODE));
  const git = (...args: string[]) => run(["git", "-C", opts.repo, ...args], opts.repo);
  const gitOut = async (...args: string[]) => {
    const r = await git(...args);
    return r.code === 0 ? r.out.trim() : null;
  };

  let bootSha: string | null = null;
  const failedShas = new Set<string>();
  let pendingRestart: { from: string; to: string } | null = null;
  let busy = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastReason = "initializing";

  async function restartWhenIdle(from: string, to: string): Promise<UpdateTickResult> {
    const active = await opts.runningCount();
    if (active > 0) {
      pendingRestart = { from, to };
      return {
        action: "waiting",
        reason: `built ${short(to)}; waiting for ${active} running run${active === 1 ? "" : "s"} to finish before restarting`,
      };
    }
    pendingRestart = null;
    log(`restarting on main@${short(to)} (was ${short(from)})`);
    await restart();
    return { action: "restarting", from, to };
  }

  async function rollback(
    from: string,
    to: string,
    didFastForward: boolean,
    reinstalled: boolean,
    why: string,
  ): Promise<UpdateTickResult> {
    failedShas.add(to);
    rmSync(join(opts.repo, "dist", "web.next"), { recursive: true, force: true });
    if (didFastForward) {
      const back = await git("reset", "-q", "--keep", from);
      if (reinstalled) await run([bun, "install", "--frozen-lockfile"], opts.repo);
      return {
        action: "failed",
        reason: `${why}; ${back.code === 0 ? `rolled back to ${short(from)}` : `rollback failed: ${tail(back.out)}`}`,
      };
    }
    return { action: "failed", reason: `${why}; keeping current build on ${short(from)}` };
  }

  async function check(): Promise<UpdateTickResult> {
    if (pendingRestart) {
      return restartWhenIdle(pendingRestart.from, pendingRestart.to);
    }

    const branch = await gitOut("symbolic-ref", "--short", "-q", "HEAD");
    if (branch !== "main") {
      return { action: "none", reason: `on '${branch || "detached HEAD"}' (only auto-updates on main)` };
    }

    const currentHead = await gitOut("rev-parse", "HEAD");
    if (!currentHead) return { action: "none", reason: "unable to read HEAD" };
    if (bootSha === null) bootSha = currentHead;

    // 1. Check remote origin/main if configured
    let targetSha = currentHead;
    let needsFastForward = false;

    const remote = await gitOut("config", "branch.main.remote");
    if (remote) {
      const fetched = await git("fetch", "-q", remote, "main");
      if (fetched.code === 0) {
        const upstreamSha = await gitOut("rev-parse", `${remote}/main`);
        if (upstreamSha && upstreamSha !== currentHead) {
          const isAnc = (await git("merge-base", "--is-ancestor", currentHead, upstreamSha)).code === 0;
          if (isAnc) {
            targetSha = upstreamSha;
            needsFastForward = true;
          }
        }
      }
    }

    // 2. If neither remote nor local `main` moved past bootSha, we're up to date
    if (targetSha === bootSha) {
      failedShas.clear();
      return { action: "none", reason: "main up to date" };
    }

    if (failedShas.has(targetSha)) {
      return { action: "none", reason: `main@${short(targetSha)} failed to build; waiting for a newer merge` };
    }

    // Never touch a dirty working tree (tracked files)
    const dirty = await gitOut("status", "--porcelain", "--untracked-files=no");
    if (dirty === null || dirty !== "") {
      return { action: "none", reason: "uncommitted changes on main; skipping auto-rebuild" };
    }

    // Don't start pulling/rebuilding while runs are actively executing
    const active = await opts.runningCount();
    if (active > 0) {
      return {
        action: "waiting",
        reason: `merge main@${short(targetSha)} detected; waiting for ${active} running run${active === 1 ? "" : "s"}`,
      };
    }

    const fromSha = bootSha;
    const changedFiles = ((await gitOut("diff", "--name-only", fromSha, targetSha)) ?? "").split(/\r?\n/);
    const needsInstall = changedFiles.includes("bun.lock") || changedFiles.includes("package.json");

    log(`merge detected on main (${short(fromSha)} → ${short(targetSha)}); rebuilding…`);

    if (needsFastForward) {
      const ff = await git("merge", "--ff-only", "-q", targetSha);
      if (ff.code !== 0) {
        failedShas.add(targetSha);
        return { action: "failed", reason: `fast-forward failed: ${tail(ff.out)}` };
      }
    }

    if (needsInstall) {
      const inst = await run([bun, "install", "--frozen-lockfile"], opts.repo);
      if (inst.code !== 0) {
        return rollback(fromSha, targetSha, needsFastForward, true, `bun install failed: ${tail(inst.out)}`);
      }
    }

    const build = await run(
      [bun, "--bun", "vite", "build", "--outDir", "dist/web.next", "--emptyOutDir", "--logLevel", "warn"],
      opts.repo,
    );
    if (build.code !== 0) {
      return rollback(fromSha, targetSha, needsFastForward, needsInstall, `vite build failed: ${tail(build.out)}`);
    }

    swapWebDist(opts.repo);
    return restartWhenIdle(fromSha, targetSha);
  }

  async function tick(): Promise<UpdateTickResult> {
    if (busy) return { action: "none", reason: "already checking" };
    busy = true;
    try {
      const res = await check();
      lastReason = res.action === "restarting" ? `restarting to ${short(res.to)}` : res.reason;
      return res;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      lastReason = reason;
      return { action: "failed", reason };
    } finally {
      busy = false;
    }
  }

  let lastLogged = "";
  return {
    tick,
    status: () => ({ bootSha, lastReason }),
    start() {
      if (timer) return;
      log(`watching main branch in ${opts.repo} for merges`);
      // Capture bootSha right away
      void gitOut("rev-parse", "HEAD").then((sha) => {
        if (sha && bootSha === null) bootSha = sha;
      });
      timer = setInterval(() => {
        void tick().then((r) => {
          const msg = r.action === "restarting" ? "" : r.reason;
          if (msg && msg !== lastLogged && msg !== "already checking") {
            log(msg);
            lastLogged = msg;
          }
        });
      }, opts.intervalMs ?? DEFAULT_INTERVAL_MS);
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
