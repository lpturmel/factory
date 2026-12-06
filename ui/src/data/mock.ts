// In-memory backend for `?mock` mode: realistic fixtures matching shared/model.ts, every endpoint of
// docs/architecture.md "HTTP API", mutations applied in memory, bus events, and a simulation tick
// that makes running runs move. No DOM: tests drive it directly (test/ui/mock.test.ts).
import type {
  AppState, BusEvent, CheckItem, DispatchRequest, HarnessId, HarnessInfo, HarnessUsage, Host, InboxItem, InspectResult,
  OnboardRequest, PreflightResult, Project, ProjectSettings, RunDetail, RunEvent, RunEventKind, RunState, RunStepStatus,
  RunSummary, SecretAuditLine, SecretMeta, SecretRequest, Step, Task, TaskPatch, TaskStatus, UsageReport,
} from "../shared/model.ts";
import { ACTIVE_RUN_STATES, HARNESS_LABELS, TASK_STATUSES, formatRunner, parseRunner } from "../shared/model.ts";
import { ApiError, type Transport } from "./api.ts";
import { slugify } from "./format.ts";
import { nextAfter, parseCron } from "../shared/cron.ts";
import { parseQuestions } from "../shared/questions.ts";

export class MockHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const MIN = 60_000;

// ---------- front matter ----------

function parseValue(v: string): unknown {
  const s = v.replace(/\s+#.*$/, "").trim();
  if (s.startsWith("[") && s.endsWith("]")) return s.slice(1, -1).split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
  if (s === "null" || s === "") return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s.replace(/^["']|["']$/g, "");
}

/** Minimal `---` front matter reader for the mock (flat `key: value` lines). */
export function frontMatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  const data: Record<string, unknown> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) data[kv[1]] = parseValue(kv[2]);
  }
  return { data, body: m[2].replace(/^\n+/, "") };
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : []);

export function stepFromFile(file: string, text: string): Step {
  const { data, body } = frontMatter(text);
  const kind = data.kind === "script" || data.kind === "human" ? data.kind : "agent";
  const when = data.when === "goal" || data.when === "task" ? data.when : "always";
  const runner = typeof data.runner === "string" && data.runner !== "inherit" ? parseRunner(data.runner) ?? "inherit" : "inherit";
  return {
    file,
    name: file.replace(/^\d+-/, "").replace(/\.md$/, ""),
    kind, role: typeof data.role === "string" ? data.role : kind === "human" ? "you" : "agent",
    runner,
    writes: typeof data.writes === "string" ? data.writes : null,
    verdict: asList(data.verdict),
    on_fail: typeof data.on_fail === "string" ? data.on_fail : null,
    skills: asList(data.skill),
    secrets: asList(data.secrets),
    when,
    body,
  };
}

// ---------- templates ----------

const STEP_TEMPLATES: Record<string, string> = {
  "01-spec.md": "---\nkind: agent\nrole: spec-writer\nwrites: spec.md\nverdict: [READY, NEEDS-INFO]\n---\n\nScope the task to its smallest valuable slice and write spec.md:\nwhat changes, where, and how we will know it works.\n",
  "02-build.md": "---\nkind: agent\nrole: builder\nrunner: inherit          # dispatch runner wins\nwrites: build-{iteration}.md\nsecrets: [GITHUB_TOKEN]\n---\n\nImplement spec.md in the worktree and commit.\nRead every feedback-*.md newer than your last build file.\nRun `factory check` before you stop.\n",
  "03-review.md": "---\nkind: agent\nrole: reviewer\nskill: factory-verification\nwrites: review-{iteration}.md\nverdict: [PASS, FAIL]\non_fail: 02-build.md\n---\n\nYou are a fresh reviewer. Walk every item in verify.md with evidence:\nthe gates, then the review areas that apply to this change.\n",
  "04-approve.md": "---\nkind: human\nrole: you\n---\n\nShows the PR and the review.\nApprove to merge, or reject with a reason.\n",
};

const VERIFY_MD = "# Done when\n\n- [ ] `factory check` passes (tests, typecheck, build)\n- [ ] No secret values in logs or step outputs\n- [ ] New behaviour has a test\n- [ ] README mentions anything a user must do differently\n";
const checksMd = (cmds: string[]) => `# Checks\n\n\`\`\`sh\n${cmds.join("\n")}\n\`\`\`\n`;
const projectMd = (s: ProjectSettings) =>
  `---\nrunner: ${formatRunner(s.runner)}\nmerge: ${s.merge}\nbase_branch: ${s.base_branch}\nmax_iterations: ${s.max_iterations}\ngoal_max_iterations: ${s.goal_max_iterations}\npreflight: ${s.preflight}\nsecrets: [${s.secrets.join(", ")}]\n---\n\nProject defaults for the factory.\n`;

const ONBOARD_FILES = [".factory/project.md", ".factory/verify.md", ".factory/checks.md", ...Object.keys(STEP_TEMPLATES).map((f) => `.factory/steps/${f}`), ".factory/backlog/", ".factory/.gitignore"];

// ---------- internal shapes ----------

interface MProject {
  meta: Omit<Project, "counts" | "settings" | "status" | "error">;
  settings: ProjectSettings;
  files: Map<string, string>;           // rel under .factory/
  tasks: MTask[];
}
type MTask = Omit<Task, "run" | "project" | "file"> & { runId: string | null };
interface MRun {
  sum: RunSummary;
  steps: RunStepStatus[];
  checklist: CheckItem[];
  iterations: RunDetail["iterations"];
  secrets: RunDetail["secrets"];
  outputs: Map<string, string>;
  shots: RunDetail["screenshots"];
  log: string[];
  events: RunEvent[];
  cost: RunDetail["cost"];
  tick: number;
}

const SIM_LINES: [RunEventKind, string][] = [
  ["tool", "read src/data/store.tsx"],
  ["text", "The refetch should skip results older than the last local write."],
  ["tool", "edit src/data/store.tsx  +18 −4"],
  ["tool", "bun test test/ui/board.test.ts"],
  ["tool-result", "12 pass · 0 fail"],
  ["tool", "edit src/screens/Board.tsx  +42 −9"],
  ["tool", "bunx tsc --noEmit"],
  ["tool-result", "typecheck ok"],
  ["text", "Next: wire the rollback toast to the PATCH error."],
  ["tool", "edit src/components/Toasts.tsx  +31"],
  ["tool", "bash scripts/check.sh"],
  ["tool-result", "checks.sh: typecheck ok · 214 tests ok"],
  ["tool", "git commit -m \"Roll back a failed card move\""],
];

// ---------- the backend ----------

export class MockBackend {
  readonly hosts: Host[];
  readonly harnesses: HarnessInfo[];
  readonly projects = new Map<string, MProject>();
  readonly runs = new Map<string, MRun>();
  secrets = new Map<string, SecretMeta & { value?: string }>();
  requests: SecretRequest[] = [];
  audit: SecretAuditLine[] = [];
  inbox: InboxItem[] = [];
  usage: UsageReport;
  private listeners = new Set<(e: BusEvent) => void>();
  private seq = 0;

  constructor(private clockFn: () => number = Date.now) {
    const now = this.now();
    const at = (minAgo: number) => new Date(now - minAgo * MIN).toISOString();
    this.hosts = [
      { name: "local", kind: "local", label: "this Mac", status: "ok", harnesses: { "claude-code": { installed: true, version: "2.4.1" }, codex: { installed: true, version: "0.61.0" }, antigravity: { installed: true, version: "1.3.0" } }, checked_at: at(3) },
      { name: "devbox", kind: "ssh", ssh: "me@devbox", port: 22, label: "devbox", status: "ok", harnesses: { "claude-code": { installed: true }, codex: { installed: true }, antigravity: { installed: true } }, checked_at: at(10) },
    ];
    this.harnesses = [
      { id: "claude-code", label: "Claude Code", models: ["opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"], installed: true },
      { id: "codex", label: "Codex", models: ["default", "fast"], efforts: ["low", "medium", "high", "xhigh"], installed: true },
      { id: "antigravity", label: "Antigravity", models: ["default", "pro"], efforts: ["low", "medium", "high"], installed: true },
    ];
    this.seedProjects(at);
    this.seedRuns(at);
    this.seedSecrets(at);
    this.seedInbox(at);
    this.usage = this.seedUsage(now);
  }

  now(): number { return this.clockFn(); }
  private iso(): string { return new Date(this.now()).toISOString(); }

