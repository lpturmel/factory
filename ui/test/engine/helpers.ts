// Test rig for the engine: a temp FACTORY_HOME, a temp git repo with .factory/ steps, fake
// projects/tasks/secrets/usage services, the real local HostService, and a fake harness (fake-agent.ts).
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  HarnessUsage, Project, ProjectSettings, SecretRequest, Step, Task, TaskPatch,
} from "../../src/shared/model.ts";
import { parseRunner, type UsageSpend } from "../../src/shared/model.ts";

const NO_SPEND: UsageSpend = { today: 0, week: 0, total: 0, unpricedRuns: 0 };
import { makeBus } from "../../server/core/bus.ts";
import { checklist, parseMd, section } from "../../server/core/md.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Harness, ProjectService, SecretService, Services, TaskService, TurnSpec, UsageService } from "../../server/core/services.ts";
import { createEngine, type Engine, type EngineOptions } from "../../server/engine/index.ts";
import { claudeHarness, createHarnesses } from "../../server/harness/index.ts";
import { createHosts } from "../../server/hosts/index.ts";
import { notFound } from "../../server/core/http.ts";
import type { FakeAction, FakePlan } from "./fake-agent.ts";

export const FAKE_AGENT = resolve(import.meta.dir, "fake-agent.ts");

export function sh(cwd: string, ...argv: string[]): string {
  const r = Bun.spawnSync(argv, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** The claude-code adapter's parser, with a command line that runs fake-agent.ts. */
export function fakeHarness(planPath: string): Harness {
  const real = claudeHarness();
  return {
    info: (installed) => ({ ...real.info(installed), label: "Fake" }),
    versionCommand: () => ["true"],
    parse: real.parse,
    command(spec: TurnSpec) {
      const argv = ["bun", FAKE_AGENT, planPath];
      if (spec.resumeSession) argv.push("--resume", spec.resumeSession);
      if (spec.readOnly) argv.push("--read-only");
      argv.push(...(spec.extraArgs ?? []), "--", spec.prompt);
      return argv;
    },
  };
}

export const STEP = (fm: Record<string, unknown>, body = "Do the step.") =>
  `---\n${Object.entries(fm).map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(", ")}]` : v}`).join("\n")}\n---\n\n${body}\n`;

export const DEFAULT_STEPS: Record<string, string> = {
  "01-intake.md": STEP({ kind: "agent", role: "intake", runner: "inherit", writes: "intake.md", verdict: ["ACCEPT", "NEEDS-INFO", "REJECT"], when: "task" }),
  "02-build.md": STEP({ kind: "agent", role: "builder", runner: "inherit", writes: "build-{iteration}.md" }),
  "03-verify.md": STEP({ kind: "agent", role: "verifier", runner: "inherit", writes: "verify-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: "02-build.md", skill: "factory-verification" }),
  "04-review.md": STEP({ kind: "agent", role: "reviewer", runner: "inherit", writes: "review-{iteration}.md", verdict: ["PASS", "CHANGES"], on_fail: "02-build.md" }),
  "05-approve.md": STEP({ kind: "human", role: "approver" }, "Approve it."),
};

export interface Rig {
  root: string;
  home: string;
  repo: string;
  planPath: string;
  s: Services;
  engine: Engine;
  settings: ProjectSettings;
  tasks: Map<string, Task>;
  moves: { task: string; status: string }[];
  secretValues: Map<string, string>;
  requests: SecretRequest[];
  observed: { harness: string; windows: HarnessUsage["windows"] }[];
  plan(p: Partial<FakePlan> & { steps?: Record<string, FakeAction[]> }): void;
  calls(): { step: string; call: number; resume: string | null; readOnly: boolean; session: string; prompt: string; cwd: string; iteration: string | null; env: Record<string, string>; secretEnv: string | null }[];
  /** Stores a secret granted to `projects`, as the Secrets page does, with no request. */
  grant(name: string, value: string, projects?: string[]): void;
  addTask(slug: string, t?: Partial<Task>): Task;
  waitFor(id: string, pred: (state: string) => boolean, ms?: number): Promise<string>;
  cleanup(): void;
}

export function makeRig(o: { steps?: Record<string, string>; settings?: Partial<ProjectSettings>; engine?: EngineOptions; verify?: string[]; verifyText?: string } = {}): Rig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-engine-")));
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".factory", "steps"), { recursive: true });
  mkdirSync(join(repo, ".factory", "backlog"), { recursive: true });
  for (const [f, text] of Object.entries(o.steps ?? DEFAULT_STEPS)) writeFileSync(join(repo, ".factory", "steps", f), text);
  writeFileSync(join(repo, ".factory", ".gitignore"), "worktrees/\nrun/\n");
  writeFileSync(join(repo, ".factory", "verify.md"), o.verifyText ?? (o.verify ?? ["Checks pass", "Docs updated"]).map((x) => `- [ ] ${x}`).join("\n") + "\n");
  writeFileSync(join(repo, "README.md"), "hello\n");
  sh(repo, "git", "init", "-q", "-b", "main");
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-q", "-m", "init");
  const planPath = join(root, "plan", "plan.json");
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(planPath, JSON.stringify({ steps: {} }));

  const settings: ProjectSettings = {
    runner: { harness: "claude-code", model: "opus", effort: "high" },
    merge: "local", base_branch: "main", max_iterations: 3, goal_max_iterations: 4, preflight: "declared", secrets: [], backlog: "local", backlog_label: "factory",
    ...o.settings,
  };
  const tasks = new Map<string, Task>();
  const moves: { task: string; status: string }[] = [];
  const secretValues = new Map<string, string>();
  const grants = new Map<string, string[]>();
  const requests: SecretRequest[] = [];
  const observed: { harness: string; windows: HarnessUsage["windows"] }[] = [];

  const s = { paths: makePaths(home), bus: makeBus(), port: 4999, agentPort: 5000 } as Services;
  const project: Project = {
    slug: "demo", name: "demo", host: "local", path: repo, displayPath: repo, repo: null, added_at: "2026-12-01T00:00:00Z",
    status: "ok", error: null, settings, counts: { tasks: { ideas: 0, backlog: 0, doing: 0, review: 0, done: 0 }, running: 0, needsYou: 0 },
  };

  const readSteps = (): Step[] => readdirSync(join(repo, ".factory", "steps")).filter((f) => f.endsWith(".md")).sort().map((file) => {
    const { data, body } = parseMd<Record<string, any>>(readFileSync(join(repo, ".factory", "steps", file), "utf8"));
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
    return {
      file, name: file.replace(/^\d+-/, "").replace(/\.md$/, ""), kind: data.kind ?? "agent", role: data.role ?? "",
      runner: data.runner && data.runner !== "inherit" ? parseRunner(String(data.runner)) ?? "inherit" : "inherit",
      writes: data.writes ?? null, verdict: list(data.verdict), on_fail: data.on_fail ?? null, skills: list(data.skill ?? data.skills),
      secrets: list(data.secrets), when: data.when ?? "always", body,
    };
  });

  const projects: ProjectService = {
    list: async () => [project], get: async (x) => (x === "demo" ? project : null),
    require: async (x) => { if (x !== "demo") throw notFound("no project"); return project; },
    inspect: async () => { throw new Error("n/a"); }, onboard: async () => { throw new Error("n/a"); },
    update: async () => project, remove: async () => {},
    settings: async () => settings, saveSettings: async () => settings,
    steps: async () => readSteps(),
    verifyChecklist: async () => checklist(readFileSync(join(repo, ".factory", "verify.md"), "utf8")).map((c) => c.text),
    checks: async () => [],
    readFactoryFile: async (_p, rel) => { try { return readFileSync(join(repo, ".factory", rel), "utf8"); } catch { throw notFound(rel); } },
    writeFactoryFile: async (_p, rel, text) => writeFileSync(join(repo, ".factory", rel), text),
  };

  const taskSvc: TaskService = {
    list: async () => [...tasks.values()],
    get: async (_p, slug) => tasks.get(slug) ?? null,
    create: async () => { throw new Error("n/a"); },
    setMeta: async () => {},
    patch: async (_p, slug, p: TaskPatch) => {
      const t = tasks.get(slug);
      if (!t) throw notFound(slug);
      if (p.status) moves.push({ task: slug, status: p.status });
      Object.assign(t, p);
      return t;
    },
    remove: async () => {},
    setRun: async () => {},
  };

  const status = (name: string, p: string) => !secretValues.has(name) ? "missing" as const : (grants.get(name) ?? []).some((g) => g === "*" || g === p) ? "granted" as const : "ungranted" as const;
  /**
   * The fake agent files requests as files; turn them into requests here. Like the real
   * `SecretService.request`, a secret the project already has is granted on the spot.
   */
  const ingest = () => {
    const d = join(root, "plan", "secret-requests");
    if (!existsSync(d)) return;
    for (const f of readdirSync(d)) {
      const r = JSON.parse(readFileSync(join(d, f), "utf8")) as { name: string; run: string };
      rmSync(join(d, f));
      const usable = status(r.name, "demo") === "granted";
      if (requests.some((x) => x.name === r.name && x.run === r.run && (x.state === "open" || (usable && x.state === "granted")))) continue;
      requests.push({ id: `req-${requests.length + 1}`, name: r.name, project: "demo", run: r.run, task: null, harness: "claude-code", why: "fake", state: usable ? "granted" : "open", exists: secretValues.has(r.name), created_at: "", resolved_at: null });
    }
  };
  const secrets: SecretService = {
    list: async () => [], upsert: async () => { throw new Error("n/a"); }, remove: async () => {},
    requests: async (state) => { ingest(); return requests.filter((r) => !state || r.state === state); },
    request: async (r) => {
      const open = requests.find((x) => x.name === r.name && x.project === r.project && x.state === "open");
      if (open) return open;
      const req: SecretRequest = { id: `req-${requests.length + 1}`, name: r.name, project: r.project, run: r.run ?? null, task: r.task ?? null, harness: r.harness ?? null, why: r.why, state: "open", exists: secretValues.has(r.name), created_at: "", resolved_at: null };
      requests.push(req);
      return req;
    },
    grant: async (id, p) => {
      const req = requests.find((x) => x.id === id)!;
      if (p.value) secretValues.set(req.name, p.value);
      grants.set(req.name, p.grants);
      req.state = "granted";
      return req;
    },
    // Like the real service, a denial tells the engine at once.
    deny: async (id) => { const req = requests.find((x) => x.id === id)!; req.state = "denied"; await s.engine.onSecretsChanged(); return req; },
    status: async (name, p) => status(name, p),
    resolve: async (p, names) => Object.fromEntries(names.filter((n) => status(n, p) === "granted").map((n) => [n, secretValues.get(n)!])),
    redactor: async () => {
      const vals = [...secretValues.values()].filter((v) => v.length >= 4);
      return (t: string) => vals.reduce((acc, v) => acc.split(v).join("[redacted]"), t);
    },
    audit: async () => [],
  };
  const usage: UsageService = {
    report: async () => ({ harnesses: [], byProject: [], spend: NO_SPEND }), refresh: async () => ({ harnesses: [], byProject: [], spend: NO_SPEND }),
    observe: (harness, windows) => { observed.push({ harness, windows }); }, start: () => {}, stop: () => {},
  };

  s.hosts = createHosts(s);
  s.harnesses = createHarnesses(s, { "claude-code": fakeHarness(planPath), codex: fakeHarness(planPath) });
  s.projects = projects;
  s.tasks = taskSvc;
  s.secrets = secrets;
  s.usage = usage;
  const engine = createEngine(s, { turnTimeoutMs: 60_000, ...o.engine });
  s.engine = engine;

  const rig: Rig = {
    root, home, repo, planPath, s, engine, settings, tasks, moves, secretValues, requests, observed,
    plan(p) { writeFileSync(planPath, JSON.stringify({ steps: {}, ...p })); },
    grant(name, value, projects = ["demo"]) { secretValues.set(name, value); grants.set(name, projects); },
    calls() {
      const f = join(root, "plan", "calls.jsonl");
      return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    },
    addTask(slug, t = {}) {
      const task: Task = {
        slug, project: "demo", file: `.factory/backlog/${slug}.md`, title: t.title ?? `Task ${slug}`, status: "backlog", kind: "task", order: 0,
        runner: null, secrets: [], source: null, sourceUrl: null, author: null, body: "Make it so.", doneWhen: [], run: null, updated_at: "", schedule: null, ...t,
      };
      tasks.set(slug, task);
      const doneWhen = task.doneWhen.length ? `\n\n## Done when\n\n${task.doneWhen.map((x) => `- [ ] ${x}`).join("\n")}\n` : "";
      writeFileSync(join(repo, ".factory", "backlog", `${slug}.md`), `---\ntitle: ${task.title}\nkind: ${task.kind}\n---\n\n${task.body}${doneWhen}`);
      return task;
    },
    async waitFor(id, pred, ms = 20_000) {
      const end = Date.now() + ms;
      let last = "";
      while (Date.now() < end) {
        const d = await engine.get(id);
        last = d?.run.state ?? "missing";
        if (pred(last)) return last;
        await Bun.sleep(25);
      }
      throw new Error(`timed out waiting on ${id}; last state ${last}`);
    },
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
  return rig;
}

export { section };
