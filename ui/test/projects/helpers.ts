// Fakes for testing the projects module alone: a local HostConn on node fs, a HostService, an engine, temp repos.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BusEvent, Host, RunSummary } from "../../src/shared/model.ts";
import { makeBus } from "../../server/core/bus.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { ExecOptions, HostConn, HostService, Proc, Services } from "../../server/core/services.ts";
import { createProjects, createTasks, type ProjectServiceImpl } from "../../server/projects/index.ts";
import { readLocalBytes } from "../../server/hosts/conn.ts";

export const LOCAL: Host = { name: "local", kind: "local", label: "this Mac", status: "ok" };

export interface FakeConn extends HostConn { writes: string[] }

export function localConn(host: Host = LOCAL): FakeConn {
  const writes: string[] = [];
  return {
    host,
    writes,
    async exec(argv: string[], opts: ExecOptions = {}) {
      const p = Bun.spawn(argv, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, stdout, stderr };
    },
    spawn(): Proc { throw new Error("spawn not used by projects"); },
    async readFile(path) {
      try { return await readFile(path, "utf8"); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "EISDIR") return null;
        throw e;
      }
    },
    readBytes: (path, maxBytes) => readLocalBytes(path, maxBytes),
    async writeFile(path, text) { writes.push(path); await mkdir(dirname(path), { recursive: true }); await writeFile(path, text); },
    async exists(path) { try { await stat(path); return true; } catch { return false; } },
    async listDir(path) { try { return await readdir(path); } catch { return []; } },
    async remove(path) { await rm(path, { recursive: true, force: true }); },
    serverUrl: (port) => `http://127.0.0.1:${port}`,
  };
}

export function fakeHosts(conn: FakeConn, opts: { checkThrows?: boolean } = {}): HostService {
  const hosts: Host[] = [LOCAL, { name: "devbox", kind: "ssh", ssh: "me@devbox", status: "unreachable" }];
  return {
    list: async () => hosts,
    get: async (n) => hosts.find((h) => h.name === n) ?? null,
    upsert: async (h) => h,
    remove: async () => {},
    async connect(n) {
      if (n === "local") return conn;
      throw new Error(`host ${n} is unreachable`);
    },
    async check(n) {
      if (opts.checkThrows) throw new Error("check failed");
      return { ...(hosts.find((h) => h.name === n) ?? LOCAL), harnesses: { "claude-code": { installed: true, version: "1.0" }, codex: { installed: false } } };
    },
  };
}

export interface Harness {
  s: Services;
  projects: ProjectServiceImpl;
  conn: FakeConn;
  events: BusEvent[];
  runs: RunSummary[];
  engineThrows: { on: boolean };
  home: string;
  templates: string;
  root: string;
  cleanup(): void;
}

/** A Services object with real projects/tasks, fakes for everything they call, and temp dirs. */
export function setup(opts: { watch?: boolean; checkThrows?: boolean; template?: Record<string, string> } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), "factory-projects-"));
  const home = join(root, "home");
  const templates = join(root, "templates");
  const tpl = opts.template ?? {
    "project.md": "---\nrunner: claude-code/opus/high\nmerge: pr\nbase_branch: main\nmax_iterations: 4\ngoal_max_iterations: 8\npreflight: agent\nsecrets: []\n---\n\n# Project\n\nTemplate body.\n",
    "verify.md": "# Done when\n\n- [ ] Checks pass\n",
    "checks.md": "# Checks\n\nRun from the repo root.\n\n```sh\necho replace-me\n```\n",
    ".gitignore": "worktrees/\nrun/\n",
    "steps/01-plan.md": "---\nkind: agent\nrole: planner\nwrites: plan.md\n---\nPlan it.\n",
    "steps/02-build.md": "---\nkind: agent\nrole: builder\n---\nBuild it.\n",
  };
  for (const [rel, text] of Object.entries(tpl)) {
    const p = join(templates, "project", ".factory", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  const conn = localConn();
  const events: BusEvent[] = [];
  const runs: RunSummary[] = [];
  const engineThrows = { on: false };
  const bus = makeBus();
  bus.on((e) => events.push(e));
  const s = { paths: { ...makePaths(home), templates }, bus, port: 4317 } as Services;
  s.hosts = fakeHosts(conn, { checkThrows: opts.checkThrows });
  s.engine = {
    async list(f?: { project?: string; active?: boolean }) {
      if (engineThrows.on) throw new Error("engine down");
      return runs.filter((r) => (!f?.project || r.project === f.project)
        && (!f?.active || ["queued", "waiting-secrets", "running", "needs-you", "paused"].includes(r.state)));
    },
  } as Services["engine"];
  const projects = createProjects(s, { watch: opts.watch ?? false });
  s.projects = projects;
  s.tasks = createTasks(s);
  return {
    s, projects, conn, events, runs, engineThrows, home, templates, root,
    cleanup() { projects.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

export function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...GIT_ENV } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** A git repo with one commit and an origin URL (never fetched). */
export function makeRepo(root: string, name: string, opts: { origin?: string | null; branch?: string; files?: Record<string, string> } = {}): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", opts.branch ?? "main");
  for (const [rel, text] of Object.entries(opts.files ?? { "README.md": "# hi\n" })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const origin = opts.origin === undefined ? `git@github.com:acme/${name}.git` : opts.origin;
  if (origin) git(dir, "remote", "add", "origin", origin);
  return dir;
}

export function run(p: Partial<RunSummary> & { id: string; project: string; task: string }): RunSummary {
  return {
    title: "t", kind: "task", state: "running", runner: { harness: "claude-code", model: "default", effort: "high" }, host: "local",
    step: null, iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
    started_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z", finished_at: null, note: "", cost: { usd: null, tokens: null }, ...p,
  };
}

export const read = (p: string) => readFile(p, "utf8");