  on(fn: (e: BusEvent) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(e: BusEvent) { for (const fn of this.listeners) { try { fn(e); } catch { /* listener errors never break the mock */ } } }

  // ---------- seeds ----------

  private addProject(slug: string, name: string, host: string, path: string, repo: string | null, settings: ProjectSettings, addedAt: string, checks: string[]) {
    const files = new Map<string, string>();
    files.set("project.md", projectMd(settings));
    files.set("verify.md", VERIFY_MD);
    files.set("checks.md", checksMd(checks));
    for (const [f, t] of Object.entries(STEP_TEMPLATES)) files.set(`steps/${f}`, t);
    const home = host === "local" ? "/Users/me" : "/home/me";
    this.projects.set(slug, {
      meta: { slug, name, host, path: path.replace(/^~/, home), displayPath: path, repo, added_at: addedAt },
      settings, files, tasks: [],
    });
  }

  private addTask(project: string, t: Partial<MTask> & { title: string; status: TaskStatus }, at: (m: number) => string) {
    const p = this.projects.get(project)!;
    const slug = t.slug ?? slugify(t.title);
    const col = p.tasks.filter((x) => x.status === t.status);
    p.tasks.push({
      slug, title: t.title, status: t.status, kind: t.kind ?? "task", order: col.length,
      runner: t.runner ?? null, secrets: t.secrets ?? [], source: t.source ?? null, sourceUrl: t.sourceUrl ?? null,
      author: t.author ?? null, body: t.body ?? "", doneWhen: t.doneWhen ?? [], runId: null, updated_at: t.updated_at ?? at(60 * 5),
      schedule: t.schedule ?? null,
    });
  }

  private seedProjects(at: (m: number) => string) {
    const R = (s: string) => parseRunner(s)!;
    const base = (runner: string, extra: Partial<ProjectSettings> = {}): ProjectSettings => ({
      runner: R(runner), merge: "pr", base_branch: "main", max_iterations: 4, goal_max_iterations: 8, preflight: "agent", secrets: ["GITHUB_TOKEN"], backlog: "local", backlog_label: "factory", ...extra,
    });
    this.addProject("factory", "factory", "local", "~/dev2/factory", "acme/factory", base("claude-code/opus/high"), at(60 * 24 * 30), ["bun test", "bunx tsc --noEmit", "bun --bun vite build"]);
    this.addProject("api-server", "api-server", "local", "~/dev/api-server", "acme/api-server", base("codex/default/high", { merge: "pr-auto" }), at(60 * 24 * 12), ["npm test", "npm run lint"]);
    this.addProject("mobile-app", "mobile-app", "devbox", "~/src/mobile-app", "acme/mobile-app", base("antigravity/default/high", { secrets: ["GITHUB_TOKEN", "EXPO_TOKEN"] }), at(60 * 24 * 9), ["pnpm test", "pnpm typecheck"]);
    this.addProject("marketing-site", "marketing-site", "local", "~/dev/marketing-site", "acme/marketing-site", base("claude-code/sonnet/medium", { merge: "local" }), at(60 * 24 * 4), ["npm run build"]);

    const T = (p: string, t: Partial<MTask> & { title: string; status: TaskStatus }) => this.addTask(p, t, at);
    T("factory", { title: "Offline mode for the reader", status: "ideas", body: "Read the board from the last snapshot when the server is down." });
    T("factory", { title: "Per-project cost budget alerts", status: "ideas", source: "gh#31", sourceUrl: "https://github.com/acme/factory/issues/31", author: "mira-k", body: "Warn before a project crosses its weekly budget." });
    T("factory", { title: "Remote runner over SSH", slug: "remote-runner", status: "backlog", runner: R("codex/default/high"), secrets: ["DEVBOX_SSH_KEY"], body: "Run jobs on the devbox, stream logs back, keep worktrees on the remote host." });
    T("factory", { title: "Inbox for GitHub review threads", slug: "github-inbox", status: "backlog", kind: "goal", source: "gh#27", sourceUrl: "https://github.com/acme/factory/issues/27", runner: R("claude-code/opus/high"),
      doneWhen: ["Reviews, comments and issues sync every minute", "Unread badge in the sidebar", "Make a task from a notification", "Send review comments to the card's agent", "Filters: reviews, comments, issues, mentions", "Works with no GitHub remote (empty state)"] });
    T("factory", { title: "Keyboard shortcuts for the board", slug: "keyboard", status: "backlog", body: "Move cards with Alt+arrows, open with Enter." });
    T("marketing-site", { title: "Nightly dependency audit", slug: "dependency-audit", status: "backlog", body: "Run `npm audit`, bump patch versions, open a PR if anything changed.",
      schedule: this.mockSchedule("0 3 * * *", true, at(60 * 7), "dispatched r-audit-prev") });
    T("marketing-site", { title: "Weekly broken link sweep", slug: "link-sweep", status: "ideas", body: "Crawl the site and file a card for every broken link.",
      schedule: this.mockSchedule("0 9 * * 1", false, null, null) });
    T("factory", { title: "Secrets vault with scoped grants", slug: "secrets-vault", status: "doing", kind: "goal", runner: R("claude-code/opus/high"),
      doneWhen: ["Grant scopes: one project, several, all", "Paused run resumes after a grant", "Expiry dates on grants"] });
    T("factory", { title: "Kanban drag and drop with settle animation", slug: "kanban-dnd", status: "doing", source: "gh#29", sourceUrl: "https://github.com/acme/factory/issues/29", runner: R("codex/default/high") });
    T("factory", { title: "Usage meters for each provider", slug: "usage-meters", status: "doing", runner: R("codex/default/medium"), secrets: ["OPENAI_ADMIN_KEY"] });
    T("factory", { title: "Provider adapter: Antigravity", slug: "antigravity-adapter", status: "review", source: "PR #44", sourceUrl: "https://github.com/acme/factory/pull/44", runner: R("antigravity/default/high") });
    T("factory", { title: "Onboard projects from the app", slug: "onboard-projects", status: "done", source: "PR #41", sourceUrl: "https://github.com/acme/factory/pull/41", updated_at: at(120) });
    T("factory", { title: "Markdown step files per project", slug: "markdown-steps", status: "done", kind: "goal", source: "PR #39", sourceUrl: "https://github.com/acme/factory/pull/39", updated_at: at(60 * 26),
      doneWhen: ["Steps load from .factory/steps/*.md", "Front matter: kind, role, runner, writes", "on_fail loops back", "Pipeline page edits the files"] });

    T("api-server", { title: "Rate limit per API key", slug: "rate-limit", status: "doing", source: "gh#88", sourceUrl: "https://github.com/acme/api-server/issues/88", author: "devon" });
    T("api-server", { title: "Structured request logs", status: "backlog", body: "JSON lines with request id, route and latency." });
    T("api-server", { title: "Drop the v1 auth endpoints", status: "ideas" });
    T("api-server", { title: "Health check for the queue worker", status: "done", source: "PR #81", updated_at: at(60 * 30) });

    T("mobile-app", { title: "Crash when opening a shared link offline", slug: "offline-crash", status: "doing", kind: "goal", source: "gh#212", sourceUrl: "https://github.com/acme/mobile-app/issues/212", author: "sam-r",
      doneWhen: ["Repro test fails before the fix", "Opening a shared link offline shows a retry screen", "No crash in 50 runs of the e2e test", "Sentry shows no new error group", "Changelog entry"] });
    T("mobile-app", { title: "Dark mode for settings", status: "backlog" });
    T("mobile-app", { title: "Haptics on pull to refresh", status: "ideas" });

    T("marketing-site", { title: "Pricing page copy", status: "review", source: "PR #9", author: "ana-l" });
    T("marketing-site", { title: "Customer logos strip", status: "ideas" });
  }

  private makeRun(project: string, task: string, o: {
    kind: "task" | "goal"; state: RunState; runner: string; host?: string; step: string | null; iteration?: number; checks?: [number, number] | null;
    started: number; finished?: number | null; note: string; waiting_on?: RunSummary["waiting_on"]; pr?: number | null;
  }, at: (m: number) => string): MRun {
    const p = this.projects.get(project)!;
    const t = p.tasks.find((x) => x.slug === task)!;
    const stamp = new Date(this.now() - o.started * MIN);
    const id = `${project}-${stamp.toISOString().slice(0, 10).replace(/-/g, "")}-${String(stamp.getUTCHours()).padStart(2, "0")}${String(stamp.getUTCMinutes()).padStart(2, "0")}-${(++this.seq).toString(16).padStart(4, "0")}`;
    const sum: RunSummary = {
      id, project, task, title: t.title, kind: o.kind, state: o.state, runner: parseRunner(o.runner)!, host: o.host ?? p.meta.host,
      step: o.step, iteration: o.iteration ?? 1, max_iterations: o.kind === "goal" ? p.settings.goal_max_iterations : p.settings.max_iterations,
      checks: o.checks ? { passed: o.checks[0], total: o.checks[1] } : null, waiting_on: o.waiting_on ?? null,
      pr: o.pr ? { number: o.pr, url: `https://github.com/${p.meta.repo}/pull/${o.pr}` } : null,
      started_at: at(o.started), updated_at: at(o.finished ?? Math.min(o.started, 1)), finished_at: o.finished != null ? at(o.finished) : null, note: o.note,
    };
    const run: MRun = { sum, steps: [], checklist: [], iterations: [], secrets: [], outputs: new Map(), shots: [], log: [], events: [], cost: { usd: null, tokens: null }, tick: 0 };
    t.runId = id;
    this.runs.set(id, run);
    this.layoutSteps(run);
    return run;
  }

  /** Step statuses from the project's steps and the run's current step. */
  private layoutSteps(run: MRun) {
    const steps = this.stepsOf(run.sum.project).filter((s) => s.when === "always" || s.when === run.sum.kind);
    const at = run.sum.step ? steps.findIndex((s) => s.file === run.sum.step) : -1;
    const st = run.sum.state;
    run.steps = steps.map((s, i): RunStepStatus => {
      const prev = run.steps.find((x) => x.file === s.file);
      let state: RunStepStatus["state"] = "waiting";
      if (st === "done" || (at >= 0 && i < at)) state = "done";
      else if (i === at) state = st === "running" ? "running" : st === "failed" ? "failed" : "waiting";
      const out = s.writes ? s.writes.replace("{iteration}", String(run.sum.iteration)) : null;
      const ran = state === "done" || state === "running";
      return {
        file: s.file, kind: s.kind, state,
        verdict: state === "done" ? prev?.verdict ?? s.verdict[0] ?? null : null,
        iterations: ran ? prev?.iterations || (s.writes?.includes("{iteration}") ? run.sum.iteration : 1) : prev?.iterations ?? 0,
        output: state === "done" && out ? prev?.output ?? out : prev?.output ?? null,
        summary: prev?.summary.length ? prev.summary : state === "done" ? [`${s.role} finished`] : [],
        ...(prev?.lanes ? { lanes: prev.lanes } : {}),
      };
    });
  }

  private ev(run: MRun, kind: RunEventKind, text: string, atMs?: number) {
    const e: RunEvent = { seq: run.events.length + 1, at: new Date(atMs ?? this.now()).toISOString(), kind, step: run.sum.step, text };
    run.events.push(e);
    if (run.events.length > 600) run.events.splice(0, run.events.length - 600);
    return e;
  }

  private seedRuns(at: (m: number) => string) {
    const now = this.now();
    const vault = this.makeRun("factory", "secrets-vault", { kind: "goal", state: "running", runner: "claude-code/opus/high", step: "02-build.md", iteration: 3, checks: [7, 10], started: 41, note: "Iteration 3 · verifying: 7 of 10 checks pass" }, at);
    vault.checklist = [
      ["Secrets stored encrypted, never written to job files", "pass"], ["Grant scopes: one project, several, all", "pass"],
      ["Agent asks through the factory-secrets skill", "pass"], ["Preflight lists needed secrets before dispatch", "pass"],
      ["Paused run resumes after a grant", "pass"], ["Values masked in live logs and transcripts", "pass"],
      ["Revoke stops future reads immediately", "pass"], ["Audit log of every read", "running"],
      ["Expiry dates on grants", "fail", "no expiry field on grants yet"], ["Docs: README section for secrets", "fail"],
    ].map(([text, state, note]) => ({ text: text!, state: state as CheckItem["state"], note: note ?? null }));
    vault.iterations = [{ n: 1, passed: 3, total: 10 }, { n: 2, passed: 6, total: 10 }, { n: 3, passed: 7, total: 10 }];
    vault.secrets = [{ name: "GITHUB_TOKEN", scope: "all projects", when: "preflight" }, { name: "VAULT_TEST_KEY", scope: "factory", when: "preflight" }, { name: "STRIPE_TEST_KEY", scope: "factory", when: "mid-run" }];
    vault.cost = { usd: 4.12, tokens: 1_900_000 };
    for (const f of ["spec.md", "build-1.md", "review-1.md", "build-2.md", "review-2.md", "review-2-gates.md", "review-2-code.md", "review-2-security.md", "review-2-done-when.md"]) {
      vault.outputs.set(f, `# ${f.replace(".md", "")}\n\n## Summary\n\n- ${f.startsWith("verify") ? "6 of 10 checks pass" : "Changes committed on the run branch"}\n- Next: grant scopes, resume after grant, audit log\n\n## Details\n\nSee the worktree at \`.factory/worktrees/${vault.sum.id}\`.\n\n\`\`\`sh\nbun test test/secrets.test.ts\n\`\`\`\n\nVerdict: ${f.startsWith("verify") ? "FAIL" : "PASS"}\n`);
    }
    vault.steps.forEach((s) => { if (s.state === "done") { s.output = s.file === "01-spec.md" ? "spec.md" : s.output; s.summary = s.file === "01-spec.md" ? ["Store values in the Keychain, metadata in markdown", "Grants: project slugs or *"] : ["Accepted · risk medium"]; } });
    const vb = vault.steps.find((s) => s.file === "02-build.md");
    if (vb) { vb.iterations = 3; vb.output = "build-2.md"; vb.summary = ["Resume after grant", "Audit log of reads"]; }
    const vv = vault.steps.find((s) => s.file === "03-review.md");
    if (vv) {
      vv.iterations = 2; vv.output = "review-2.md"; vv.verdict = "FAIL"; vv.summary = ["6 of 10 checks pass"];
      vv.lanes = [
        { key: "gates", title: "Gates", state: "done", verdict: "PASS", output: "review-2-gates.md", passed: 3, total: 3, runner: null, note: null },
        { key: "code", title: "Code", state: "failed", verdict: "FAIL", output: "review-2-code.md", passed: 2, total: 4, runner: null, note: null },
        { key: "security", title: "Security", state: "done", verdict: "PASS", output: "review-2-security.md", passed: 1, total: 1, runner: { harness: "codex", model: "gpt-5.5", effort: "xhigh" }, note: null },
        { key: "done-when", title: "Done when", state: "failed", verdict: "FAIL", output: "review-2-done-when.md", passed: 0, total: 2, runner: null, note: null },
      ];
    }
    const shot = (output: string, name: string, kb: number) => ({ output, name, size: kb * 1024, mtime: at(3) });
    vault.shots = [
      shot("review-2-done-when.md", "secrets-1280.png", 182), shot("review-2-done-when.md", "secrets-390.png", 96),
      shot("review-2-done-when.md", "secrets-1280-dark.png", 175), shot("review-2-done-when.md", "grant-sheet-1280.png", 140),
      shot("review-2-code.md", "audit-log-390.png", 88),
    ];
    const L: [number, RunEventKind, string][] = [
      [41, "step", "iteration 2 verified: 6/10 · next: grant scopes, resume after grant, audit log"], [40, "status", "iteration 3 started from verify-2.md feedback"],
      [38, "tool", "edit server/secrets/store.ts  +84 −12"], [35, "tool", "edit server/secrets/grants.ts  +51"],
      [31, "secret", "needs STRIPE_TEST_KEY (not in preflight) → asked you"], [30, "secret", "STRIPE_TEST_KEY granted for this project · resumed"],
      [23, "tool", "edit skills/factory-secrets/SKILL.md  +38"], [14, "tool-result", "checks.sh: typecheck ok · 212 tests ok"],
      [6, "tool", "edit ui/src/screens/Secrets.tsx  +140 −6"], [1, "verdict", "commit 8c41e2a \"Resume agents after a grant\""],
    ];
    for (const [m, k, text] of L) this.ev(vault, k, text, now - m * MIN);
    vault.log = L.map(([m, , text]) => `- ${new Date(now - m * MIN).toISOString().slice(11, 19)} ${text}`);

    const dnd = this.makeRun("factory", "kanban-dnd", { kind: "task", state: "running", runner: "codex/default/high", step: "02-build.md", started: 12, note: "Building · 14 files changed" }, at);
    for (const [m, k, text] of [[12, "status", "dispatched · worktree factory/kanban-dnd"], [11, "step", "02-spec.md passed"], [9, "tool", "edit src/screens/Board.tsx  +120 −40"], [5, "tool", "edit src/data/board.ts  +88"], [2, "tool-result", "bun test: 9 pass"]] as [number, RunEventKind, string][]) this.ev(dnd, k, text, now - m * MIN);
    dnd.cost = { usd: 0.84, tokens: 410_000 };
    dnd.secrets = [{ name: "GITHUB_TOKEN", scope: "all projects", when: "preflight" }];
    dnd.outputs.set("spec.md", "# Spec\n\n## Summary\n\n- Smallest slice: pointer drag between columns, keyboard moves next\n- Risk: low\n\nDecision: READY\n");
    dnd.outputs.set("spec.md", "# Spec\n\n## Summary\n\n- Pointer-event drag with a floating card\n- Optimistic PATCH, rollback on error\n\n## Steps\n\n1. `board.ts`: pure move logic\n2. `Board.tsx`: drag layer\n");

    const meters = this.makeRun("factory", "usage-meters", { kind: "task", state: "waiting-secrets", runner: "codex/default/medium", step: null, started: 18, note: "Paused before start: waiting on OPENAI_ADMIN_KEY", waiting_on: { secrets: ["OPENAI_ADMIN_KEY"] } }, at);
    this.ev(meters, "secret", "preflight: OPENAI_ADMIN_KEY is missing → asked you", now - 18 * MIN);

    const ag = this.makeRun("factory", "antigravity-adapter", { kind: "task", state: "needs-you", runner: "antigravity/default/high", step: "04-approve.md", started: 95, note: "All steps passed · ready to approve", waiting_on: { human: "approve" }, pr: 44 }, at);
    ag.steps.forEach((s) => { if (s.file !== "04-approve.md") { s.state = "done"; s.verdict = s.kind === "agent" ? "PASS" : null; } });
    ag.outputs.set("review-1.md", "# Review\n\n## Summary\n\n- Adapter matches the harness interface\n- Usage parser handles both quota windows\n\nVerdict: PASS\n");
    ag.cost = { usd: 2.3, tokens: 1_100_000 };
    this.ev(ag, "verdict", "04-review.md: PASS", now - 9 * MIN);
    this.ev(ag, "status", "waiting for your approval · PR #44", now - 9 * MIN);

    this.makeRun("factory", "onboard-projects", { kind: "task", state: "done", runner: "claude-code/opus/high", step: "04-approve.md", started: 300, finished: 120, note: "Merged · PR #41", pr: 41 }, at);
    const ms = this.makeRun("factory", "markdown-steps", { kind: "goal", state: "done", runner: "claude-code/sonnet/high", step: "03-review.md", iteration: 2, checks: [8, 8], started: 60 * 28, finished: 60 * 26, note: "All 8 checks pass · merged", pr: 39 }, at);
    ms.iterations = [{ n: 1, passed: 5, total: 8 }, { n: 2, passed: 8, total: 8 }];

    const rl = this.makeRun("api-server", "rate-limit", { kind: "task", state: "needs-you", runner: "codex/default/high", step: "01-spec.md", started: 6, note: "01-spec.md said NEEDS-INFO", waiting_on: { questions: 2 } }, at);
    const rlSpec = [
      "# Spec",
      "",
      "## Summary",
      "",
      "- Needs two product decisions before scoping the rate-limit middleware",
      "- Existing keys live in `src/auth/keys.ts` with no quota columns yet",
      "",
      "## Verdict",
      "",
      "Decision: NEEDS-INFO",
      "Risk: medium",
      "",
      "## Questions",
      "",
      "1. **How should the limit window be tracked across API replicas?**",
      "   - **In-memory sliding window per process (Recommended)** — zero new infrastructure, matches the single-node deploy today.",
      "   - **Redis token bucket** — exact global counts across replicas, requires adding Redis to local dev and CI.",
      "   - **Postgres counter table** — durable without Redis, adds a write per request.",
      "",
      "2. **What should happen when a key exceeds its limit?**",
      "   - **Return 429 with Retry-After header** — standard HTTP throttling; clients back off cleanly.",
      "   - **Log and warn only (soft limit)** — observe real traffic first without rejecting requests.",
      "",
    ].join("\n");
    rl.outputs.set("spec.md", rlSpec);
    const rlStep = rl.steps.find((s) => s.file === "01-spec.md");
    if (rlStep) { rlStep.output = "spec.md"; rlStep.verdict = "NEEDS-INFO"; rlStep.summary = ["Needs two product decisions before scoping the rate-limit middleware"]; }
    this.ev(rl, "status", "dispatched · worktree factory/rate-limit", now - 6 * MIN);
    this.ev(rl, "verdict", "01-spec.md: NEEDS-INFO", now - 4 * MIN);

    const oc = this.makeRun("mobile-app", "offline-crash", { kind: "goal", state: "running", runner: "antigravity/default/high", host: "devbox", step: "02-build.md", iteration: 1, checks: [2, 5], started: 22, note: "Iteration 1 · 2 of 5 checks pass" }, at);
    const t = this.projects.get("mobile-app")!.tasks.find((x) => x.slug === "offline-crash")!;
    oc.checklist = t.doneWhen.map((text, i) => ({ text, state: i < 2 ? "pass" : i === 2 ? "running" : "pending", note: null }));
    oc.iterations = [{ n: 1, passed: 2, total: 5 }];
    this.ev(oc, "status", "dispatched on devbox · ssh", now - 22 * MIN);
    this.ev(oc, "tool", "edit src/links/open.ts  +22 −3", now - 15 * MIN);

    const pc = this.makeRun("marketing-site", "pricing-page-copy", { kind: "task", state: "needs-you", runner: "claude-code/sonnet/medium", step: "04-approve.md", started: 200, note: "Review comment from ana-l · changes requested", waiting_on: { human: "approve" }, pr: 9 }, at);
    pc.steps.forEach((s) => { if (s.file !== "04-approve.md") s.state = "done"; });
  }

  private seedSecrets(at: (m: number) => string) {
    const S = (name: string, grants: string[], note: string, lastMin: number | null, by: string | null, expires: string | null = null) =>
      this.secrets.set(name, { name, grants, note, expires_at: expires, created_at: at(60 * 24 * 20), updated_at: at(60 * 24 * 3), last_read_at: lastMin == null ? null : at(lastMin), last_read_by: by, hasValue: true, value: "•" });
    S("GITHUB_TOKEN", ["*"], "push, PRs, inbox sync", 2, "Claude Code · factory");
    S("DEVBOX_SSH_KEY", ["factory", "mobile-app"], "remote host runner", 10, "host check · devbox");
    S("STRIPE_TEST_KEY", ["factory"], "test mode only", 31, "Claude Code · factory", new Date(this.now() + 6 * 24 * 60 * MIN).toISOString());
    S("SENTRY_AUTH_TOKEN", ["factory", "api-server"], "verify: no new errors", 60, "Codex · api-server");
    S("VAULT_TEST_KEY", ["factory"], "", 41, "Claude Code · factory");
    S("EXPO_TOKEN", ["mobile-app"], "mobile builds", 60 * 48, "Antigravity · mobile-app");
    S("POSTHOG_KEY", ["*"], "never read", null, null, at(60 * 24));
    const meters = [...this.runs.values()].find((r) => r.sum.task === "usage-meters")!;
    this.requests.push({
      id: "req-openai-admin", name: "OPENAI_ADMIN_KEY", project: "factory", run: meters.sum.id, task: "usage-meters", harness: "codex",
      why: "Read organization usage so the Codex meter shows real limits. Read only.", state: "open", exists: false, created_at: at(18), resolved_at: null,
    });
    this.audit = [
      { at: at(2), name: "GITHUB_TOKEN", by: "Claude Code · secrets-vault · build" },
      { at: at(31), name: "STRIPE_TEST_KEY", by: "Claude Code · secrets-vault · granted by you" },
      { at: at(50), name: "SENTRY_AUTH_TOKEN", by: "Codex · api-server · verify" },
      { at: at(72), name: "DEVBOX_SSH_KEY", by: "host check · devbox" },
    ];
  }

  private seedInbox(at: (m: number) => string) {
    const I = (o: Partial<InboxItem> & Pick<InboxItem, "id" | "kind" | "repo" | "ref" | "author" | "title" | "thread">, min: number) => {
      const first = o.thread[0];
      this.inbox.push({
        url: `https://github.com/${o.repo}/${o.ref.startsWith("PR") ? "pull" : "issues"}/${o.ref.replace(/\D/g, "")}`,
        excerpt: first?.text.slice(0, 80) ?? "", body: first?.text ?? "", unread: false, done: false, project: null, task: null, run: null, updated_at: at(min), ...o,
      });
    };
    I({ id: "gh-1001", kind: "review", repo: "acme/factory", ref: "PR #44", author: "mira-k", title: "Provider adapter: Antigravity", unread: true, project: "factory", task: "antigravity-adapter",
      run: [...this.runs.values()].find((r) => r.sum.task === "antigravity-adapter")!.sum.id,
      thread: [
        { author: "mira-k", what: "requested changes", at: at(4), file: "server/harness/antigravity.ts:88", text: "The usage parser assumes one quota window. Antigravity reports a daily and a per-minute limit; show both or the meter lies near the reset." },
        { author: "mira-k", what: "commented", at: at(3), file: "skills/factory-run/SKILL.md:12", text: "Name the harness flag for reasoning here, the codex one differs." },
      ] }, 4);
    I({ id: "gh-1002", kind: "comment", repo: "acme/api-server", ref: "#88", author: "devon", title: "Rate limit per API key", unread: true, project: "api-server", task: "rate-limit",
      run: [...this.runs.values()].find((r) => r.sum.task === "rate-limit")!.sum.id,
      thread: [{ author: "devon", what: "commented", at: at(22), file: null, text: "Can we reuse the redis bucket from auth? Saves a dependency." }] }, 22);
    I({ id: "gh-1003", kind: "issue", repo: "acme/mobile-app", ref: "#213", author: "sam-r", title: "Crash when rotating on the share sheet", unread: true, project: "mobile-app",
      thread: [{ author: "sam-r", what: "opened", at: at(60), file: null, text: "Steps to reproduce: open a shared link, rotate the phone while the share sheet is up, app closes. iOS 26." }] }, 60);
    I({ id: "gh-1004", kind: "approved", repo: "acme/factory", ref: "PR #41", author: "mira-k", title: "Onboard projects from the app", project: "factory", task: "onboard-projects",
      thread: [{ author: "mira-k", what: "approved", at: at(120), file: null, text: "LGTM, nice preview of the files it writes." }] }, 120);
    I({ id: "gh-1005", kind: "mention", repo: "acme/docs", ref: "#14", author: "devon", title: "Docs: secrets section", unread: true,
      thread: [{ author: "devon", what: "mentioned you", at: at(180), file: null, text: "@me can the factory write this once the vault lands?" }] }, 180);
    I({ id: "gh-1006", kind: "comment", repo: "acme/marketing-site", ref: "PR #9", author: "ana-l", title: "Pricing page copy", project: "marketing-site", task: "pricing-page-copy",
      run: [...this.runs.values()].find((r) => r.sum.task === "pricing-page-copy")!.sum.id,
      thread: [{ author: "ana-l", what: "commented", at: at(60 * 20), file: "src/pages/pricing.astro:31", text: "Second paragraph reads long on mobile." }] }, 60 * 20);
    I({ id: "gh-1007", kind: "ci", repo: "acme/api-server", ref: "PR #86", author: "github-actions", title: "CI failed on main: lint", project: "api-server",
      thread: [{ author: "github-actions", what: "failed", at: at(60 * 30), file: null, text: "lint: 2 errors in src/routes/keys.ts (no-unused-vars)." }] }, 60 * 30);
  }

  private seedUsage(now: number): UsageReport {
    const iso = (m: number) => new Date(now + m * MIN).toISOString();
    const W = (label: string, usedPercent: number, resetsIn: number | null, detail: string | null = null) => ({ label, usedPercent, resetsAt: resetsIn == null ? null : iso(resetsIn), detail });
    const H = (harness: HarnessId, plan: string, windows: HarnessUsage["windows"]): HarnessUsage => ({
      harness, label: HARNESS_LABELS[harness], plan, available: true, reason: null, windows, running: 0, defaultFor: 0, fetched_at: new Date(now - MIN).toISOString(),
    });
    return {
      harnesses: [
        H("claude-code", "Max plan", [W("5-hour session", 62, 108), W("Weekly, all models", 41, 60 * 24 * 3 + 200), W("Weekly, opus", 55, 60 * 24 * 3 + 200)]),
        H("codex", "Pro plan", [W("5-hour session", 18, 185), W("Weekly", 33, 60 * 24 * 5)]),
        H("antigravity", "Individual", [W("Daily quota", 87, 500), W("Requests per minute", 12, null, "rolling")]),
      ],
      byProject: [
        { project: "factory", runs: 14, tokens: { "claude-code": 5_400_000, codex: 3_000_000, antigravity: 400_000 } },
        { project: "mobile-app", runs: 6, tokens: { "claude-code": 1_000_000, codex: 800_000, antigravity: 1_800_000 } },
        { project: "api-server", runs: 5, tokens: { "claude-code": 2_000_000, codex: 600_000 } },
        { project: "marketing-site", runs: 3, tokens: { "claude-code": 800_000 } },
      ],
    };
  }

  // ---------- views ----------

  stepsOf(project: string): Step[] {
    const p = this.req(project);
    return [...p.files.keys()].filter((k) => /^steps\/[^/]+\.md$/.test(k)).sort().map((k) => stepFromFile(k.slice(6), p.files.get(k)!));
  }

  private req(slug: string): MProject {
    const p = this.projects.get(slug);
    if (!p) throw new MockHttpError(404, `No project "${slug}"`);
    return p;
  }

  private projectView(p: MProject): Project {
    const tasks = Object.fromEntries(TASK_STATUSES.map((s) => [s, p.tasks.filter((t) => t.status === s).length])) as Record<TaskStatus, number>;
    const runs = [...this.runs.values()].filter((r) => r.sum.project === p.meta.slug);
    return {
      ...p.meta, status: "ok", error: null, settings: { ...p.settings, runner: { ...p.settings.runner }, secrets: [...p.settings.secrets] },
      counts: { tasks, running: runs.filter((r) => r.sum.state === "running").length, needsYou: runs.filter((r) => r.sum.state === "needs-you" || r.sum.state === "waiting-secrets").length },
    };
  }

  private mockSchedule(cron: string, enabled: boolean, lastAt: string | null, last: string | null): Task["schedule"] {
    const next = nextAfter(cron, new Date(lastAt ? Date.parse(lastAt) : this.now()));
    return { cron, enabled, next_at: next?.toISOString() ?? null, last_at: lastAt, last, error: null };
  }

  private taskView(project: string, t: MTask): Task {
    const { runId, ...rest } = t;
    const run = runId ? this.runs.get(runId)?.sum ?? null : null;
    return { ...rest, project, file: `.factory/backlog/${t.slug}.md`, runner: t.runner ? { ...t.runner } : null, secrets: [...t.secrets], doneWhen: [...t.doneWhen], run: run ? structuredClone(run) : null, schedule: t.schedule ? { ...t.schedule } : null };
  }

  private runDetail(r: MRun): RunDetail {
    const files = [...r.outputs.entries()].map(([name, text]) => ({ name, size: text.length, mtime: r.sum.updated_at }));
    let questions: RunDetail["questions"];
    if (r.sum.state === "needs-you" && !r.sum.waiting_on?.human && r.sum.step) {
      const out = r.steps.find((s) => s.file === r.sum.step)?.output;
      const text = out ? r.outputs.get(out) : null;
      if (text) {
        const parsed = parseQuestions(text);
        if (parsed.length) questions = parsed;
      }
    }
    return structuredClone({
      run: r.sum, steps: r.steps, checklist: r.checklist, iterations: r.iterations, secrets: r.secrets, files, screenshots: r.shots, log: r.log,
      ...(questions ? { questions } : {}),
      branch: `factory/${r.sum.task}`, worktree: `${this.projects.get(r.sum.project)?.meta.displayPath}/.factory/worktrees/${r.sum.id}`, cost: r.cost,
    });
  }

  state(): AppState {
    const runs = [...this.runs.values()].map((r) => r.sum);
    return {
      home: "~/.factory",
      projects: [...this.projects.values()].map((p) => this.projectView(p)),
      hosts: structuredClone(this.hosts),
      harnesses: structuredClone(this.harnesses),
      counts: {
        running: runs.filter((r) => r.state === "running").length,
        needsYou: runs.filter((r) => r.state === "needs-you" || r.state === "waiting-secrets").length,
        secretRequests: this.requests.filter((r) => r.state === "open").length,
        inboxUnread: this.inbox.filter((i) => i.unread && !i.done).length,
      },
    };
  }

  private secretView(s: SecretMeta & { value?: string }): SecretMeta {
    const { value: _v, ...rest } = s;
    return { ...rest, grants: [...s.grants], hasValue: !!s.value };
  }

  secretStatus(name: string, project: string): "granted" | "missing" | "ungranted" {
    const s = this.secrets.get(name);
    if (!s || !s.value) return "missing";
    if (s.expires_at && Date.parse(s.expires_at) < this.now()) return "missing";
    return s.grants.includes("*") || s.grants.includes(project) ? "granted" : "ungranted";
  }

  // ---------- mutations ----------

  private renumber(p: MProject, status: TaskStatus) {
    p.tasks.filter((t) => t.status === status).sort((a, b) => a.order - b.order).forEach((t, i) => { t.order = i; });
  }

  patchTask(project: string, slug: string, patch: TaskPatch): Task {
    const p = this.req(project);
    const t = p.tasks.find((x) => x.slug === slug);
    if (!t) throw new MockHttpError(404, `No task "${slug}"`);
    const run = t.runId ? this.runs.get(t.runId) : null;
    if (patch.status && patch.status !== t.status && run && run.sum.state === "running" && (patch.status === "done" || patch.status === "ideas")) {
      throw new MockHttpError(409, `"${t.title}" has a running run. Cancel it before moving the card to ${patch.status}.`);
    }
    if (patch.title !== undefined) {
      // Same rules as the server's nonEmptyTitle.
      if (typeof patch.title !== "string" || !patch.title.trim()) throw new MockHttpError(400, "title: required");
      if (patch.title.length > 300) throw new MockHttpError(400, "title: keep it under 300 characters");
    }
    const from = t.status;
    if (patch.title !== undefined) t.title = patch.title.trim().replace(/\s+/g, " ");
    if (patch.kind !== undefined) t.kind = patch.kind;
    if (patch.runner !== undefined) t.runner = patch.runner;
    if (patch.secrets !== undefined) t.secrets = [...patch.secrets];
    if (patch.body !== undefined) {
      t.body = patch.body;
      t.doneWhen = [...patch.body.matchAll(/^- \[[ x]\] (.+)$/gm)].map((m) => m[1].trim());
    }
    if (patch.schedule !== undefined) {
      if (patch.schedule === null) t.schedule = null;
      else {
        const parsed = parseCron(patch.schedule.cron);
        if (!parsed.ok) throw new MockHttpError(400, `schedule.${parsed.error}`);
        const cron = patch.schedule.cron.trim().split(/\s+/).join(" ");
        const prev = t.schedule;
        const next = nextAfter(cron, new Date(this.now()));
        t.schedule = { cron, enabled: patch.schedule.enabled, next_at: next?.toISOString() ?? null, last_at: prev?.last_at ?? null, last: prev?.last ?? null, error: null };
      }
    }
    if (patch.status !== undefined || patch.order !== undefined) {
      const to = patch.status ?? t.status;
      const col = p.tasks.filter((x) => x.status === to && x !== t).sort((a, b) => a.order - b.order);
      const idx = Math.max(0, Math.min(patch.order ?? col.length, col.length));
      col.splice(idx, 0, t);
      t.status = to;
      col.forEach((x, i) => { x.order = i; });
      if (from !== to) this.renumber(p, from);
    }
    t.updated_at = this.iso();
    this.emit({ type: "task", project, task: slug });
    if (patch.status && patch.status !== from) this.emit({ type: "project", project });
    return this.taskView(project, t);
  }

  createTask(project: string, b: { title?: string; body?: string; kind?: Task["kind"]; status?: TaskStatus; secrets?: string[]; source?: string; sourceUrl?: string; author?: string; doneWhen?: string[] }): Task {
    const p = this.req(project);
    const title = (b.title ?? "").trim();
    if (!title) throw new MockHttpError(400, "A task needs a title");
    let slug = slugify(title);
    for (let i = 2; p.tasks.some((t) => t.slug === slug); i++) slug = `${slugify(title)}-${i}`;
    const status = b.status ?? "backlog";
    const doneWhen = b.doneWhen ?? [...(b.body ?? "").matchAll(/^- \[[ x]\] (.+)$/gm)].map((m) => m[1].trim());
    const t: MTask = {
      slug, title, status, kind: b.kind ?? "task", order: p.tasks.filter((x) => x.status === status).length, runner: null, secrets: b.secrets ?? [],
      source: b.source ?? null, sourceUrl: b.sourceUrl ?? null, author: b.author ?? null, body: b.body ?? "", doneWhen, runId: null, updated_at: this.iso(),
      schedule: null,
    };
    p.tasks.push(t);
    this.emit({ type: "task", project, task: slug });
    this.emit({ type: "project", project });
    return this.taskView(project, t);
  }

  preflight(project: string, req: DispatchRequest): PreflightResult {
    const p = this.req(project);
    const t = p.tasks.find((x) => x.slug === req.task);
    if (!t) throw new MockHttpError(404, `No task "${req.task}"`);
    const kind = req.kind ?? t.kind;
    const seen = new Map<string, PreflightResult["secrets"][number]>();
    const add = (name: string, why: string, source: "project" | "step" | "task" | "agent") => {
      if (!seen.has(name)) seen.set(name, { name, why, source, status: this.secretStatus(name, project) });
    };
    for (const n of p.settings.secrets) add(n, "every run of this project", "project");
    for (const s of this.stepsOf(project)) if (s.when === "always" || s.when === kind) for (const n of s.secrets) add(n, `step ${s.file}`, "step");
    for (const n of t.secrets) add(n, "declared on the task", "task");
    if (p.settings.preflight === "agent" && /sentry|error/i.test(`${t.title} ${t.body}`)) add("SENTRY_AUTH_TOKEN", "verify: no new errors", "agent");
    const secrets = [...seen.values()];
    const ready = secrets.every((s) => s.status === "granted");
    return { secrets, ready, note: p.settings.preflight === "agent" ? "Declared secrets plus a read-only agent pass over the task." : null };
  }

  dispatch(project: string, req: DispatchRequest): RunSummary {
    const p = this.req(project);
    const t = p.tasks.find((x) => x.slug === req.task);
    if (!t) throw new MockHttpError(404, `No task "${req.task}"`);
    const prev = t.runId ? this.runs.get(t.runId) : null;
    if (prev && ACTIVE_RUN_STATES.includes(prev.sum.state)) throw new MockHttpError(409, `"${t.title}" already has an active run`);
    const pf = this.preflight(project, req);
    const missing = pf.secrets.filter((s) => s.status !== "granted").map((s) => s.name);
    const kind = req.kind ?? t.kind;
    if (req.kind && req.kind !== t.kind) t.kind = req.kind;
    const runner = req.runner ?? t.runner ?? p.settings.runner;
    const steps = this.stepsOf(project).filter((s) => s.when === "always" || s.when === kind);
    const run = this.makeRun(project, t.slug, {
      kind, state: missing.length ? "waiting-secrets" : "running", runner: formatRunner(runner), host: req.host ?? p.meta.host,
      step: missing.length ? null : steps[0]?.file ?? null, started: 0,
      checks: kind === "goal" ? [0, t.doneWhen.length + this.verifyItems(project).length] : null,
      note: missing.length ? `Paused before start: waiting on ${missing.join(", ")}` : `Starting ${steps[0]?.name ?? "run"}`,
      waiting_on: missing.length ? { secrets: missing } : null,
    }, (m) => new Date(this.now() - m * MIN).toISOString());
    if (req.maxIterations) run.sum.max_iterations = req.maxIterations;
    run.secrets = pf.secrets.filter((s) => s.status === "granted").map((s) => ({ name: s.name, scope: this.scopeLabel(s.name), when: "preflight" as const }));
    if (kind === "goal") {
      run.checklist = [...t.doneWhen, ...this.verifyItems(project)].map((text) => ({ text, state: "pending" as const, note: null }));
      run.iterations = [];
    }
    run.cost = { usd: 0, tokens: 0 };
    this.ev(run, "status", `dispatched${req.host && req.host !== p.meta.host ? ` on ${req.host}` : ""} · ${formatRunner(runner)}`);
    for (const name of missing) {
      this.ev(run, "secret", `preflight: ${name} is ${this.secretStatus(name, project)} → asked you`);
      if (!this.requests.some((r) => r.state === "open" && r.name === name && r.project === project)) {
        this.requests.unshift({ id: `req-${++this.seq}`, name, project, run: run.sum.id, task: t.slug, harness: runner.harness,
          why: pf.secrets.find((s) => s.name === name)?.why ?? "needed by this run", state: "open", exists: this.secrets.has(name), created_at: this.iso(), resolved_at: null });
      }
    }
    const from = t.status;
    if (t.status !== "doing") {
      const col = p.tasks.filter((x) => x.status === "doing" && x !== t);
      t.status = "doing";
      t.order = col.length;
      this.renumber(p, from);
    }
    t.updated_at = this.iso();
    this.emit({ type: "run", run: run.sum.id, project });
    this.emit({ type: "task", project, task: t.slug });
    this.emit({ type: "project", project });
    if (missing.length) this.emit({ type: "secret" });
    return structuredClone(run.sum);
  }

  verifyItems(project: string): string[] {
    const text = this.req(project).files.get("verify.md") ?? "";
    return [...text.matchAll(/^- \[[ x]\] (.+)$/gm)].map((m) => m[1].trim());
  }

  private scopeLabel(name: string): string {
    const g = this.secrets.get(name)?.grants ?? [];
    return g.includes("*") ? "all projects" : g.join(", ");
  }

  private setRunState(r: MRun, state: RunState, note: string) {
    r.sum.state = state;
    r.sum.note = note;
    r.sum.updated_at = this.iso();
    if (!ACTIVE_RUN_STATES.includes(state)) r.sum.finished_at = this.iso();
    this.layoutSteps(r);
  }

  private moveCard(project: string, slug: string, status: TaskStatus) {
    const p = this.projects.get(project);
    const t = p?.tasks.find((x) => x.slug === slug);
    if (!p || !t || t.status === status) return;
    const from = t.status;
    t.status = status;
    t.order = -1;
    this.renumber(p, status);
    this.renumber(p, from);
    t.updated_at = this.iso();
    this.emit({ type: "task", project, task: slug });
  }

  runAction(id: string, action: string, body: { text?: string; why?: string; note?: string }): RunSummary {
    const r = this.runs.get(id);
    if (!r) throw new MockHttpError(404, `No run "${id}"`);
    const s = r.sum;
    const active = ACTIVE_RUN_STATES.includes(s.state);
    switch (action) {
      case "pause":
        if (s.state !== "running" && s.state !== "queued") throw new MockHttpError(409, "Only a running run can pause");
        this.setRunState(r, "paused", "Paused by you");
        this.ev(r, "status", "paused by you");
        break;
      case "resume":
        if (s.state !== "paused" && s.state !== "needs-you") throw new MockHttpError(409, "Nothing to resume");
        if (s.waiting_on?.secrets?.length) throw new MockHttpError(409, "Grant the secrets first");
        s.waiting_on = null;
        this.setRunState(r, "running", "Resumed");
        this.ev(r, "status", "resumed");
        break;
      case "cancel":
        if (!active) throw new MockHttpError(409, "The run already finished");
        this.setRunState(r, "cancelled", "Cancelled by you");
        s.waiting_on = null;
        this.ev(r, "status", "cancelled by you");
        this.moveCard(s.project, s.task, "backlog");
        break;
      case "approve":
        if (s.state !== "needs-you") throw new MockHttpError(409, "Nothing to approve");
        s.waiting_on = null;
        this.setRunState(r, "done", s.pr ? `Merged · PR #${s.pr.number}` : "Approved and merged");
        if (s.checks) s.checks.passed = s.checks.total;
        this.ev(r, "verdict", `approved by you${body.note ? `: ${body.note}` : ""}`);
        this.moveCard(s.project, s.task, "done");
        break;
      case "reject":
        if (s.state !== "needs-you") throw new MockHttpError(409, "Nothing to reject");
        if (!body.why?.trim()) throw new MockHttpError(400, "Say why");
        s.waiting_on = null;
        s.iteration += 1;
        s.step = this.stepsOf(s.project).find((x) => x.name === "build")?.file ?? s.step;
        this.setRunState(r, "running", `Rejected: ${body.why.trim()} · back to build`);
        this.ev(r, "verdict", `rejected by you: ${body.why.trim()}`);
        this.moveCard(s.project, s.task, "doing");
        break;
      case "message":
        if (!body.text?.trim()) throw new MockHttpError(400, "Empty message");
        r.outputs.set(`feedback-${[...r.outputs.keys()].filter((k) => k.startsWith("feedback-")).length + 1}.md`, `# Feedback from you\n\n${body.text.trim()}\n`);
        this.ev(r, "text", `you: ${body.text.trim()}`);
        if (s.state === "paused" || (s.state === "needs-you" && !s.waiting_on?.secrets?.length)) { s.waiting_on = null; this.setRunState(r, "running", "Resumed with your message"); }
        break;
      default:
        throw new MockHttpError(404, `Unknown action "${action}"`);
    }
    this.emit({ type: "run", run: id, project: s.project });
    this.emit({ type: "run-event", run: id, event: r.events[r.events.length - 1] });
    this.emit({ type: "project", project: s.project });
    return structuredClone(s);
  }

  upsertSecret(name: string, b: { value?: string; grants?: string[]; note?: string; expires_at?: string | null }, create: boolean): SecretMeta {
    const n = name.trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(n)) throw new MockHttpError(400, "Names are UPPER_SNAKE_CASE, like GITHUB_TOKEN");
    const cur = this.secrets.get(n);
    if (!cur && !create) throw new MockHttpError(404, `No secret "${n}"`);
    const s = cur ?? { name: n, grants: [], note: "", expires_at: null, created_at: this.iso(), updated_at: this.iso(), last_read_at: null, last_read_by: null, hasValue: false };
    if (b.value !== undefined && b.value !== "") s.value = b.value;
    if (b.grants) s.grants = [...new Set(b.grants)];
    if (b.note !== undefined) s.note = b.note;
    if (b.expires_at !== undefined) s.expires_at = b.expires_at;
    s.updated_at = this.iso();
    s.hasValue = !!s.value;
    this.secrets.set(n, s);
    this.wakeWaitingRuns();
    this.emit({ type: "secret", name: n });
    return this.secretView(s);
  }

