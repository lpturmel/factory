// Self-update: when the factory's own checkout falls behind its upstream (a PR merged on GitHub, by
// you or by a factory run), fast-forward it, reinstall packages if the lockfile changed, rebuild the
// UI, and exit so launchd starts the new code. Started only under the LaunchAgent
// (FACTORY_AUTO_UPDATE=1, set by `bun run login:install`), because a plain `bun server/main.ts`
// has nothing to start it again.
//
// It never touches a checkout you are working in: a detached HEAD, a branch without an upstream,
// uncommitted changes, or local commits the upstream lacks all skip the update. It waits while a
// run is "running" (a restart would interrupt it); queued, paused and needs-you runs survive one.
// The new UI is built into dist.next and swapped in only if the build passes; a failed build or
// install rolls the checkout back, and that upstream commit isn't tried again until it moves.
import { existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/** launchd restarts the agent on a non-zero exit (KeepAlive SuccessfulExit=false). */
export const RESTART_EXIT_CODE = 75;
const INTERVAL_MS = 60_000;

export type Run = (argv: string[], cwd: string) => Promise<{ code: number; out: string }>;

export interface UpdaterOptions {
  /** Root of the factory checkout (holds `ui/`). */
  repo: string;
  /** How many runs a restart would interrupt (state "running"). */
  running: () => Promise<number>;
  /** Called once the new code is on disk and built. Default: exit with RESTART_EXIT_CODE. */
  restart?: () => void;
  run?: Run;
  /** The bun binary used to install and build (default: this process's). */
  bun?: string;
  intervalMs?: number;
  log?: (msg: string) => void;
}

export type TickResult =
  | { action: "none"; reason: string }
  | { action: "waiting"; reason: string }
  | { action: "failed"; reason: string }
  | { action: "restarting"; from: string; to: string };

export interface Updater {
  tick(): Promise<TickResult>;
  start(): void;
  stop(): void;
}

export const defaultRun: Run = async (argv, cwd) => {
  const p = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: (out + err).trim() };
};

const short = (sha: string) => sha.slice(0, 7);
const tail = (s: string) => s.split("\n").slice(-5).join("\n");

export function createUpdater(o: UpdaterOptions): Updater {
  const run = o.run ?? defaultRun;
  const bun = o.bun ?? process.execPath;
  const log = o.log ?? ((m: string) => console.log(`factory update: ${m}`));
  const restart = o.restart ?? (() => process.exit(RESTART_EXIT_CODE));
  const ui = join(o.repo, "ui");
  const git = (...args: string[]) => run(["git", "-C", o.repo, ...args], o.repo);
  const out = async (...args: string[]) => { const r = await git(...args); return r.code === 0 ? r.out : null; };

  const failed = new Set<string>(); // upstream commits whose install or build failed
  let pending: { from: string; to: string } | null = null; // built, waiting for running runs to end
  let busy = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  async function restartWhenIdle(from: string, to: string): Promise<TickResult> {
    const n = await o.running();
    if (n > 0) {
      pending = { from, to };
      return { action: "waiting", reason: `updated to ${short(to)}; restarting once ${n} running run${n === 1 ? "" : "s"} finish` };
    }
    pending = null;
    log(`restarting on ${short(to)} (was ${short(from)})`);
    restart();
    return { action: "restarting", from, to };
  }

  async function rollback(from: string, to: string, reinstalled: boolean, why: string): Promise<TickResult> {
    failed.add(to);
    const back = await git("reset", "-q", "--keep", from);
    if (reinstalled) await run([bun, "install", "--frozen-lockfile"], ui);
    rmSync(join(ui, "dist.next"), { recursive: true, force: true });
    return { action: "failed", reason: `${why}; ${back.code === 0 ? `stayed on ${short(from)}` : `and rolling back to ${short(from)} failed: ${tail(back.out)}`}` };
  }

  async function check(): Promise<TickResult> {
    if (pending) return restartWhenIdle(pending.from, pending.to);

    const branch = await out("symbolic-ref", "--short", "-q", "HEAD");
    if (!branch) return { action: "none", reason: "detached HEAD" };
    const remote = await out("config", `branch.${branch}.remote`);
    if (!remote) return { action: "none", reason: `${branch} has no upstream` };
    const fetched = await git("fetch", "-q", remote);
    if (fetched.code !== 0) return { action: "none", reason: `fetch failed: ${tail(fetched.out)}` };
    const head = await out("rev-parse", "HEAD");
    const up = await out("rev-parse", "@{upstream}");
    if (!head || !up) return { action: "none", reason: `${branch} has no upstream` };
    if (head === up) { failed.clear(); return { action: "none", reason: "up to date" }; }
    if (failed.has(up)) return { action: "none", reason: `${short(up)} failed to build; waiting for a newer commit` };
    if ((await git("merge-base", "--is-ancestor", "HEAD", "@{upstream}")).code !== 0) {
      return { action: "none", reason: `${branch} has commits its upstream lacks` };
    }
    const dirty = await out("status", "--porcelain", "--untracked-files=no");
    if (dirty === null || dirty !== "") return { action: "none", reason: "uncommitted changes in the checkout" };
    const n = await o.running();
    if (n > 0) return { action: "waiting", reason: `${short(up)} is out; waiting for ${n} running run${n === 1 ? "" : "s"}` };

    const changed = ((await out("diff", "--name-only", head, up)) ?? "").split("\n");
    const reinstall = changed.includes("ui/bun.lock") || changed.includes("ui/package.json");
    log(`updating ${branch} ${short(head)} → ${short(up)}`);
    const ff = await git("merge", "--ff-only", "-q", up);
    if (ff.code !== 0) { failed.add(up); return { action: "failed", reason: `fast-forward failed: ${tail(ff.out)}` }; }
    if (reinstall) {
      const inst = await run([bun, "install", "--frozen-lockfile"], ui);
      if (inst.code !== 0) return rollback(head, up, true, `bun install failed: ${tail(inst.out)}`);
    }
    const build = await run([bun, "--bun", "vite", "build", "--outDir", "dist.next", "--emptyOutDir", "--logLevel", "warn"], ui);
    if (build.code !== 0) return rollback(head, up, reinstall, `build failed: ${tail(build.out)}`);
    swapDist(ui);
    return restartWhenIdle(head, up);
  }

  async function tick(): Promise<TickResult> {
    if (busy) return { action: "none", reason: "already checking" };
    busy = true;
    try { return await check(); } catch (e) {
      return { action: "failed", reason: e instanceof Error ? e.message : String(e) };
    } finally { busy = false; }
  }

  let said = ""; // log each new outcome once, not every minute
  return {
    tick,
    start() {
      if (timer) return;
      log(`watching ${o.repo} for merges`);
      timer = setInterval(() => {
        void tick().then((r) => {
          const line = r.action === "restarting" ? "" : r.reason;
          if (line && line !== said && line !== "already checking") log(line);
          said = line;
        });
      }, o.intervalMs ?? INTERVAL_MS);
    },
    stop() { clearInterval(timer); timer = undefined; },
  };
}

/** dist.next → dist, with the old build out of the way first. */
function swapDist(ui: string): void {
  const dist = join(ui, "dist"), old = join(ui, "dist.old");
  rmSync(old, { recursive: true, force: true });
  if (existsSync(dist)) renameSync(dist, old);
  renameSync(join(ui, "dist.next"), dist);
  rmSync(old, { recursive: true, force: true });
}