  /** Runs in waiting-secrets whose secrets are now all granted start running. */
  private wakeWaitingRuns() {
    for (const r of this.runs.values()) {
      if (r.sum.state !== "waiting-secrets") continue;
      const names = r.sum.waiting_on?.secrets ?? [];
      if (names.some((n) => this.secretStatus(n, r.sum.project) !== "granted")) continue;
      for (const q of this.requests) if (q.state === "open" && q.project === r.sum.project && names.includes(q.name)) { q.state = "granted"; q.resolved_at = this.iso(); }
      r.sum.waiting_on = null;
      const first = this.stepsOf(r.sum.project).filter((s) => s.when === "always" || s.when === r.sum.kind)[0];
      if (!r.sum.step) r.sum.step = first?.file ?? null;
      for (const n of names) r.secrets.push({ name: n, scope: this.scopeLabel(n), when: r.events.length > 2 ? "mid-run" : "preflight" });
      this.setRunState(r, "running", `Granted ${names.join(", ")} · started`);
      this.ev(r, "secret", `${names.join(", ")} granted · resumed`);
      this.emit({ type: "run", run: r.sum.id, project: r.sum.project });
      this.emit({ type: "task", project: r.sum.project, task: r.sum.task });
    }
  }

  grant(id: string, b: { value?: string; grants?: string[] }): SecretRequest {
    const q = this.requests.find((r) => r.id === id);
    if (!q) throw new MockHttpError(404, `No request "${id}"`);
    if (q.state !== "open") throw new MockHttpError(409, "This request is closed");
    if (!b.grants?.length) throw new MockHttpError(400, "Pick who gets it");
    const cur = this.secrets.get(q.name);
    if (!cur?.value && !b.value) throw new MockHttpError(400, "Paste the value");
    q.state = "granted";
    q.resolved_at = this.iso();
    this.upsertSecret(q.name, { value: b.value, grants: [...new Set([...(cur?.grants ?? []), ...b.grants])] }, true);
    this.emit({ type: "secret", request: id });
    return { ...q };
  }

  deny(id: string): SecretRequest {
    const q = this.requests.find((r) => r.id === id);
    if (!q) throw new MockHttpError(404, `No request "${id}"`);
    q.state = "denied";
    q.resolved_at = this.iso();
    const r = q.run ? this.runs.get(q.run) : null;
    if (r && r.sum.state === "waiting-secrets") {
      r.sum.waiting_on = { human: `decide without ${q.name}` };
      this.setRunState(r, "needs-you", `${q.name} denied · decide how to go on`);
      this.ev(r, "secret", `${q.name} denied by you`);
      this.emit({ type: "run", run: r.sum.id, project: r.sum.project });
    }
    this.emit({ type: "secret", request: id });
    return { ...q };
  }

  // ---------- simulation ----------

  /** Advances every running run a little: log lines, then checks and steps. */
  tick() {
    for (const r of this.runs.values()) {
      if (r.sum.state !== "running") continue;
      r.tick++;
      const [kind, text] = SIM_LINES[(r.tick + r.events.length) % SIM_LINES.length];
      const e = this.ev(r, kind, text);
      r.sum.updated_at = e.at;
      if (r.cost.tokens != null) r.cost.tokens += 9_000 + (r.tick % 5) * 3_000;
      if (r.cost.usd != null) r.cost.usd = Math.round((r.cost.usd + 0.02) * 100) / 100;
      this.emit({ type: "run-event", run: r.sum.id, event: e });
      if (r.sum.kind === "goal" && r.sum.checks && r.tick % 9 === 0) this.advanceCheck(r);
      else if (r.sum.kind === "task" && r.tick % 11 === 0) this.advanceStep(r);
    }
  }

  private advanceCheck(r: MRun) {
    const c = r.sum.checks!;
    const next = r.checklist.find((x) => x.state !== "pass");
    if (next) { next.state = "pass"; next.note = null; }
    c.passed = Math.min(c.total, c.passed + 1);
    const after = r.checklist.find((x) => x.state !== "pass");
    if (after) after.state = "running";
    const cur = r.iterations.find((x) => x.n === r.sum.iteration);
    if (cur) cur.passed = c.passed; else r.iterations.push({ n: r.sum.iteration, passed: c.passed, total: c.total });
    this.ev(r, "verdict", `check passed: ${next?.text ?? "goal check"} (${c.passed}/${c.total})`);
    if (c.passed >= c.total) {
      r.sum.waiting_on = { human: "approve" };
      r.sum.step = this.stepsOf(r.sum.project).find((s) => s.kind === "human")?.file ?? r.sum.step;
      this.setRunState(r, "needs-you", `All ${c.total} checks pass · ready to approve`);
      this.moveCard(r.sum.project, r.sum.task, "review");
    } else {
      r.sum.note = `Iteration ${r.sum.iteration} · ${c.passed} of ${c.total} checks pass`;
    }
    this.emit({ type: "run", run: r.sum.id, project: r.sum.project });
    this.emit({ type: "task", project: r.sum.project, task: r.sum.task });
  }

  private advanceStep(r: MRun) {
    const steps = this.stepsOf(r.sum.project).filter((s) => s.when === "always" || s.when === r.sum.kind);
    const i = steps.findIndex((s) => s.file === r.sum.step);
    const done = steps[i];
    const next = steps[i + 1];
    if (done?.writes) r.outputs.set(done.writes.replace("{iteration}", String(r.sum.iteration)), `# ${done.name}\n\n## Summary\n\n- ${done.role} finished\n\nVerdict: ${done.verdict[0] ?? "PASS"}\n`);
    this.ev(r, "step", `${done?.file ?? "step"}: ${done?.verdict[0] ?? "done"}`);
    if (!next || next.kind === "human") {
      r.sum.step = next?.file ?? r.sum.step;
      r.sum.waiting_on = { human: "approve" };
      this.setRunState(r, "needs-you", "All steps passed · ready to approve");
      this.moveCard(r.sum.project, r.sum.task, "review");
    } else {
      r.sum.step = next.file;
      r.sum.note = `${next.name[0].toUpperCase()}${next.name.slice(1)} · ${next.role}`;
      this.layoutSteps(r);
    }
    this.emit({ type: "run", run: r.sum.id, project: r.sum.project });
    this.emit({ type: "task", project: r.sum.project, task: r.sum.task });
  }

  // ---------- HTTP surface ----------

  /** One API call, as the server would answer it. Throws MockHttpError for 4xx. */
  handle(method: string, rawPath: string, body: unknown = {}): unknown {
    const url = new URL(rawPath, "http://mock");
    const seg = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const q = url.searchParams;
    const b = (body ?? {}) as Record<string, unknown>;
    const M = method.toUpperCase();
    if (seg[0] !== "api") throw new MockHttpError(404, "Not found");
    const [, a, x, y, z] = seg;
    const is = (m: string, n: number) => M === m && seg.length === n;

    if (a === "state" && is("GET", 2)) return this.state();

    if (a === "hosts") {
      if (is("GET", 2)) return structuredClone(this.hosts);
      if (is("POST", 2)) {
        const name = String(b.name ?? "").trim();
        if (!name || this.hosts.some((h) => h.name === name)) throw new MockHttpError(400, "Pick a new host name");
        const h: Host = { name, kind: "ssh", ssh: String(b.ssh ?? ""), port: Number(b.port ?? 22), label: String(b.label ?? name), status: "unknown", harnesses: {}, checked_at: null };
        this.hosts.push(h);
        this.emit({ type: "host", host: name });
        return structuredClone(h);
      }
      const h = this.hosts.find((h) => h.name === x);
      if (!h) throw new MockHttpError(404, `No host "${x}"`);
      if (is("POST", 4) && y === "check") {
        h.status = "ok"; h.checked_at = this.iso();
        h.harnesses = { "claude-code": { installed: true }, codex: { installed: true }, antigravity: { installed: false } };
        this.emit({ type: "host", host: h.name });
        return structuredClone(h);
      }
      if (is("PATCH", 3)) { Object.assign(h, b, { name: h.name }); return structuredClone(h); }
      if (is("DELETE", 3)) { this.hosts.splice(this.hosts.indexOf(h), 1); return { ok: true }; }
    }

    if (a === "projects") {
      if (is("GET", 2)) return [...this.projects.values()].map((p) => this.projectView(p));
      if (is("POST", 3) && x === "inspect") return this.inspect(String(b.host ?? "local"), String(b.path ?? ""));
      if (is("POST", 2)) return this.onboard(b as unknown as OnboardRequest);
      const p = this.req(x);
      if (is("GET", 3)) return this.projectView(p);
      if (is("PATCH", 3)) { if (typeof b.name === "string" && b.name.trim()) p.meta.name = b.name.trim(); this.emit({ type: "project", project: x }); return this.projectView(p); }
      if (is("DELETE", 3)) { this.projects.delete(x); this.emit({ type: "project", project: x }); return { ok: true }; }
      if (y === "settings" && is("GET", 4)) return structuredClone(p.settings);
      if (y === "settings" && is("PUT", 4)) {
        p.settings = { ...p.settings, ...(b as Partial<ProjectSettings>) };
        p.files.set("project.md", projectMd(p.settings));
        this.emit({ type: "project", project: x });
        return structuredClone(p.settings);
      }
      if (y === "files" && seg.length === 4) {
        const rel = (q.get("path") ?? "").replace(/^\.factory\//, "");
        if (!/^[\w./-]+\.md$/.test(rel) || rel.includes("..")) throw new MockHttpError(400, "Only .factory/*.md files");
        if (M === "GET") {
          const text = p.files.get(rel);
          if (text == null) throw new MockHttpError(404, `No file .factory/${rel}`);
          return { path: `.factory/${rel}`, text };
        }
        if (M === "PUT") {
          if (typeof b.text !== "string") throw new MockHttpError(400, "Send {text}");
          p.files.set(rel, b.text);
          if (rel === "project.md") {
            const fm = frontMatter(b.text).data;
            const runner = parseRunner(String(fm.runner ?? ""));
            if (runner) p.settings.runner = runner;
          }
          this.emit({ type: "project", project: x });
          return { path: `.factory/${rel}`, text: b.text };
        }
      }
      if (y === "steps" && is("GET", 4)) return this.stepsOf(x);
      if (y === "backlog" && (is("GET", 4) || (is("POST", 5) && z === "sync"))) {
        const synced = M === "POST" || p.settings.backlog === "github";
        return {
          project: x, source: p.settings.backlog, repo: p.meta.repo, label: p.settings.backlog_label, syncing: false,
          last_sync_at: synced ? this.iso() : null, last: synced ? { added: 0, updated: 0, closed: 0, published: 0 } : null, error: null,
        };
      }
      if (y === "tasks") {
        if (is("GET", 4)) return p.tasks.map((t) => this.taskView(x, t));
        if (is("POST", 4)) return this.createTask(x, b);
        if (is("PATCH", 5)) return this.patchTask(x, z, b as TaskPatch);
        if (is("DELETE", 5)) {
          const i = p.tasks.findIndex((t) => t.slug === z);
          if (i < 0) throw new MockHttpError(404, `No task "${z}"`);
          const [t] = p.tasks.splice(i, 1);
          this.renumber(p, t.status);
          this.emit({ type: "task", project: x, task: z });
          return { ok: true };
        }
      }
      if (y === "dispatch" && is("POST", 4)) return this.dispatch(x, b as unknown as DispatchRequest);
      if (y === "preflight" && is("POST", 4)) return this.preflight(x, b as unknown as DispatchRequest);
    }

    if (a === "runs") {
      if (is("GET", 2)) {
        const proj = q.get("project");
        const st = q.get("state");
        return [...this.runs.values()].map((r) => r.sum)
          .filter((r) => (!proj || r.project === proj) && (!st || (st === "active" ? ACTIVE_RUN_STATES.includes(r.state) : st.split(",").includes(r.state))))
          .sort((m, n) => n.updated_at.localeCompare(m.updated_at)).map((r) => structuredClone(r));
      }
      const r = this.runs.get(x);
      if (!r) throw new MockHttpError(404, `No run "${x}"`);
      if (is("GET", 3)) return this.runDetail(r);
      if (y === "events" && is("GET", 4)) { const after = Number(q.get("after") ?? 0); return structuredClone(r.events.filter((e) => e.seq > after)); }
      if (y === "files" && is("GET", 5)) {
        const text = r.outputs.get(z);
        if (text == null) throw new MockHttpError(404, `No file ${z}`);
        return { name: z, text };
      }
      if (is("POST", 4)) return this.runAction(x, y, b as { text?: string; why?: string; note?: string });
    }

    if (a === "secrets") {
      if (is("GET", 2)) return [...this.secrets.values()].map((s) => this.secretView(s)).sort((m, n) => m.name.localeCompare(n.name));
      if (is("POST", 2)) {
        if (this.secrets.has(String(b.name ?? "").trim())) throw new MockHttpError(409, `${b.name} already exists`);
        return this.upsertSecret(String(b.name ?? ""), b as { value?: string; grants?: string[]; note?: string }, true);
      }
      if (x === "audit" && is("GET", 3)) return structuredClone(this.audit);
      if (x === "requests") {
        if (is("GET", 3)) return structuredClone(this.requests.filter((r) => !q.get("state") || r.state === q.get("state")));
        if (is("POST", 5) && z === "grant") return this.grant(y, b as { value?: string; grants?: string[] });
        if (is("POST", 5) && z === "deny") return this.deny(y);
      }
      if (is("PATCH", 3)) return this.upsertSecret(x, b as { value?: string; grants?: string[]; note?: string }, false);
      if (is("DELETE", 3)) {
        if (!this.secrets.delete(x)) throw new MockHttpError(404, `No secret "${x}"`);
        this.emit({ type: "secret", name: x });
        return { ok: true };
      }
    }

    if (a === "inbox") {
      if (is("GET", 2)) return structuredClone(this.inbox);
      if (is("POST", 3) && x === "sync") { this.emit({ type: "inbox" }); return { added: 0, updated: this.inbox.length, error: null }; }
      const it = this.inbox.find((i) => i.id === x);
      if (!it) throw new MockHttpError(404, `No item "${x}"`);
      if (is("POST", 4)) {
        if (y === "read") it.unread = false;
        else if (y === "done") { it.done = true; it.unread = false; }
        else if (y === "task") {
          const project = String(b.project ?? it.project ?? "");
          if (!this.projects.has(project)) throw new MockHttpError(400, "Pick a project for the task");
          const t = this.createTask(project, { title: it.title, body: `${it.body}\n\nFrom ${it.repo} ${it.ref} by ${it.author}.`, source: it.ref.replace(/^PR /, "PR ").replace(/^#/, "gh#"), sourceUrl: it.url, author: it.author, status: "backlog" });
          it.project = project; it.task = t.slug; it.unread = false;
          this.emit({ type: "inbox", id: x });
          return t;
        } else if (y === "send") {
          if (!it.run) throw new MockHttpError(409, "No run is linked to this item");
          it.unread = false;
          const s = this.runAction(it.run, "message", { text: it.thread.map((m) => `${m.author}${m.file ? ` on ${m.file}` : ""}: ${m.text}`).join("\n\n") });
          this.emit({ type: "inbox", id: x });
          return s;
        } else throw new MockHttpError(404, `Unknown action "${y}"`);
        this.emit({ type: "inbox", id: x });
        return structuredClone(it);
      }
    }

    if (a === "dictation") {
      // Mock mode records for real but answers with a fixed sentence: there is no whisper model behind it.
      if (is("GET", 2)) return { available: true, reason: null, model: "ggml-large-v3-turbo-q5_0.bin", modelBytes: 574_041_195 };
      if (is("POST", 2)) {
        if (typeof b.audio !== "string" || !b.audio) throw new MockHttpError(400, "audio (base64 WAV) is required");
        return { text: "Stream the run log to the devbox over ssh.", language: "en", ms: 900 };
      }
    }

    if (a === "usage") {
      if (is("GET", 2) || (is("POST", 3) && x === "refresh")) {
        const runs = [...this.runs.values()].map((r) => r.sum).filter((r) => r.state === "running");
        for (const h of this.usage.harnesses) {
          h.running = runs.filter((r) => r.runner.harness === h.harness).length;
          h.defaultFor = [...this.projects.values()].filter((p) => p.settings.runner.harness === h.harness).length;
          if (M === "POST") h.fetched_at = this.iso();
        }
        if (M === "POST") this.emit({ type: "usage" });
        return structuredClone(this.usage);
      }
    }

    throw new MockHttpError(404, `Not found: ${M} ${url.pathname}`);
  }

  inspect(host: string, path: string): InspectResult {
    const p = path.trim();
    const exists = !!p && !/missing|nope/i.test(p);
    const name = p.replace(/\/+$/, "").split("/").pop() || "project";
    const isGitRepo = exists && !/not-git/i.test(p);
    const problems: string[] = [];
    if (!p) problems.push("Enter a folder path");
    else if (!exists) problems.push(`No folder at ${p} on ${host}`);
    else if (!isGitRepo) problems.push("Not a git repo. Run `git init` there first.");
    if ([...this.projects.values()].some((x) => x.meta.displayPath === p && x.meta.host === host)) problems.push("This folder is already a project");
    return {
      host, path: p, exists, isGitRepo, defaultBranch: isGitRepo ? "main" : null, repo: isGitRepo ? `acme/${name}` : null, hasFactoryFolder: false,
      suggestedName: name, suggestedChecks: isGitRepo ? ["npm test", "npm run lint", "npm run typecheck"] : [],
      harnesses: host === "local" ? { "claude-code": true, codex: true, antigravity: false } : { "claude-code": true, codex: true, antigravity: true },
      willWrite: ONBOARD_FILES, problems,
    };
  }

  onboard(req: OnboardRequest): Project {
    const ins = this.inspect(req.host, req.path);
    if (ins.problems.length) throw new MockHttpError(400, ins.problems[0]);
    const name = (req.name ?? ins.suggestedName).trim() || ins.suggestedName;
    let slug = slugify(name);
    for (let i = 2; this.projects.has(slug); i++) slug = `${slugify(name)}-${i}`;
    const settings: ProjectSettings = {
      runner: parseRunner("claude-code/opus/high")!, merge: "pr", base_branch: ins.defaultBranch ?? "main", max_iterations: 4, goal_max_iterations: 8, preflight: "agent", secrets: [],
      backlog: "local", backlog_label: "factory",
      ...req.settings,
    };
    this.addProject(slug, name, req.host, req.path, ins.repo, settings, this.iso(), req.checks?.length ? req.checks : ins.suggestedChecks);
    this.emit({ type: "project", project: slug });
    return this.projectView(this.projects.get(slug)!);
  }
}

// ---------- transport ----------

/**
 * The API client's transport in mock mode: a little latency, cloned answers, ApiError for 4xx,
 * and a simulation tick while anything listens to events.
 */
export function createMockTransport(backend = new MockBackend(), opts: { latency?: [number, number]; tickMs?: number } = {}): Transport {
  const [lo, hi] = opts.latency ?? [60, 180];
  let timer: ReturnType<typeof setInterval> | undefined;
  let subs = 0;
  if (typeof window !== "undefined") (window as unknown as { __factoryMock?: MockBackend }).__factoryMock = backend;
  return {
    async request(method, path, body) {
      await new Promise((r) => setTimeout(r, lo + Math.random() * (hi - lo)));
      try {
        return structuredClone(backend.handle(method, path, body ?? {}));
      } catch (e) {
        if (e instanceof MockHttpError) throw new ApiError(e.status, e.message);
        throw e;
      }
    },
    events(onEvent, status) {
      const off = backend.on((ev) => setTimeout(() => onEvent(structuredClone(ev)), 0));
      subs++;
      timer ??= setInterval(() => backend.tick(), opts.tickMs ?? 1_800);
      setTimeout(() => status(true), 0);
      return () => {
        off();
        if (--subs === 0) { clearInterval(timer); timer = undefined; }
      };
    },
  };
}
