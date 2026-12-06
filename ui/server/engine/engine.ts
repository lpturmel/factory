// EngineService: preflight, a worktree per run, the step loop (verdicts, on_fail loops, goal loop),
// human steps, mid-run secrets, merge, and run control. Runs live in $FACTORY_HOME/runs (see store.ts).
//
// Every run is driven by one async `drive` loop in this process. The loop re-reads run.md before each
// unit of work, so control calls (pause, cancel, message, approve) only change run.md, kill the harness
// process if one is running, and let the loop (or the scheduler) pick it up.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  CheckItem, DispatchRequest, HarnessId, PreflightResult, Project, ProjectSettings, Runner, RunDetail, RunEvent,
  RunEventKind, RunState, RunStepStatus, RunSummary, Step, Task, TaskStatus,
} from "../../src/shared/model.ts";
import { ACTIVE_RUN_STATES, EFFORTS, formatRunner, HARNESS_IDS, linkedIssue, parseRunner, screenshotStem } from "../../src/shared/model.ts";
import { parseQuestions } from "../../src/shared/questions.ts";
import { badRequest, conflict, HttpError, notFound } from "../core/http.ts";
import { nowIso, parseMd } from "../core/md.ts";
import { SLUG } from "../core/paths.ts";
import type { EngineService, HarnessEvent, HostConn, Proc, Services, TurnSpec } from "../core/services.ts";
import { abortMerge, addWorktree, commitsAhead, conflictsWith, contentId, editPrBody, findOpenPr, headOf, openDraftPr, pushBranch, resolveBaseRef, mergeLocal, mergePr, removeWorktree } from "./git.ts";
import { buildPrBody, type PrStatus } from "./prbody.ts";
import { parseChecks, parseVerdict, resolveWrites, SAFE_NAME, secretLines, shBlock, summaryBullets, waitingSecrets } from "./parse.ts";
import { laneFile, laneFilePattern, laneTouched, planLanes, sectionBody, type Lane } from "./lanes.ts";
import { buildPrompt, CONFLICT_PROMPT, CONFLICT_STEP, CONFLICT_VERDICTS, isVerifyStep, loadSkill, PREFLIGHT_PROMPT, resumeMessage, withOutputFile } from "./prompt.ts";
import { imageType, insideRun, MAX_SHOT_BYTES, MAX_SHOTS_PER_OUTPUT, RunStore, SHOT_FILE, SHOTS_DIR, summarize, type HistoryEntry, type RunDoc } from "./store.ts";
import { runTurn } from "./turn.ts";

export interface EngineOptions {
  /** Runs in state `running` per project; the rest wait in `queued`. */
  maxActivePerProject?: number;
  turnTimeoutMs?: number;
  preflightTimeoutMs?: number;
  scriptTimeoutMs?: number;
  /** Tries per output file before the run goes to needs-you. */
  maxAttempts?: number;
  /** Fresh sessions tried on a merge conflict with the base before the run goes to needs-you. */
  maxConflictSessions?: number;
  /** Loops back a run out of iterations gets when you resume, message or reject it. */
  resumeIterations?: number;
  /** Time limit of one host repair command (see Host.repair). */
  repairTimeoutMs?: number;
}

export interface Engine extends EngineService {
  /** Resolves once no run is being driven (tests). */
  idle(): Promise<void>;
}

interface Ctx {
  project: Project;
  settings: ProjectSettings;
  steps: Step[];
  task: Task | null;
  conn: HostConn;
  harnessArgs: Partial<Record<HarnessId, string[]>>;
  allowedTools: Partial<Record<HarnessId, string[]>>;
}

type Outcome =
  | { kind: "next" }
  | { kind: "goto"; target: string; why: string }
  | { kind: "retry" }
  | { kind: "stop" };

const TERMINAL: RunState[] = ["done", "failed", "cancelled"];
/** The resume note for secrets a turn now has in its env. */
const nowAvailable = (names: string[]) =>
  `${names.map((n) => `\`${n}\``).join(", ")} ${names.length > 1 ? "are" : "is"} now available as environment variable${names.length > 1 ? "s" : ""} (${names.map((n) => "$" + n).join(", ")}).`;
/** The resume note for secrets a human answered with a message instead of granting. */
const answeredInstead = (names: string[]) => {
  const many = names.length > 1;
  return `This run was waiting for ${names.map((n) => `\`${n}\``).join(", ")}. ${many ? "They were" : "It was"} not granted: the human answered with the message below instead, and ${many ? "those requests are" : "that request is"} closed. Do not wait for ${many ? "them" : "it"}. If you still need a secret (the message may name another one), ask for it with \`factory secret need NAME\`.`;
};
const applies = (step: Step, kind: "task" | "goal") => !step.when || step.when === "always" || step.when === kind;

/** A step that reviews the run's work: it uses the verification skill or its role is reviewer. */
const isReviewStep = (step: Step): boolean => isVerifyStep(step) || step.role === "reviewer";

/** Index of the first review step that applies to this run's kind, or -1 when the pipeline has none. */
export const reviewPoint = (steps: Step[], kind: "task" | "goal"): number =>
  steps.findIndex((x) => applies(x, kind) && isReviewStep(x));

export function createEngine(s: Services, opts: EngineOptions = {}): Engine {
  const store = new RunStore(s.paths.runs);
  const MAX_ACTIVE = opts.maxActivePerProject ?? 2;
  const TURN_TIMEOUT = opts.turnTimeoutMs ?? 2 * 60 * 60_000;
  const PREFLIGHT_TIMEOUT = opts.preflightTimeoutMs ?? 5 * 60_000;
  const SCRIPT_TIMEOUT = opts.scriptTimeoutMs ?? 30 * 60_000;
  const MAX_ATTEMPTS = opts.maxAttempts ?? 2;
  const MAX_CONFLICT_SESSIONS = opts.maxConflictSessions ?? 2;
  const RESUME_ITERATIONS = opts.resumeIterations ?? 3;
  const REPAIR_TIMEOUT = opts.repairTimeoutMs ?? 10 * 60_000;
  const CANCEL_WAIT = 10_000;

  /**
   * You unblocked a run that was out of iterations: room for RESUME_ITERATIONS more loops back. One was not
   * enough: the next failing check spent it, and the run stopped for you again after a single round.
   */
  const regrant = (x: RunDoc) => { if (x.iteration >= x.max_iterations) x.max_iterations = x.iteration + RESUME_ITERATIONS; };

  const driving = new Map<string, Promise<void>>();
  /** Run id → its harness or script processes in flight (several while review lanes run in parallel). */
  const procs = new Map<string, Set<Proc>>();
  const interrupts = new Map<string, "pause" | "cancel" | "message">();
  let stopping = false;
  /** Runs whose secret wait a message is ending: closing their requests must not wake them a second time. */
  const answering = new Set<string>();
  const redactors = new Map<string, (t: string) => string>();
  /** Run id → the secret values runEnv actually put in its env. Memory only, never written anywhere:
   *  a value revoked or expired mid-run is still in the agent's env, so it stays redacted for that run. */
  const injected = new Map<string, Map<string, string>>();
  const tokens = new Map<string, string>();   // run token → run id

  // ---------- small helpers ----------

  const emitRun = (d: RunDoc) => s.bus.emit({ type: "run", run: d.id, project: d.project });

  /** `‹NAME›` for each value, longest first (same as SecretService's redactor). */
  function redactPairs(pairs: [string, string][], text: string): string {
    let out = text;
    for (const [name, value] of pairs.filter(([, v]) => v.length >= 4).sort((a, b) => b[1].length - a[1].length)) {
      if (out.includes(value)) out = out.split(value).join(`‹${name}›`);
    }
    return out;
  }

  /** The project's redactor plus every value injected into this run. */
  const forRun = (id: string, r: (t: string) => string) => (t: string) => redactPairs([...(injected.get(id) ?? [])], r(t));

  /** Every cached redactor and every injected value at once: notes and log lines may quote harness stderr. */
  const redactAll = (t: string) => redactPairs([...injected.values()].flatMap((m) => [...m]), [...redactors.values()].reduce((acc, r) => r(acc), t));

  async function update(id: string, fn: (d: RunDoc) => void, log?: string): Promise<RunDoc> {
    const d = await store.update(id, (x) => { fn(x); if (x.note) x.note = redactAll(x.note); }, log ? redactAll(log) : undefined);
    emitRun(d);
    return d;
  }

  async function mustRead(id: string): Promise<RunDoc> {
    const r = await store.read(id);
    if (!r) throw notFound(`no run ${id}`);
    if (r.doc.token) tokens.set(r.doc.token, r.doc.id);
    return r.doc;
  }

  async function refreshRedactor(project: string): Promise<(t: string) => string> {
    try {
      const fn = await s.secrets.redactor(project);
      redactors.set(project, fn);
      return fn;
    } catch { return redactors.get(project) ?? ((t) => t); }
  }

  function redactDeep(v: unknown, r: (t: string) => string): unknown {
    if (typeof v === "string") return r(v);
    if (Array.isArray(v)) return v.map((x) => redactDeep(x, r));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, r)]));
    return v;
  }

  async function event(d: Pick<RunDoc, "id" | "project">, kind: RunEventKind, step: string | null, text: string, data?: Record<string, unknown>): Promise<void> {
    const r = forRun(d.id, redactors.get(d.project) ?? await refreshRedactor(d.project));
    const ev: Omit<RunEvent, "seq"> = { at: nowIso(), kind, step, text: r(text) };
    if (data) ev.data = redactDeep(data, r) as Record<string, unknown>;
    try {
      const full = await store.appendEvent(d.id, ev);
      s.bus.emit({ type: "run-event", run: d.id, event: full });
    } catch (e) { console.error(`[engine] ${d.id}: event:`, e); }
  }

  async function moveCard(project: string, task: string, status: TaskStatus): Promise<void> {
    try { await s.tasks.patch(project, task, { status }); } catch (e) { console.warn(`[engine] move ${project}/${task} → ${status}:`, (e as Error).message); }
  }

  /** Move the card unless it is already there; `from` limits which columns it may be moved out of. */
  async function moveCardIf(project: string, task: string, status: TaskStatus, from?: TaskStatus[]): Promise<void> {
    let cur: TaskStatus | undefined;
    try { cur = (await s.tasks.get(project, task))?.status; } catch (e) {
      console.warn(`[engine] read ${project}/${task}:`, (e as Error).message);
      return;
    }
    if (!cur || cur === status || (from && !from.includes(cur))) return;
    await moveCard(project, task, status);
  }

  /** Step entry: the card sits in review from the pipeline's first review step on, in doing before it. */
  async function syncCard(d: RunDoc, steps: Step[], idx: number): Promise<void> {
    const rp = reviewPoint(steps, d.kind);
    if (rp < 0) return;
    await moveCardIf(d.project, d.task, idx >= rp ? "review" : "doing", ["doing", "review"]);
  }

  async function runDir(id: string): Promise<string> {
    const d = await store.find(id);
    if (!d) throw notFound(`no run ${id}`);
    return d;
  }

  const newId = (project: string) => {
    const t = nowIso();
    return `${project}-${t.slice(0, 10).replace(/-/g, "")}-${t.slice(11, 16).replace(":", "")}-${randomBytes(2).toString("hex")}`;
  };

  /** Per-harness string lists from a settings key, falling back to `.factory/project.md` front matter. Malformed values are ignored. */
  async function perHarnessLists(slug: string, settings: ProjectSettings, key: "harness_args" | "allowed_tools", clean?: (v: string[]) => string[]): Promise<Partial<Record<HarnessId, string[]>>> {
    let raw: unknown = settings[key];
    if (raw === undefined) {
      try { raw = parseMd(await s.projects.readFactoryFile(slug, "project.md")).data[key]; } catch { raw = undefined; }
    }
    const out: Partial<Record<HarnessId, string[]>> = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const id of HARNESS_IDS) {
        const v = (raw as Record<string, unknown>)[id];
        if (Array.isArray(v) && v.every((x) => typeof x === "string")) out[id] = clean ? clean(v as string[]) : (v as string[]);
      }
    }
    return out;
  }

  /** Tool rules are comma-joined into one flag, so entries are trimmed and empty or comma-bearing ones dropped. */
  const cleanTools = (v: string[]) => v.map((t) => t.trim()).filter((t) => t && !t.includes(","));

  async function loadCtx(project: string, task: string, host?: string): Promise<Ctx> {
    const p = await s.projects.require(project);
    const [settings, steps, t] = await Promise.all([s.projects.settings(project), s.projects.steps(project), s.tasks.get(project, task)]);
    const conn = await s.hosts.connect(host ?? p.host);
    return { project: p, settings, steps, task: t, conn,
      harnessArgs: await perHarnessLists(project, settings, "harness_args"),
      allowedTools: await perHarnessLists(project, settings, "allowed_tools", cleanTools) };
  }

  async function taskText(ctx: Ctx, slug: string): Promise<string> {
    try {
      const raw = await s.projects.readFactoryFile(ctx.project.slug, `backlog/${slug}.md`);
      if (raw.trim()) return raw;
    } catch { /* fall back to the card */ }
    return ctx.task ? `# ${ctx.task.title}\n\n${ctx.task.body}` : `# ${slug}`;
  }

  function stepRunner(step: Step, d: RunDoc): Runner {
    if (step.runner !== "inherit" && step.runner) return step.runner;
    return parseRunner(d.runner) ?? { harness: "claude-code", model: "default", effort: "high" };
  }

  function declaredSecrets(ctx: Ctx): { name: string; source: "project" | "step" | "task"; why: string }[] {
    const out: { name: string; source: "project" | "step" | "task"; why: string }[] = [];
    const seen = new Set<string>();
    const add = (name: string, source: "project" | "step" | "task", why: string) => {
      if (seen.has(name)) return;
      seen.add(name);
      out.push({ name, source, why });
    };
    for (const n of ctx.settings.secrets ?? []) add(n, "project", "declared in .factory/project.md");
    for (const st of ctx.steps) for (const n of st.secrets ?? []) add(n, "step", `declared by step ${st.file}`);
    for (const n of ctx.task?.secrets ?? []) add(n, "task", "declared on the task");
    return out;
  }

  /**
   * Secrets the run was granted that the turn's env lacked: the agent asked with `factory secret need`
   * for a secret the project already had (or that was granted while the turn ran), so its request was
   * granted on the spot and the CLI told the agent to stop. No open request is left for
   * `onSecretsChanged` to wait on, so the caller resumes the turn right away; the new spawn's
   * `runEnv` carries every granted request of the run. Only names usable now, so a secret revoked
   * meanwhile cannot resume the turn over and over.
   */
  async function grantedSinceSpawn(d: RunDoc, env: Record<string, string>): Promise<string[]> {
    const granted = (await s.secrets.requests("granted").catch(() => [])).filter((r) => r.run === d.id && !(r.name in env));
    const names = [...new Set(granted.map((r) => r.name))];
    const usable = await Promise.all(names.map(async (n) => (await s.secrets.status(n, d.project).catch(() => "missing")) === "granted"));
    return names.filter((_, i) => usable[i]);
  }

  /** Records `names` as mid-run secrets of `step` and sets the run to resume it (`session`, or its lanes) with them. */
  async function resumeWithSecrets(d: RunDoc, step: string, session: string | null, names: string[]): Promise<void> {
    const msg = resumeMessage("secrets", nowAvailable(names));
    await update(d.id, (x) => {
      x.pending = { step, session, message: msg };
      for (const n of names) if (!x.secrets.some((y) => y.name === n)) x.secrets.push({ name: n, scope: step, when: "mid-run" });
    }, `${step} resumed with secrets already granted: ${names.join(", ")}`);
    await event(d, "secret", step, `secrets already granted, resuming: ${names.join(", ")}`, { names });
  }

  async function runEnv(d: RunDoc, ctx: Ctx, extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const granted = (await s.secrets.requests("granted").catch(() => [])).filter((r) => r.run === d.id).map((r) => r.name);
    const names = [...new Set([...declaredSecrets(ctx).map((x) => x.name), ...d.agent_secrets, ...granted])];
    const values: Record<string, string> = names.length ? await s.secrets.resolve(d.project, names, `run:${d.id}`).catch(() => ({})) : {};
    const mine = injected.get(d.id) ?? new Map<string, string>();
    for (const [k, v] of Object.entries(values)) mine.set(k, v);
    injected.set(d.id, mine);
    const env: Record<string, string> = {
      ...values,
      FACTORY_URL: ctx.conn.serverUrl(s.agentPort),
      FACTORY_RUN_TOKEN: d.token,
      FACTORY_RUN_ID: d.id,
      FACTORY_PROJECT: d.project,
      FACTORY_PROJECT_ROOT: ctx.project.path,
      FACTORY_OUT_DIR: `${d.worktree}/.factory/run`,
      FACTORY_BASE_BRANCH: d.base_branch ?? ctx.settings.base_branch ?? "main",
      FACTORY_BASE_REF: d.base_ref ?? d.base_branch ?? ctx.settings.base_branch ?? "main",
      FACTORY_TASK: d.task,
      FACTORY_TASK_TITLE: d.title,
      ...(d.branch ? { FACTORY_BRANCH: d.branch } : {}),
      ...extra,
    };
    if (ctx.conn.host.kind === "local") env.PATH = `${dirname(s.paths.cli)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
    return env;
  }

  // ---------- scheduling ----------

  let schedChain: Promise<void> = Promise.resolve();
  function schedule(): Promise<void> {
    schedChain = schedChain.catch(() => {}).then(doSchedule).catch((e) => console.error("[engine] schedule:", e));
    return schedChain;
  }

  async function allDocs(project?: string): Promise<RunDoc[]> {
    const out: RunDoc[] = [];
    for (const id of await store.ids(project)) {
      const r = await store.read(id).catch(() => null);
      if (r) { out.push(r.doc); if (r.doc.token) tokens.set(r.doc.token, r.doc.id); }
    }
    return out;
  }

  async function doSchedule(): Promise<void> {
    if (stopping) return;
    const docs = await allDocs();
    const running = new Map<string, number>();
    for (const d of docs) {
      if (d.state !== "running") continue;
      running.set(d.project, (running.get(d.project) ?? 0) + 1);
      if (!driving.has(d.id)) kick(d.id);   // a run left running without a driver (e.g. woken mid-exit)
    }
    const queued = docs.filter((d) => d.state === "queued").sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id));
    for (const d of queued) {
      if (stopping) return;
      const n = running.get(d.project) ?? 0;
      if (n >= MAX_ACTIVE) continue;
      running.set(d.project, n + 1);
      await update(d.id, (x) => { x.state = "running"; if (!x.note || x.note === "queued") x.note = "running"; });
      kick(d.id);
    }
  }

  function kick(id: string): void {
    if (stopping || driving.has(id)) return;
    const p = drive(id)
      .catch(async (e) => {
        console.error(`[engine] ${id}:`, e);
        await update(id, (d) => { d.state = "failed"; d.finished_at = nowIso(); d.note = `engine error: ${(e as Error).message}`.slice(0, 300); d.active = null; }, `engine error: ${(e as Error).message}`).catch(() => {});
      })
      .finally(async () => {
        driving.delete(id);
        const st = (await store.read(id).catch(() => null))?.doc.state;
        if (st && TERMINAL.includes(st)) injected.delete(id);
        void schedule();
      });
    driving.set(id, p);
  }

  /** Make a stopped run want to run again; the scheduler starts it when its project has a free slot. */
  async function wake(id: string, fn: (d: RunDoc) => void, log: string): Promise<RunDoc> {
    const d = await update(id, (x) => { fn(x); x.state = "queued"; x.waiting_on = null; x.finished_at = null; }, log);
    await schedule();
    return (await store.read(id))?.doc ?? d;
  }

  // ---------- the drive loop ----------

  async function drive(id: string): Promise<void> {
    for (;;) {
      const r = await store.read(id);
      if (!r || r.doc.state !== "running") return;
      const d = r.doc;
      let ctx: Ctx;
      try { ctx = await loadCtx(d.project, d.task, d.host); } catch (e) {
        await needsYou(d, `cannot load project: ${(e as Error).message}`);
        return;
      }
      if (d.phase === "preflight") await phasePreflight(d, ctx);
      else if (d.phase === "steps") await phaseSteps(d, ctx);
      else if (d.phase === "merge") await phaseMerge(d, ctx);
      else return;
    }
  }

  async function needsYou(d: RunDoc, note: string, fn?: (x: RunDoc) => void): Promise<void> {
    await update(d.id, (x) => { x.state = "needs-you"; x.note = note.slice(0, 500); x.active = null; fn?.(x); }, `needs you: ${note}`);
    await event(d, "status", d.step, `needs you: ${note}`);
  }

  // ---------- preflight ----------

  async function computePreflight(ctx: Ctx, req: { runner: Runner; taskSlug: string }, agent: boolean, hooks?: { runId: string }): Promise<{ result: PreflightResult; agentNames: string[]; later: { name: string; why: string }[] }> {
    const entries: PreflightResult["secrets"] = [];
    for (const x of declaredSecrets(ctx)) entries.push({ name: x.name, why: x.why, source: x.source, status: "missing" });
    let note: string | null = null;
    const agentNames: string[] = [];
    /** Deploy-time secrets the agent named: the run never needs their values, so it does not wait for them. */
    let later: { name: string; why: string }[] = [];
    if (agent) {
      const spec: TurnSpec = {
        runner: req.runner,
        prompt: PREFLIGHT_PROMPT(await taskText(ctx, req.taskSlug), entries.map((e) => e.name)),
        cwd: ctx.project.path,
        readOnly: true,
        extraArgs: ctx.harnessArgs[req.runner.harness],
        allowedTools: ctx.allowedTools[req.runner.harness],
      };
      let spawned: Proc | null = null;
      try {
        const harness = s.harnesses.get(req.runner.harness);
        const res = await runTurn(ctx.conn, harness, spec, {
          timeoutMs: PREFLIGHT_TIMEOUT,
          onSpawn: (p) => { if (hooks) { spawned = p; track(hooks.runId, p); } },
          onEvent: hooks ? (ev) => onHarnessEvent(hooks.runId, ctx.project.slug, "preflight", req.runner.harness, ev) : undefined,
        });
        if (hooks) untrack(hooks.runId, spawned);
        if (res.code !== 0) note = `preflight agent exited ${res.code}${res.stderr.length ? ": " + res.stderr.slice(-3).join(" ").slice(0, 300) : ""}`;
        const answer = res.texts.join("\n");
        for (const sl of secretLines(answer)) {
          if (entries.some((e) => e.name === sl.name)) continue;
          entries.push({ name: sl.name, why: sl.why || "the preflight agent asked for it", source: "agent", status: "missing" });
          agentNames.push(sl.name);
        }
        later = secretLines(answer, "Later").filter((l) => !entries.some((e) => e.name === l.name));
      } catch (e) {
        note = `preflight agent failed: ${(e as Error).message}`;
      }
    }
    for (const e of entries) e.status = await s.secrets.status(e.name, ctx.project.slug).catch(() => "missing" as const);
    return { result: { secrets: entries, ready: entries.every((e) => e.status === "granted"), note }, agentNames, later };
  }

  async function phasePreflight(d: RunDoc, ctx: Ctx): Promise<void> {
    const runner = parseRunner(d.runner)!;
    const agent = ctx.settings.preflight === "agent" && !d.agent_secrets_checked;
    if (agent) await event(d, "step", "preflight", "preflight: asking the agent which secrets the task needs");
    interrupts.delete(d.id);
    const { result, agentNames, later } = await computePreflight(ctx, { runner, taskSlug: d.task }, agent, { runId: d.id });
    interrupts.delete(d.id);
    const now = await mustRead(d.id);
    if (now.state !== "running") return;   // paused or cancelled during the agent turn
    if (later.length) {
      const list = later.map((l) => `${l.name}${l.why ? ` (${l.why})` : ""}`).join("; ");
      await update(d.id, () => {}, `preflight: not waiting for deploy-time secrets: ${list}`);
      await event(d, "secret", "preflight", `deploy-time secrets, not waited for (set them up before deploying): ${list}`, { names: later.map((l) => l.name) });
    }
    const missing = result.secrets.filter((x) => x.status !== "granted");
    await update(d.id, (x) => {
      x.agent_secrets_checked = true;
      x.agent_secrets = [...new Set([...x.agent_secrets, ...agentNames])];
      for (const e of result.secrets) if (!x.secrets.some((y) => y.name === e.name)) x.secrets.push({ name: e.name, scope: e.source, when: "preflight" });
    }, result.note ?? undefined);
    if (missing.length) {
      for (const m of missing) {
        try { await s.secrets.request({ name: m.name, project: d.project, run: d.id, task: d.task, harness: runner.harness, why: m.why }); } catch (e) {
          console.warn(`[engine] ${d.id}: secret request ${m.name}:`, (e as Error).message);
        }
      }
      const names = missing.map((m) => m.name);
      await update(d.id, (x) => { x.state = "waiting-secrets"; x.waiting_on = { secrets: names }; x.note = `waiting for secrets: ${names.join(", ")}`; }, `waiting for secrets: ${names.join(", ")}`);
      await event(d, "secret", "preflight", `waiting for secrets: ${names.join(", ")}`, { names });
      return;
    }
    await update(d.id, (x) => { x.phase = "steps"; x.note = "preflight ok"; }, `preflight ok${result.secrets.length ? ` (${result.secrets.map((e) => e.name).join(", ")})` : ""}`);
  }

  // ---------- steps ----------

  async function phaseSteps(d: RunDoc, ctx: Ctx): Promise<void> {
    if (!d.worktree) {
      const base = d.base_branch ?? ctx.settings.base_branch ?? "main";
      try {
        const ref = await resolveBaseRef(ctx.conn, ctx.project.path, base, (ctx.settings.merge ?? "pr") !== "local");
        const wt = await addWorktree(ctx.conn, ctx.project.path, d.id, ref);
        await update(d.id, (x) => { x.worktree = wt.worktree; x.branch = wt.branch; x.base_branch = base; x.base_ref = ref; }, `worktree ${wt.worktree} on ${wt.branch} from ${ref}`);
        await event(d, "status", null, `worktree ready: ${wt.branch}`);
      } catch (e) {
        await needsYou(d, `could not create the worktree: ${(e as Error).message}`);
      }
      return;
    }
    if (d.budget_usd != null && d.cost_usd >= d.budget_usd) {
      await needsYou(d, `budget of $${d.budget_usd} reached ($${d.cost_usd.toFixed(2)} spent); resume to continue without a budget`);
      return;
    }
    const steps = ctx.steps;
    let idx = d.step ? steps.findIndex((x) => x.file === d.step) : 0;
    if (d.step && idx < 0) { await needsYou(d, `step ${d.step} no longer exists in .factory/steps`); return; }
    const skipped: string[] = [];
    while (idx < steps.length && !applies(steps[idx], d.kind)) { skipped.push(steps[idx].file); idx++; }
    if (idx >= steps.length) {
      await update(d.id, (x) => { x.phase = "merge"; x.step = null; x.pending = null; }, "all steps done");
      return;
    }
    const step = steps[idx];
    if (d.step !== step.file) {
      await update(d.id, (x) => { x.step = step.file; }, skipped.length ? `skipped ${skipped.join(", ")} (${d.kind} run)` : undefined);
    }
    const fresh = await mustRead(d.id);
    if (fresh.state !== "running") return;
    await syncCard(fresh, steps, idx);
    let out: Outcome;
    try { out = await execStep(fresh, ctx, step); } catch (e) {
      await needsYou(fresh, `${step.file}: ${(e as Error).message}`);
      return;
    }
    await applyOutcome(fresh.id, steps, idx, out);
    const after = await mustRead(fresh.id);
    const verdict = after.history.length > fresh.history.length;
    // PR modes: push the step's commits and open the draft PR early; this also refreshes the description.
    if (isPrMode(ctx)) await syncBranch(fresh.id, ctx, verdict);
    // A new verdict landed and the run already has a PR: keep its description current.
    else if (after.pr && after.worktree && verdict) await refreshPr(fresh.id, ctx);
  }

  const isPrMode = (ctx: Ctx) => (ctx.settings.merge ?? "pr") !== "local";

  /**
   * After a step in a PR merge mode: push the branch when it has commits ahead of the base, open a draft PR on
   * the first push of a run without one, and refresh the PR's description after a new verdict. Best effort:
   * a failure is a run event and never changes the run's state, step or verdict.
   */
  async function syncBranch(id: string, ctx: Ctx, verdict: boolean): Promise<void> {
    let d: RunDoc;
    try { d = await mustRead(id); } catch { return; }
    if (!d.worktree || !d.branch || d.state === "cancelled" || d.state === "failed") return;
    try {
      if (!(await ctx.conn.exists(d.worktree))) return;
      const ahead = await commitsAhead(ctx.conn, d.worktree, d.base_ref ?? d.base_branch ?? ctx.settings.base_branch ?? "main");
      if (ahead > 0) {
        const push = await pushBranch(ctx.conn, d.worktree, d.branch);
        if (!push.ok) await event(d, "status", null, `branch not pushed: ${push.error}`);
        else if (!d.pr) {
          const base = d.base_branch ?? ctx.settings.base_branch ?? "main";
          const body = await prBody(d, ctx, { phase: "building", step: d.step, iteration: d.iteration });
          const r = await openDraftPr(ctx.conn, d.worktree, { base, branch: d.branch, title: d.title, body });
          if (!r.ok) { await event(d, "status", null, `draft PR not opened: ${r.error}`); return; }
          await update(id, (x) => { x.pr = r.pr; }, `${r.created ? "opened draft" : "reusing"} PR #${r.pr.number}`);
          await event(d, "status", null, `${r.created ? "draft PR opened" : "reusing open PR"}: #${r.pr.number} ${r.pr.url}${r.note ? `; ${r.note}` : ""}`, { pr: r.pr });
          return;   // its description was just written
        }
      }
    } catch (e) {
      await event(d, "status", null, `branch not synced: ${(e as Error).message}`).catch(() => {});
    }
    if (verdict) await refreshPr(id, ctx);
  }

  async function applyOutcome(id: string, steps: Step[], idx: number, out: Outcome): Promise<void> {
    if (out.kind === "stop" || out.kind === "retry") return;
    const d = await mustRead(id);
    if (d.state !== "running") return;
    if (out.kind === "next") {
      const next = steps[idx + 1]?.file ?? null;
      await update(id, (x) => { x.step = next; if (!next) { x.phase = "merge"; } });
      return;
    }
    // goto: a failing verdict loops back to on_fail with the next iteration.
    if (!steps.some((x) => x.file === out.target)) { await needsYou(d, `on_fail target ${out.target} does not exist`); return; }
    if (d.iteration >= d.max_iterations) {
      await needsYou(d, `out of iterations (${d.iteration}/${d.max_iterations}): ${out.why}`, (x) => { x.step = out.target; });
      return;
    }
    await update(id, (x) => { x.iteration += 1; x.step = out.target; x.note = `iteration ${x.iteration}: ${out.why}`; }, `${out.why} → back to ${out.target}, iteration ${d.iteration + 1}`);
    await event(d, "status", out.target, `iteration ${d.iteration + 1}: ${out.why}`);
  }

  async function execStep(d: RunDoc, ctx: Ctx, step: Step): Promise<Outcome> {
    // Only this step's own pending resume: a message meant for a later agent step waits for that step.
    if (step.kind !== "agent" && d.pending?.step === step.file) await update(d.id, (x) => { x.pending = null; });
    if (step.kind === "human") return humanStep(d, ctx, step);
    if (step.kind === "script") return scriptStep(d, ctx, step);
    return agentStep(d, ctx, step);
  }

  async function humanStep(d: RunDoc, _ctx: Ctx, step: Step): Promise<Outcome> {
    if (d.approved === step.file) {
      await update(d.id, (x) => {
        x.approved = null;
        x.history.push({ step: step.file, iteration: x.iteration, verdict: "APPROVE", output: null, state: "done", at: nowIso() });
      });
      return { kind: "next" };
    }
    await update(d.id, (x) => { x.state = "needs-you"; x.waiting_on = { human: "approve" }; x.note = `waiting for your approval (${step.file})`; x.active = null; }, `waiting for approval at ${step.file}`);
    await event(d, "step", step.file, `${step.file}: waiting for approve or reject`);
    await moveCardIf(d.project, d.task, "review");
    return { kind: "stop" };
  }

  /** What to do with a verdict from an output file. */
  function verdictOutcome(step: Step, v: string): Outcome {
    if (v === step.verdict[0]?.toUpperCase()) return { kind: "next" };
    if (step.on_fail) return { kind: "goto", target: step.on_fail, why: `${step.file} said ${v}` };
    return { kind: "goto", target: "", why: `${step.file} said ${v}` };
  }

  async function recordVerdict(d: RunDoc, step: Step, v: string, output: string, ran?: Pick<HistoryEntry, "head" | "content">): Promise<void> {
    const pass = v === step.verdict[0]?.toUpperCase();
    await update(d.id, (x) => {
      x.history.push({ step: step.file, iteration: x.iteration, verdict: v, output, state: pass ? "done" : "failed", at: nowIso(), ...ran });
    }, `${step.file} → ${v}${output ? ` (${output})` : ""}`);
    await event(d, "verdict", step.file, `${step.file}: ${v}`, { verdict: v, output });
  }

  async function finishVerdict(d: RunDoc, step: Step, v: string, output: string, ran?: Pick<HistoryEntry, "head" | "content">, outputText?: string): Promise<Outcome> {
    await recordVerdict(d, step, v, output, ran);
    const out = verdictOutcome(step, v);
    if (out.kind === "goto" && !out.target) {
      const qCount = outputText ? parseQuestions(outputText).length : 0;
      await needsYou(d, `${step.file} said ${v}`, qCount ? (x) => { x.waiting_on = { questions: qCount }; } : undefined);
      return { kind: "stop" };
    }
    return out;
  }

  async function scriptStep(d: RunDoc, ctx: Ctx, step: Step): Promise<Outcome> {
    const script = shBlock(step.body);
    if (!script) { await needsYou(d, `${step.file} is a script step without a \`\`\`sh block`); return { kind: "stop" }; }
    const writes = resolveWrites(step.writes ?? `${step.name}-{iteration}.md`, d.iteration)!;
    if (!SAFE_NAME.test(writes)) { await needsYou(d, `${step.file}: bad writes name ${writes}`); return { kind: "stop" }; }
    await event(d, "step", step.file, `${step.file}: running script`);
    const env = await runEnv(d, ctx, { FACTORY_STEP: step.file, FACTORY_ITERATION: String(d.iteration) });
    // The code a looping script runs on, to tell a failure the builder can fix from one on code it did not change.
    const ran: Pick<HistoryEntry, "head" | "content"> = step.on_fail ? { head: await headOf(ctx.conn, d.worktree!), content: await contentId(ctx.conn, d.worktree!) } : {};
    interrupts.delete(d.id);
    const proc = ctx.conn.spawn(["sh", "-c", script], { cwd: d.worktree!, env, timeoutMs: step.timeout_minutes ? step.timeout_minutes * 60_000 : SCRIPT_TIMEOUT });
    track(d.id, proc);
    const lines: string[] = [];
    const excerpts: { n: number; line: string }[] = [];
    const SCRIPT_FAIL_RE = /\b(FAIL|FAILED)\b|panicked at|assertion\b.*failed|\berror(\[E\d+\]|:)|error TS\d+|^Diff in |shmget:|No space left on device|input\/output error|Cannot connect to the Docker daemon/i;
    let totalLines = 0;
    let contextLeft = 0;
    const keep = (l: string) => {
      totalLines++;
      lines.push(l);
      if (lines.length > 600) lines.shift();
      if (excerpts.length < 120) {
        if (!/\.\.\.\s+ok\s*$/.test(l) && SCRIPT_FAIL_RE.test(l)) {
          excerpts.push({ n: totalLines, line: l });
          contextLeft = 3;
        } else if (contextLeft > 0) {
          excerpts.push({ n: totalLines, line: l });
          contextLeft--;
        }
      }
    };
    proc.onStdoutLine(keep);
    proc.onStderrLine(keep);
    const code = await proc.exited;
    untrack(d.id, proc);
    if (interrupts.get(d.id)) { interrupts.delete(d.id); return { kind: "retry" }; }
    const redact = forRun(d.id, await refreshRedactor(d.project));
    const allowed = step.verdict.length ? step.verdict.map((v) => v.toUpperCase()) : ["PASS", "FAIL"];
    const v = code === 0 ? allowed[0] : (allowed[1] ?? "FAIL");
    const tailSlice = lines.slice(-200);
    const tailStart = totalLines - tailSlice.length + 1;
    const earlierExcerpts = code !== 0 ? excerpts.filter((e) => e.n < tailStart).map((e) => e.line) : [];
    const tail = redact(tailSlice.join("\n"));
    const excerptBlock = earlierExcerpts.length
      ? `## Failure excerpts\n\n\`\`\`\n${redact(earlierExcerpts.join("\n")).replace(/```/g, "ʼʼʼ")}\n\`\`\`\n\n`
      : "";
    const text = `## Summary\n\n- ${step.file} exited ${code}\n\n## Verdict\n\nVerdict: ${v}\n\n${excerptBlock}## Output\n\n\`\`\`\n${tail.replace(/```/g, "ʼʼʼ")}\n\`\`\`\n`;
    await ctx.conn.writeFile(`${d.worktree}/.factory/run/${writes}`, text);
    await writeFile(join(await runDir(d.id), writes), text, "utf8");
    await event(d, "tool-result", step.file, `exit ${code}: ${tail.slice(-1500)}`);
    const sv: Step = step.verdict.length ? step : { ...step, verdict: allowed };
    if (code !== 0) {
      const troubleText = redact([...earlierExcerpts, ...lines].join("\n"));
      const held = await hostTrouble(d, ctx, step, troubleText, ran);
      if (held === "retry") return { kind: "retry" };
      if (held) {
        await recordVerdict(d, sv, v, writes, ran);
        await needsYou(d, held);
        return { kind: "stop" };
      }
    }
    return finishVerdict(d, sv, v, writes, ran);
  }

  /** One line of a failing script's output worth quoting: the first matching `re`, else the last that reads like an error. */
  function quoteLine(output: string, re?: RegExp): string {
    const ls = output.split("\n").map((l) => l.trim()).filter(Boolean);
    const hit = (re && ls.find((l) => re.test(l))) || [...ls].reverse().find((l) => /error|fail|fatal|panic/i.test(l)) || ls.at(-1) || "(no output)";
    return hit.length > 200 ? `${hit.slice(0, 199)}…` : hit;
  }

  /**
   * A failing script step that looping back to its on_fail step cannot fix, because the builder can't fix the
   * host and won't change code that isn't broken. Returns "retry" to run the step again (a repair ran; no
   * iteration spent), a needs-you note to stop the run at this step (resume runs it again), or null to loop as usual.
   * - The output matches one of the host's repair rules: run the first with runs left this iteration, then the
   *   step again. None left: stop for you.
   * - It failed on the same code as its last failure (same HEAD, or the same content after a commit and its
   *   revert): the step it loops back to changed nothing, so another round would only repeat. Stop for you.
   */
  async function hostTrouble(d: RunDoc, ctx: Ctx, step: Step, output: string, ran: Pick<HistoryEntry, "head" | "content">): Promise<"retry" | string | null> {
    const rules = (ctx.conn.host.repair ?? []).map((r, i) => ({ r, n: i + 1, re: new RegExp(r.match, "im") })).filter((x) => x.re.test(output));
    for (const { r, n, re } of rules) {
      const key = `${step.file}#${d.iteration}#repair-${n}`;
      const used = (await mustRead(d.id)).attempts[key] ?? 0;
      const max = r.max ?? 1;
      if (used >= max) continue;
      const line = quoteLine(output, re);
      await update(d.id, (x) => { x.attempts[key] = used + 1; x.note = `${step.file}: repairing the host`; }, `${step.file} hit a host error (${line}); running repair ${n}: ${r.run}`);
      await event(d, "status", step.file, `${step.file}: host error "${line}"; running repair ${n} \`${r.run}\` (${used + 1} of ${max} this iteration)`, { repair: n, run: r.run });
      const res = await runRepair(d, ctx, r.run);
      if (res === "interrupted") return "retry";   // run.md already says what happens next
      if (res.code === 0) {
        await event(d, "status", step.file, `repair ${n} done; running ${step.file} again (iteration ${d.iteration}, none spent)`);
        return "retry";
      }
      await event(d, "error", step.file, `repair ${n} exited ${res.code}${res.tail ? `: ${res.tail}` : ""}`);
    }
    if (rules.length) {
      const cmds = rules.map((x) => `\`${x.r.run}\``).join(", ");
      return `${step.file} failed with a host error that ${cmds} did not fix: ${quoteLine(output, rules[0].re)}. Fix the host, then resume: ${step.file} runs again, no iteration spent.`;
    }
    if (!step.on_fail) return null;
    const last = [...d.history].reverse().find((h) => h.step === step.file);
    if (!last || last.state !== "failed") return null;
    const sameHead = !!ran.head && last.head === ran.head;
    const sameContent = !!ran.content && last.content === ran.content;
    if (!sameHead && !sameContent) return null;
    return `${step.file} failed again on unchanged code (${step.on_fail} changed nothing since its last failure): ${quoteLine(output)}. Likely the host or a flaky check, not the code. Fix it and resume to run ${step.file} again (no iteration spent), or message the builder.`;
  }

  /** A host repair command, killed by pause and cancel like a step's own process. */
  async function runRepair(d: RunDoc, ctx: Ctx, command: string): Promise<{ code: number; tail: string } | "interrupted"> {
    interrupts.delete(d.id);
    const proc = ctx.conn.spawn(["sh", "-c", command], { cwd: ctx.project.path, timeoutMs: REPAIR_TIMEOUT });
    track(d.id, proc);
    const lines: string[] = [];
    const keep = (l: string) => { lines.push(l); if (lines.length > 50) lines.shift(); };
    proc.onStdoutLine(keep);
    proc.onStderrLine(keep);
    const code = await proc.exited;
    untrack(d.id, proc);
    if (interrupts.get(d.id)) { interrupts.delete(d.id); return "interrupted"; }
    const redact = forRun(d.id, await refreshRedactor(d.project));
    return { code, tail: redact(lines.filter((l) => l.trim()).slice(-5).join(" ")).slice(-300) };
  }

  async function onHarnessEvent(id: string, project: string, stepLabel: string, harness: HarnessId, ev: HarnessEvent): Promise<void> {
    const ref = { id, project };
    switch (ev.kind) {
      case "session":
        if (ev.sessionId) {
          await update(id, (x) => {
            x.sessions[stepLabel] = ev.sessionId!;
            if (x.active && x.active.step === stepLabel) x.active.session = ev.sessionId!;
            const lane = x.lanes?.items.find((l) => `${x.lanes!.step}#${l.key}` === stepLabel);
            if (lane) lane.session = ev.sessionId!;
          });
          await event(ref, "status", stepLabel, `session ${ev.sessionId}`);
        }
        return;
      case "text": case "tool": case "tool-result": case "error":
        if (ev.text) await event(ref, ev.kind, stepLabel, ev.text);
        return;
      case "usage": {
        if (ev.limits?.length) { try { s.usage.observe(harness, ev.limits); } catch { /* usage is best effort */ } }
        const tok = ev.tokens ? (ev.tokens.input ?? 0) + (ev.tokens.output ?? 0) + (ev.tokens.cacheRead ?? 0) + (ev.tokens.cacheWrite ?? 0) : 0;
        if (ev.costUsd || tok) {
          await update(id, (x) => { x.cost_usd = Math.round((x.cost_usd + (ev.costUsd ?? 0)) * 1e6) / 1e6; x.tokens += tok; });
          await event(ref, "usage", stepLabel, `${ev.costUsd != null ? `$${ev.costUsd.toFixed(4)} · ` : ""}${tok} tokens`, { costUsd: ev.costUsd ?? null, tokens: ev.tokens ?? null });
        }
        return;
      }
      default:
        return;
    }
  }

  /** The skills inlined into an agent step's prompt: factory-step, the step's own, factory-secrets. */
  async function stepSkills(step: Step): Promise<{ name: string; body: string }[]> {
    const skillNames = ["factory-step", ...step.skills.filter((x) => x !== "factory-step")];
    const skills: { name: string; body: string }[] = [];
    for (const n of skillNames) { const b = await loadSkill(s.paths.skills, n); if (b) skills.push({ name: n, body: b }); }
    if (!skills.some((x) => x.name === "factory-secrets")) { const b = await loadSkill(s.paths.skills, "factory-secrets"); if (b) skills.push({ name: "factory-secrets", body: b }); }
    return skills;
  }

  /** Output files an agent may read: not invalid ones, and not single review lanes (their merged review is there). */
  async function earlierFiles(d: RunDoc, ctx: Ctx): Promise<string[]> {
    const lanePats = ctx.steps.filter((x) => isVerifyStep(x) && x.writes).map((x) => laneFilePattern(x.writes!));
    return (await store.files(d.id)).map((f) => f.name).filter((n) => !n.endsWith(".invalid.md") && !lanePats.some((re) => re.test(n)));
  }

  /** Where the step or lane that writes `writes` saves screenshots in the worktree ($FACTORY_SCREENSHOT_DIR). */
  const shotDir = (outDir: string, writes: string) => `${outDir}/${SHOTS_DIR}/${screenshotStem(writes)}`;

  /**
   * Keep the images a step or lane saved in its screenshot dir as run evidence: copy them to the run folder
   * (`screenshots/<output stem>/`), replacing what that output kept before, so they outlive the worktree. Only
   * image-named regular files whose bytes are PNG, JPEG, WebP or GIF, each up to MAX_SHOT_BYTES, at most
   * MAX_SHOTS_PER_OUTPUT. Best effort: a failure is an event, never the step's outcome.
   */
  async function keepScreenshots(d: RunDoc, ctx: Ctx, label: string, outDir: string, writes: string): Promise<void> {
    const stem = screenshotStem(writes);
    const src = shotDir(outDir, writes);
    try {
      const names = (await ctx.conn.listDir(src)).filter((n) => SHOT_FILE.test(n));
      const dest = join(await runDir(d.id), SHOTS_DIR, stem);
      await rm(dest, { recursive: true, force: true });
      let kept = 0;
      let skipped = 0;
      for (const n of names) {
        const bytes = kept < MAX_SHOTS_PER_OUTPUT ? await ctx.conn.readBytes(`${src}/${n}`, MAX_SHOT_BYTES) : null;
        if (!bytes || !imageType(bytes)) { skipped++; continue; }
        await mkdir(dest, { recursive: true });
        await writeFile(join(dest, n), bytes);
        kept++;
      }
      if (kept || skipped) {
        const why = skipped ? `; skipped ${skipped} (not a regular image file, over ${MAX_SHOT_BYTES / 1048576} MB, or past ${MAX_SHOTS_PER_OUTPUT})` : "";
        await event(d, "status", label, `kept ${kept} screenshot${kept === 1 ? "" : "s"} from ${writes}${why}`, { output: writes, kept, skipped });
      }
    } catch (e) {
      await event(d, "error", label, `could not keep the screenshots of ${writes}: ${(e as Error).message}`);
    }
  }

  async function agentStep(d: RunDoc, ctx: Ctx, step: Step): Promise<Outcome> {
    if (isVerifyStep(step)) {
      const verifyText = await s.projects.readFactoryFile(d.project, "verify.md").catch(() => null);
      const plan = planLanes(verifyText, ctx.task?.doneWhen ?? []);
      if (plan && "error" in plan) { await needsYou(d, plan.error); return { kind: "stop" }; }
      if (plan) return reviewLanes(d, ctx, step, plan.lanes);
    }
    const writes = resolveWrites(step.writes, d.iteration);
    if (writes && !SAFE_NAME.test(writes)) { await needsYou(d, `${step.file}: bad writes name ${writes}`); return { kind: "stop" }; }
    const wt = d.worktree!;
    const outDir = `${wt}/.factory/run`;
    const pending = d.pending && d.pending.step === step.file ? d.pending : null;
    const key = `${step.file}#${d.iteration}`;
    const runner = stepRunner(step, d);
    let harness;
    try { harness = s.harnesses.get(runner.harness); } catch { await needsYou(d, `unknown harness ${runner.harness}`); return { kind: "stop" }; }

    let fullPrompt = async () => {
      const skills = await stepSkills(step);
      let checklist: string[] | null = null;
      let verifyText: string | null = null;
      if (isVerifyStep(step)) {
        const verify = await s.projects.verifyChecklist(d.project).catch(() => [] as string[]);
        checklist = [...verify, ...(ctx.task?.doneWhen ?? [])];
        verifyText = await s.projects.readFactoryFile(d.project, "verify.md").catch(() => null);
      }
      const earlier = await earlierFiles(d, ctx);
      return buildPrompt({
        step, runId: d.id, project: d.project, kind: d.kind, iteration: d.iteration, maxIterations: d.max_iterations,
        worktree: wt, baseBranch: d.base_ref ?? d.base_branch ?? "main", outDir, writes, taskText: await taskText(ctx, d.task), checklist, verifyText, doneWhen: ctx.task?.doneWhen ?? [], earlier, skills,
        screenshotDir: writes ? shotDir(outDir, writes) : null,
      });
    };

    let prompt: string;
    let resumeSession: string | null = null;
    if (pending) {
      const msg = pending.message ?? resumeMessage("paused", "");
      resumeSession = pending.session;
      prompt = !resumeSession ? `${await fullPrompt()}\n\n## Note\n\n${msg}\n`
        : writes ? withOutputFile(msg, `${outDir}/${writes}`, d.iteration) : msg;
    } else {
      prompt = await fullPrompt();
      if (writes) {
        await ctx.conn.remove(`${outDir}/${writes}`).catch(() => {});
        await ctx.conn.remove(shotDir(outDir, writes)).catch(() => {});
      }
    }
    await update(d.id, (x) => {
      x.pending = null;
      if (!pending) x.attempts[key] = (x.attempts[key] ?? 0) + 1;
      x.active = { step: step.file, session: resumeSession, iteration: x.iteration };
      x.note = `${step.file}${pending ? " (resumed)" : ""}`;
    }, `${step.file} ${pending ? "resumed" : "started"} (${formatRunner(runner)}, iteration ${d.iteration})`);
    await event(d, "step", step.file, `${step.file}: ${pending ? "resuming" : "starting"} ${formatRunner(runner)}`, { runner: formatRunner(runner), iteration: d.iteration });

    const env = await runEnv(d, ctx, {
      FACTORY_STEP: step.file, FACTORY_ITERATION: String(d.iteration),
      ...(writes ? { FACTORY_SCREENSHOT_DIR: shotDir(outDir, writes) } : {}),
    });
    await refreshRedactor(d.project);
    interrupts.delete(d.id);
    let spawned: Proc | null = null;
    const res = await runTurn(ctx.conn, harness, {
      runner, prompt, cwd: wt, resumeSession, readOnly: false, extraArgs: ctx.harnessArgs[runner.harness], allowedTools: ctx.allowedTools[runner.harness],
    }, {
      env,
      timeoutMs: step.timeout_minutes ? step.timeout_minutes * 60_000 : TURN_TIMEOUT,
      onSpawn: (p) => { spawned = p; track(d.id, p); },
      onEvent: (ev) => onHarnessEvent(d.id, d.project, step.file, runner.harness, ev),
    });
    untrack(d.id, spawned);
    const intr = interrupts.get(d.id);
    interrupts.delete(d.id);
    await update(d.id, (x) => { x.active = null; if (res.session) x.sessions[step.file] = res.session; });
    if (intr) return { kind: "retry" };   // pause / cancel / message: run.md already says what happens next
    if (res.code !== 0) await event(d, "error", step.file, `${harness.versionCommand()[0]} exited ${res.code}${res.stderr.length ? ": " + res.stderr.slice(-5).join("\n") : ""}`);

    const now = await mustRead(d.id);
    if (now.state !== "running") return { kind: "stop" };

    // Mid-run secret: the agent filed a request and stopped. Wait for it, then resume this session.
    const open = (await s.secrets.requests("open").catch(() => [])).filter((r) => r.run === d.id);
    if (open.length) {
      const names = [...new Set(open.map((r) => r.name))];
      await update(d.id, (x) => {
        x.state = "waiting-secrets";
        x.waiting_on = { secrets: names };
        x.pending = { step: step.file, session: res.session, message: null };
        x.note = `waiting for secrets: ${names.join(", ")}`;
        for (const n of names) if (!x.secrets.some((y) => y.name === n)) x.secrets.push({ name: n, scope: step.file, when: "mid-run" });
      }, `${step.file} needs secrets: ${names.join(", ")}`);
      await event(d, "secret", step.file, `waiting for secrets: ${names.join(", ")}`, { names });
      return { kind: "stop" };
    }

    // The agent asked for a secret that was already granted and stopped: resume it now with the secret.
    const late = await grantedSinceSpawn(d, env);
    if (late.length) {
      await resumeWithSecrets(d, step.file, res.session, late);
      return { kind: "retry" };
    }

    const attempts = now.attempts[key] ?? 1;
    const giveUpOrRetry = async (why: string): Promise<Outcome> => {
      if (attempts < MAX_ATTEMPTS) {
        await update(d.id, () => {}, `${why}; trying again`);
        await event(d, "status", step.file, `${why}; trying again`);
        return { kind: "retry" };
      }
      await needsYou(d, why);
      return { kind: "stop" };
    };

    if (!writes) {
      if (res.code !== 0) return giveUpOrRetry(`${step.file}: harness exited ${res.code}`);
      await update(d.id, (x) => { x.history.push({ step: step.file, iteration: x.iteration, verdict: null, output: null, state: "done", at: nowIso() }); }, `${step.file} done`);
      return { kind: "next" };
    }
    const text = await ctx.conn.readFile(`${outDir}/${writes}`);
    if (text == null) {
      const tail = res.stderr.slice(-2).join(" ").slice(0, 200);
      return giveUpOrRetry(`${step.file} did not write ${writes}${res.code !== 0 ? ` (exit ${res.code}${tail ? ": " + tail : ""})` : ""}`);
    }
    const redact = forRun(d.id, await refreshRedactor(d.project));
    await writeFile(join(await runDir(d.id), writes), redact(text), "utf8");
    await keepScreenshots(d, ctx, step.file, outDir, writes);

    if (!step.verdict.length) {
      await update(d.id, (x) => { x.history.push({ step: step.file, iteration: x.iteration, verdict: null, output: writes, state: "done", at: nowIso() }); }, `${step.file} wrote ${writes}`);
      return { kind: "next" };
    }
    let v = parseVerdict(text, step.verdict);
    if (isVerifyStep(step)) v = await scoreReview(d, ctx, step, text, writes, v);
    if (!v) {
      const bad = writes.replace(/\.md$/, "") + ".invalid.md";
      await ctx.conn.writeFile(`${outDir}/${bad}`, text).catch(() => {});
      await ctx.conn.remove(`${outDir}/${writes}`).catch(() => {});
      const dir = await runDir(d.id);
      await rename(join(dir, writes), join(dir, bad)).catch(() => {});
      await update(d.id, (x) => { x.history.push({ step: step.file, iteration: x.iteration, verdict: null, output: bad, state: "invalid", at: nowIso() }); });
      return giveUpOrRetry(`${step.file}: no \`Verdict: ${step.verdict.join("|")}\` line in ${writes}`);
    }
    return finishVerdict(d, step, v, writes, undefined, text);
  }

  /**
   * A review's `## Checks` decide its verdict: PASS only when every line is ticked and every checklist
   * item (verify.md plus the task's Done when) got its own line. Records the run's checklist score.
   */
  async function scoreReview(d: RunDoc, ctx: Ctx, step: Step, text: string, writes: string, v: string | null): Promise<string | null> {
    const items = parseChecks(text);
    if (items.length) {
      const passed = items.filter((i) => i.state === "pass").length;
      await update(d.id, (x) => {
        x.checks = { passed, total: items.length };
        x.scores = [...x.scores.filter((sc) => sc.n !== x.iteration), { n: x.iteration, passed, total: items.length }];
        x.checklist_file = writes;
      }, `${step.file}: ${passed}/${items.length} checks pass`);
      // PASS only when every check is ticked, whatever the agent wrote.
      if (v === step.verdict[0]?.toUpperCase() && passed < items.length) v = (step.verdict[1] ?? "FAIL").toUpperCase();
    }
    // ...and only when every checklist item got its own line: a review that skips items is not a PASS.
    const expected = (await s.projects.verifyChecklist(d.project).catch(() => [] as string[])).length + (ctx.task?.doneWhen?.length ?? 0);
    if (v === step.verdict[0]?.toUpperCase() && items.length < expected) {
      v = (step.verdict[1] ?? "FAIL").toUpperCase();
      await event(d, "status", step.file, `${step.file}: ${items.length} of ${expected} checklist items reviewed; a review must check every item`);
    }
    return v;
  }

  type LaneItem = NonNullable<RunDoc["lanes"]>["items"][number];
  type LaneResult =
    | { kind: "ok" }
    | { kind: "interrupted" }
    | { kind: "missing" | "invalid" | "error"; why: string };

  /**
   * A review step whose verify.md has lanes: one fresh session per lane, all at once, in the run's
   * worktree. Each writes `<writes>-<lane>.md`; the engine merges them into `<writes>`, which passes
   * only when every lane passes. Lanes that finished this iteration are kept across a pause, a
   * message, a secret wait or a retry; the others start again (or resume their session).
   */
  async function reviewLanes(d: RunDoc, ctx: Ctx, step: Step, lanes: Lane[]): Promise<Outcome> {
    const writes = resolveWrites(step.writes, d.iteration);
    if (!writes || !SAFE_NAME.test(writes)) { await needsYou(d, `${step.file}: a review with lanes needs a \`writes:\` file name`); return { kind: "stop" }; }
    if (!step.verdict.length) { await needsYou(d, `${step.file}: a review with lanes needs a \`verdict:\` list`); return { kind: "stop" }; }
    const PASS = step.verdict[0].toUpperCase();
    const FAIL = (step.verdict[1] ?? "FAIL").toUpperCase();
    const wt = d.worktree!;
    const outDir = `${wt}/.factory/run`;
    const dir = await runDir(d.id);
    const pending = d.pending && d.pending.step === step.file ? d.pending : null;
    const settled = (l: LaneItem) => l.state === "done" || l.state === "failed" || l.state === "skipped";

    // This iteration's lane states (kept across re-entries), reconciled with verify.md as it is now. Only while
    // HEAD is the commit they judged: a message can send the builder back within the same iteration, and a lane
    // kept from before its commits would hand the new code the old verdict without looking at it.
    const head = await headOf(ctx.conn, wt);
    const same = !!d.lanes && d.lanes.step === step.file && d.lanes.iteration === d.iteration && head !== null && d.lanes.head === head;
    if (d.lanes && d.lanes.step === step.file && d.lanes.iteration === d.iteration && !same && d.lanes.items.some(settled)) {
      await event(d, "status", step.file, `${step.file}: HEAD moved since the last review of iteration ${d.iteration}; reviewing every lane again`);
    }
    const prev = same ? d.lanes!.items : [];
    const items: LaneItem[] = lanes.map((l) => {
      const p = prev.find((x) => x.key === l.key);
      if (p && settled(p)) return { ...p, title: l.title };
      return { key: l.key, title: l.title, state: "waiting", verdict: null, output: null, passed: 0, total: l.items.length, runner: l.runner, note: null, session: p?.session ?? null };
    });

    // Lanes whose `paths` the diff doesn't touch are n/a without a session.
    const unsettled = lanes.filter((_, i) => !settled(items[i]));
    if (unsettled.some((l) => l.paths.length)) {
      const r = await ctx.conn.exec(["git", "-C", wt, "diff", "--name-only", `${d.base_ref ?? d.base_branch ?? "main"}...HEAD`], { timeoutMs: 60_000 });
      const changed = r.code === 0 ? r.stdout.split("\n").map((x) => x.trim()).filter(Boolean) : null;   // unknown diff: run the lane
      for (const l of unsettled) {
        if (!l.paths.length || !changed || laneTouched(l, changed)) continue;
        const why = `n/a: no changed file matches ${l.paths.join(", ")}`;
        const lw = laneFile(writes, l.key);
        const text = `## Summary\n\n- Not reviewed: ${why}\n\n## Verdict\n\nVerdict: ${PASS}\n\n## Checks\n\n${l.items.map((i) => `- [x] ${i} — ${why}`).join("\n")}\n`;
        await ctx.conn.writeFile(`${outDir}/${lw}`, text).catch(() => {});
        await writeFile(join(dir, lw), text, "utf8");
        Object.assign(items[lanes.indexOf(l)], { state: "skipped", verdict: PASS, output: lw, passed: l.items.length, total: l.items.length, note: why });
      }
    }

    const todo = lanes.map((l, i) => ({ lane: l, i })).filter(({ i }) => items[i].state === "waiting");
    await update(d.id, (x) => {
      x.pending = null;
      x.lanes = { step: step.file, iteration: x.iteration, head, items };
      for (const { lane, i } of todo) {
        items[i].state = "running";
        const resumed = pending && items[i].session;
        if (!resumed) x.attempts[`${step.file}#${x.iteration}#${lane.key}`] = (x.attempts[`${step.file}#${x.iteration}#${lane.key}`] ?? 0) + 1;
      }
      x.active = todo.length ? { step: step.file, session: null, iteration: x.iteration } : null;
      x.note = `${step.file}: ${todo.length ? `reviewing ${todo.map((t) => t.lane.key).join(", ")}` : "merging lanes"}${pending ? " (resumed)" : ""}`;
    }, todo.length ? `${step.file} ${pending ? "resumed" : "started"} ${todo.length} review lane(s): ${todo.map((t) => t.lane.key).join(", ")} (iteration ${d.iteration})` : undefined);

    if (todo.length) {
      const env = await runEnv(d, ctx, { FACTORY_STEP: step.file, FACTORY_ITERATION: String(d.iteration) });
      await refreshRedactor(d.project);
      interrupts.delete(d.id);
      const [skills, task, earlier] = await Promise.all([stepSkills(step), taskText(ctx, d.task), earlierFiles(d, ctx)]);
      const setLane = (key: string, patch: Partial<LaneItem>) => update(d.id, (x) => {
        const it = x.lanes?.step === step.file ? x.lanes.items.find((l) => l.key === key) : null;
        if (it) Object.assign(it, patch);
      });
      /** Lane key → the secrets its turn ended waiting for (its `WAITING-FOR-SECRET` lines). */
      const asked = new Map<string, string[]>();
      /**
       * Lanes that ended waiting for one of `names` go back to waiting, so the resume reaches their session: a lane
       * may write a provisional review before it stops, and that verdict would otherwise settle it for good.
       */
      const reopenAskers = async (names: string[]) => {
        const keys = todo.map((t) => t.lane.key).filter((k) => (asked.get(k) ?? []).some((n) => names.includes(n)));
        if (!keys.length) return;
        await update(d.id, (x) => {
          for (const it of x.lanes?.step === step.file ? x.lanes.items : []) {
            if (!keys.includes(it.key) || !settled(it)) continue;
            Object.assign(it, { state: "waiting", verdict: null, output: null, passed: 0, note: `waiting for secrets: ${asked.get(it.key)!.join(", ")}` });
          }
        });
        for (const k of keys) await event(d, "status", `${step.file}#${k}`, `${step.file}#${k}: waiting for secrets ${asked.get(k)!.join(", ")}; its review is not final`);
      };

      const runLane = async (lane: Lane, item: LaneItem): Promise<LaneResult> => {
        const label = `${step.file}#${lane.key}`;
        const runner = lane.runner ?? stepRunner(step, d);
        let harness;
        try { harness = s.harnesses.get(runner.harness); } catch { return { kind: "error", why: `${label}: unknown harness ${runner.harness}` }; }
        const lw = laneFile(writes, lane.key);
        const resumeSession = pending ? item.session : null;
        let prompt: string;
        if (resumeSession) prompt = withOutputFile(pending!.message ?? resumeMessage("paused", ""), `${outDir}/${lw}`, d.iteration);
        else {
          prompt = buildPrompt({
            step, runId: d.id, project: d.project, kind: d.kind, iteration: d.iteration, maxIterations: d.max_iterations,
            worktree: wt, baseBranch: d.base_ref ?? d.base_branch ?? "main", outDir, writes: lw, taskText: task,
            checklist: lane.items, verifyText: lane.text, doneWhen: lane.doneWhen ? lane.items : [], earlier, skills,
            lane: { title: lane.title, index: lanes.indexOf(lane) + 1, total: lanes.length, others: lanes.filter((x) => x !== lane).map((x) => x.title) },
            screenshotDir: shotDir(outDir, lw),
          });
          if (pending) prompt += `\n\n## Note\n\n${pending.message ?? resumeMessage("paused", "")}\n`;
          else {
            await ctx.conn.remove(`${outDir}/${lw}`).catch(() => {});
            await ctx.conn.remove(shotDir(outDir, lw)).catch(() => {});
          }
        }
        await event(d, "step", label, `${label}: ${resumeSession ? "resuming" : "starting"} ${formatRunner(runner)}`, { runner: formatRunner(runner), iteration: d.iteration, lane: lane.key });
        let spawned: Proc | null = null;
        const res = await runTurn(ctx.conn, harness, {
          runner, prompt, cwd: wt, resumeSession, readOnly: false, extraArgs: ctx.harnessArgs[runner.harness], allowedTools: ctx.allowedTools[runner.harness],
        }, {
          env: { ...env, FACTORY_REVIEW_LANE: lane.key, FACTORY_SCREENSHOT_DIR: shotDir(outDir, lw) },
          timeoutMs: step.timeout_minutes ? step.timeout_minutes * 60_000 : TURN_TIMEOUT,
          onSpawn: (p) => { spawned = p; track(d.id, p); },
          onEvent: (ev) => onHarnessEvent(d.id, d.project, label, runner.harness, ev),
        });
        untrack(d.id, spawned);
        if (res.session) await setLane(lane.key, { session: res.session });
        asked.set(lane.key, waitingSecrets(res.texts));
        if (interrupts.get(d.id)) { await setLane(lane.key, { state: "waiting" }); return { kind: "interrupted" }; }
        if (res.code !== 0) await event(d, "error", label, `${harness.versionCommand()[0]} exited ${res.code}${res.stderr.length ? ": " + res.stderr.slice(-5).join("\n") : ""}`);

        const text = await ctx.conn.readFile(`${outDir}/${lw}`);
        if (text == null) {
          await setLane(lane.key, { state: "waiting", note: "wrote no output" });
          const tail = res.stderr.slice(-2).join(" ").slice(0, 200);
          return { kind: "missing", why: `${label} did not write ${lw}${res.code !== 0 ? ` (exit ${res.code}${tail ? ": " + tail : ""})` : ""}` };
        }
        const redact = forRun(d.id, await refreshRedactor(d.project));
        await writeFile(join(dir, lw), redact(text), "utf8");
        await keepScreenshots(d, ctx, label, outDir, lw);
        const v = parseVerdict(text, step.verdict);
        if (!v) {
          const bad = lw.replace(/\.md$/, "") + ".invalid.md";
          await ctx.conn.remove(`${outDir}/${lw}`).catch(() => {});
          await rename(join(dir, lw), join(dir, bad)).catch(() => {});
          await setLane(lane.key, { state: "invalid", output: bad, note: "no verdict line" });
          return { kind: "invalid", why: `${label}: no \`Verdict: ${step.verdict.join("|")}\` line in ${lw}` };
        }
        // The same rules as a whole review, per lane: every item gets a line, and PASS needs them all ticked.
        const checks = parseChecks(text);
        const passed = checks.filter((c) => c.state === "pass").length;
        let lv = v;
        let note: string | null = null;
        if (lv === PASS && passed < checks.length) { lv = FAIL; note = `${checks.length - passed} item(s) not ticked`; }
        if (lv === PASS && checks.length < lane.items.length) { lv = FAIL; note = `${checks.length} of ${lane.items.length} items reviewed; a lane must check every item`; }
        await setLane(lane.key, { state: lv === PASS ? "done" : "failed", verdict: lv, output: lw, passed, total: Math.max(checks.length, lane.items.length), note });
        await event(d, "verdict", label, `${label}: ${lv}${note ? ` (${note})` : ""}`, { verdict: lv, output: lw, lane: lane.key });
        return { kind: "ok" };
      };

      const results = await Promise.all(todo.map(({ lane, i }) => runLane(lane, items[i])));
      const intr = interrupts.get(d.id);
      interrupts.delete(d.id);
      await update(d.id, (x) => { x.active = null; });
      if (intr || results.some((r) => r.kind === "interrupted")) return { kind: "retry" };   // run.md already says what happens next

      const now = await mustRead(d.id);
      if (now.state !== "running") return { kind: "stop" };

      // A lane asked for a secret and stopped: wait for it, then resume that lane's session.
      const open = (await s.secrets.requests("open").catch(() => [])).filter((r) => r.run === d.id);
      if (open.length) {
        const names = [...new Set(open.map((r) => r.name))];
        await reopenAskers(names);
        await update(d.id, (x) => {
          x.state = "waiting-secrets";
          x.waiting_on = { secrets: names };
          x.pending = { step: step.file, session: null, message: null };
          x.note = `waiting for secrets: ${names.join(", ")}`;
          for (const n of names) if (!x.secrets.some((y) => y.name === n)) x.secrets.push({ name: n, scope: step.file, when: "mid-run" });
        }, `${step.file} needs secrets: ${names.join(", ")}`);
        await event(d, "secret", step.file, `waiting for secrets: ${names.join(", ")}`, { names });
        return { kind: "stop" };
      }

      // A lane asked for a secret that was already granted and stopped: resume the unfinished lanes now.
      const late = await grantedSinceSpawn(d, env);
      if (late.length) {
        await reopenAskers(late);
        await resumeWithSecrets(d, step.file, null, late);
        return { kind: "retry" };
      }

      const broken = results.map((r, k) => ({ r, lane: todo[k].lane })).filter((x) => x.r.kind !== "ok");
      const hard = broken.find((x) => x.r.kind === "error");
      if (hard) { await needsYou(d, (hard.r as { why: string }).why); return { kind: "stop" }; }
      if (broken.length) {
        const why = broken.map((x) => (x.r as { why: string }).why).join("; ");
        const spent = broken.every((x) => (now.attempts[`${step.file}#${now.iteration}#${x.lane.key}`] ?? 1) >= MAX_ATTEMPTS);
        if (!spent) {
          await update(d.id, () => {}, `${why}; trying again`);
          await event(d, "status", step.file, `${why}; trying again`);
          return { kind: "retry" };
        }
        await needsYou(d, why);
        return { kind: "stop" };
      }
    }

    // Every lane has a verdict: merge them into the review's own output.
    const fin = (await mustRead(d.id)).lanes!.items;
    const texts = await Promise.all(fin.map(async (l) => (l.output ? await readFile(join(dir, l.output), "utf8").catch(() => "") : "")));
    const all = fin.every((l) => l.verdict === PASS);
    const lines: string[] = ["## Summary", ""];
    for (const l of fin) lines.push(`- ${l.title}: ${l.state === "skipped" ? `${PASS}, ${l.note}` : `${l.verdict} (${l.passed}/${l.total})${l.note ? `: ${l.note}` : ""}`} — ${l.output}`);
    lines.push("", "## Verdict", "", `Verdict: ${all ? PASS : FAIL}`, "", "## Checks", "");
    for (const t of texts) for (const c of sectionBody(t, "Checks").split("\n")) if (/^\s*[-*]\s+\[( |x|X)\]\s+\S/.test(c)) lines.push(c.trim());
    lines.push("", "## Notes for the builder", "");
    let notes = 0;
    fin.forEach((l, k) => {
      const n = sectionBody(texts[k], "Notes for the builder");
      if (!n && !(l.note && l.state === "failed")) return;
      notes++;
      lines.push(`### ${l.title} (${l.output})`, "");
      if (l.note && l.state === "failed") lines.push(`- ${l.note}`, "");
      if (n) lines.push(n, "");
    });
    if (!notes) lines.push("None.", "");
    const merged = lines.join("\n");
    await writeFile(join(dir, writes), merged, "utf8");
    await ctx.conn.writeFile(`${outDir}/${writes}`, merged);
    const v = await scoreReview(d, ctx, step, merged, writes, all ? PASS : FAIL);
    return finishVerdict(await mustRead(d.id), step, v ?? FAIL, writes, undefined, merged);
  }

  // ---------- merge ----------

  async function phaseMerge(d: RunDoc, ctx: Ctx): Promise<void> {
    const wt = d.worktree;
    const base = d.base_branch ?? ctx.settings.base_branch ?? "main";
    if (!wt || !(await ctx.conn.exists(wt))) { await needsYou(d, "the run's worktree is gone; cannot merge"); return; }
    const dirty = await ctx.conn.exec(["git", "-C", wt, "status", "--porcelain"], { timeoutMs: 60_000 });
    if (dirty.code === 0 && dirty.stdout.trim()) {
      await needsYou(d, `the worktree has uncommitted changes: ${dirty.stdout.trim().split("\n").slice(0, 5).join(", ")}`);
      return;
    }
    let ahead: number;
    try { ahead = await commitsAhead(ctx.conn, wt, d.base_ref ?? base); } catch (e) {
      // Never "no commits" on a git failure: that would remove the worktree and call the run done.
      await needsYou(d, `could not count the commits on ${d.branch ?? "the branch"} ahead of ${base}; the worktree is kept: ${(e as Error).message}`);
      return;
    }
    if (ahead === 0 && !d.pr) {
      await finish(d, "finished with no commits to merge", ctx, true, "done");
      return;
    }
    const mode = ctx.settings.merge ?? "pr";
    if (!(await resolveConflicts(d, ctx, wt, base))) return;
    await event(d, "status", null, `merging (${mode}): ${ahead} commit(s) on ${d.branch}`);
    if (mode === "local") {
      const r = await mergeLocal(ctx.conn, ctx.project.path, wt, { base, branch: d.branch! });
      if (!r.ok) { await needsYou(d, r.note); return; }
      await finish(d, r.note, ctx, true, "done");
      return;
    }
    const body = await prBody(d, ctx, { phase: "ready" });
    const how = mode === "pr-auto" ? "auto" : mode === "pr-merge" ? "now" : "open";
    const r = await mergePr(ctx.conn, wt, { base, branch: d.branch!, title: d.title, body, existing: d.pr, how });
    if (!r.ok) { await needsYou(d, r.note); return; }
    await update(d.id, (x) => { if (r.pr) x.pr = r.pr; });
    if (r.merged) await finish(d, r.note, ctx, true, "done");
    else await finish(d, r.note, ctx, false, "review");
  }

  /**
   * Before merging: update the base and check the branch merges cleanly into it. On a conflict, start a fresh
   * agent session that merges the base and resolves it, then check again; up to MAX_CONFLICT_SESSIONS sessions,
   * then needs-you. True when the merge can go ahead; false when the run stopped (needs-you, pause, cancel).
   */
  async function resolveConflicts(d: RunDoc, ctx: Ctx, wt: string, base: string): Promise<boolean> {
    const ref = await resolveBaseRef(ctx.conn, ctx.project.path, base, isPrMode(ctx));
    const check = async () => {
      try { return await conflictsWith(ctx.conn, wt, ref); } catch (e) {
        await needsYou(d, `could not check ${d.branch ?? "the branch"} for conflicts with ${ref}; the worktree is kept: ${(e as Error).message}`);
        return null;
      }
    };
    let c = await check();
    if (!c) return false;
    if (c.clean) return true;
    let files = c.files;
    let dirtyNote = "";
    for (let attempt = 1; attempt <= MAX_CONFLICT_SESSIONS; attempt++) {
      await event(d, "status", CONFLICT_STEP, `merge conflict with ${ref}: ${files.join(", ") || "(unnamed files)"}; resolving in a new session (attempt ${attempt} of ${MAX_CONFLICT_SESSIONS})`, { ref, files, attempt });
      const v = await conflictSession(await mustRead(d.id), ctx, wt, ref, files, attempt);
      // Never leave the worktree mid-merge, whatever the session did; the branch keeps every commit.
      if (await abortMerge(ctx.conn, wt)) await event(d, "status", CONFLICT_STEP, "aborted the merge the conflict session left in progress");
      if (v === "stop") return false;
      const now = await mustRead(d.id);
      if (now.state !== "running") return false;
      const dirty = await ctx.conn.exec(["git", "-C", wt, "status", "--porcelain"], { timeoutMs: 60_000 });
      const isDirty = dirty.code !== 0 || !!dirty.stdout.trim();
      dirtyNote = isDirty ? "; the worktree has uncommitted changes" : "";
      c = await check();
      if (!c) return false;
      if (!c.clean) files = c.files;
      if (c.clean && v === "RESOLVED" && !isDirty) {
        await event(d, "status", CONFLICT_STEP, `merged ${ref} into ${d.branch}; conflicts resolved`);
        return true;
      }
      const why = !c.clean ? "conflicts remain" : isDirty ? "the worktree is not clean" : v === null ? "no output" : `the session said ${v}`;
      await event(d, "status", CONFLICT_STEP, `conflict session ${attempt} did not resolve the merge: ${why}`);
    }
    await needsYou(d, `merge conflict with ${ref}${files.length ? ": " + files.join(", ") : ""}${dirtyNote}`);
    return false;
  }

  /**
   * One fresh harness session (no resume) that merges `ref` into the branch and resolves the conflicts.
   * Returns its verdict, null when it wrote no valid output, or "stop" when it was interrupted.
   */
  async function conflictSession(d: RunDoc, ctx: Ctx, wt: string, ref: string, files: string[], attempt: number): Promise<string | null | "stop"> {
    const runner = parseRunner(d.runner) ?? { harness: "claude-code" as HarnessId, model: "default", effort: "high" };
    let harness;
    try { harness = s.harnesses.get(runner.harness); } catch {
      await event(d, "error", CONFLICT_STEP, `unknown harness ${runner.harness}`);
      return null;
    }
    const outDir = `${wt}/.factory/run`;
    const k = d.history.filter((h) => h.step === CONFLICT_STEP).length + 1;
    const writes = `${CONFLICT_STEP}-${k}.md`;
    await ctx.conn.remove(`${outDir}/${writes}`).catch(() => {});
    const prompt = CONFLICT_PROMPT({
      runId: d.id, project: d.project, worktree: wt, branch: d.branch ?? "HEAD", baseRef: ref, files, outDir, writes,
      earlier: await earlierFiles(d, ctx), attempt, maxAttempts: MAX_CONFLICT_SESSIONS,
    });
    await update(d.id, (x) => {
      x.active = { step: CONFLICT_STEP, session: null, iteration: x.iteration };
      x.note = `resolving a merge conflict with ${ref}`;
    }, `${CONFLICT_STEP} started (${formatRunner(runner)}, attempt ${attempt}): ${files.join(", ")}`);
    await event(d, "step", CONFLICT_STEP, `${CONFLICT_STEP}: starting ${formatRunner(runner)}`, { runner: formatRunner(runner), attempt });
    const env = await runEnv(d, ctx, { FACTORY_STEP: CONFLICT_STEP, FACTORY_ITERATION: String(d.iteration) });
    await refreshRedactor(d.project);
    interrupts.delete(d.id);
    let spawned: Proc | null = null;
    const res = await runTurn(ctx.conn, harness, {
      runner, prompt, cwd: wt, resumeSession: null, readOnly: false, extraArgs: ctx.harnessArgs[runner.harness], allowedTools: ctx.allowedTools[runner.harness],
    }, {
      env,
      timeoutMs: TURN_TIMEOUT,
      onSpawn: (p) => { spawned = p; track(d.id, p); },
      onEvent: (ev) => onHarnessEvent(d.id, d.project, CONFLICT_STEP, runner.harness, ev),
    });
    untrack(d.id, spawned);
    const intr = interrupts.get(d.id);
    interrupts.delete(d.id);
    await update(d.id, (x) => { x.active = null; if (res.session) x.sessions[CONFLICT_STEP] = res.session; });
    if (intr) return "stop";
    if (res.code !== 0) await event(d, "error", CONFLICT_STEP, `${harness.versionCommand()[0]} exited ${res.code}${res.stderr.length ? ": " + res.stderr.slice(-5).join("\n") : ""}`);
    if ((await mustRead(d.id)).state !== "running") return "stop";
    const text = await ctx.conn.readFile(`${outDir}/${writes}`);
    if (text == null) {
      await update(d.id, (x) => { x.history.push({ step: CONFLICT_STEP, iteration: x.iteration, verdict: null, output: null, state: "failed", at: nowIso() }); }, `${CONFLICT_STEP} did not write ${writes}`);
      return null;
    }
    const redact = forRun(d.id, await refreshRedactor(d.project));
    await writeFile(join(await runDir(d.id), writes), redact(text), "utf8");
    const v = parseVerdict(text, CONFLICT_VERDICTS);
    await update(d.id, (x) => {
      x.history.push({ step: CONFLICT_STEP, iteration: x.iteration, verdict: v, output: writes, state: v === CONFLICT_VERDICTS[0] ? "done" : "failed", at: nowIso() });
    }, `${CONFLICT_STEP} → ${v ?? "no verdict"} (${writes})`);
    await event(d, "verdict", CONFLICT_STEP, `${CONFLICT_STEP}: ${v ?? "no verdict"}`, { verdict: v, output: writes });
    return v;
  }

  /** The PR description (see prbody.ts), redacted for this run: it is published to GitHub. */
  async function prBody(d: RunDoc, ctx: Ctx, status: PrStatus): Promise<string> {
    const dir = await runDir(d.id);
    const outputs: { step: string; text: string }[] = [];
    const seen = new Set<string>();
    for (const h of [...d.history].reverse()) {
      if (!h.output || seen.has(h.step) || h.state === "invalid") continue;
      seen.add(h.step);
      try { outputs.unshift({ step: h.step, text: await readFile(join(dir, h.output), "utf8") }); } catch { /* output gone */ }
    }
    const base = d.base_ref ?? d.base_branch ?? ctx.settings.base_branch ?? "main";
    const git = async (args: string[]): Promise<string | null> => {
      if (!d.worktree) return null;
      try {
        const r = await ctx.conn.exec(["git", "-C", d.worktree, ...args], { timeoutMs: 60_000 });
        return r.code === 0 ? r.stdout : null;
      } catch { return null; }
    };
    const [diffStat, commits] = await Promise.all([
      git(["diff", "--stat=200", `${base}...HEAD`]),
      git(["log", "--oneline", "--no-decorate", "-n", "500", `${base}..HEAD`]),
    ]);
    const checklist = await engine.checklist(d.id).catch(() => [] as CheckItem[]);
    const issue = ctx.task ? linkedIssue(ctx.task, ctx.project.repo) : null;
    const body = buildPrBody({ id: d.id, task: d.task, kind: d.kind, iteration: d.iteration, checks: d.checks, status, outputs, checklist, diffStat, commits, issue });
    return forRun(d.id, await refreshRedactor(d.project))(body);
  }

  /** After a step verdict, rewrite the description of the run's open PR. Best effort: never changes the run. */
  async function refreshPr(id: string, ctx: Ctx): Promise<void> {
    try {
      const d = await mustRead(id);
      if (!d.pr || !d.worktree) return;
      // A draft PR has never been marked ready: the run is still in its first pass, not working again.
      const draft = isPrMode(ctx) && d.branch ? (await findOpenPr(ctx.conn, d.worktree, d.branch))?.draft === true : false;
      const body = await prBody(d, ctx, { phase: draft ? "building" : "updating", step: d.step, iteration: d.iteration });
      const r = await editPrBody(ctx.conn, d.worktree, d.pr.number, body);
      if (r.ok) await event(d, "status", null, `PR #${d.pr.number} description refreshed`);
      else await event(d, "status", null, `PR #${d.pr.number} description not refreshed: ${r.error}`);
    } catch (e) {
      try { const d = await mustRead(id); await event(d, "status", null, `PR description not refreshed: ${(e as Error).message}`); } catch { /* run gone */ }
    }
  }

  /** Worktree cleanup and the card move happen before the state flips, so `done` is final when seen. */
  async function finish(d: RunDoc, note: string, ctx: Ctx, removeWt: boolean, card: TaskStatus): Promise<void> {
    if (removeWt && d.worktree) {
      await removeWorktree(ctx.conn, ctx.project.path, d.worktree).catch(() => {});
      await update(d.id, (x) => { x.worktree = null; }, "worktree removed");
    }
    await moveCard(d.project, d.task, card);
    await event(d, "status", null, `done: ${note}`);
    await update(d.id, (x) => { x.state = "done"; x.phase = "finished"; x.finished_at = nowIso(); x.waiting_on = null; x.active = null; x.pending = null; x.step = null; x.note = note; }, `done: ${note}`);
  }

  // ---------- control ----------

  /**
   * Registers a just-spawned process. A pause or cancel that landed before this point found nothing
   * to kill (stopProc is a no-op without a `procs` entry), so re-read the run and stop it here.
   */
  function track(id: string, p: Proc): void {
    let set = procs.get(id);
    if (!set) procs.set(id, (set = new Set()));
    set.add(p);
    if (stopping) {
      interrupts.set(id, "pause");
      p.kill("SIGTERM");
      void stopProc(id, "pause");
      return;
    }
    void store.read(id).then((r) => {
      const st = r?.doc.state;
      if (st === "running" || !procs.get(id)?.has(p)) return;
      void stopProc(id, st === "cancelled" ? "cancel" : "pause");
    }).catch(() => {});
  }

  function untrack(id: string, p: Proc | null): void {
    const set = procs.get(id);
    if (!set) return;
    if (p) set.delete(p);
    if (!set.size) procs.delete(id);
  }

  /** Stops every process of the run (all its review lanes at once). */
  async function stopProc(id: string, why: "pause" | "cancel" | "message"): Promise<void> {
    const set = procs.get(id);
    if (!set?.size) return;
    interrupts.set(id, why);
    await Promise.all([...set].map(async (p) => {
      p.kill("SIGTERM");
      const killer = setTimeout(() => p.kill("SIGKILL"), 5000);
      await p.exited.catch(() => 0);
      clearTimeout(killer);
    }));
  }

  /** The agent step a human message goes to: the step in flight, else the current/last agent step. */
  async function messageTarget(d: RunDoc): Promise<string | null> {
    if (d.active && d.active.step !== "preflight" && d.active.step !== CONFLICT_STEP) return d.active.step;
    let steps: Step[] = [];
    try { steps = await s.projects.steps(d.project); } catch { /* fall back to history */ }
    const kindOf = (f: string) => steps.find((x) => x.file === f)?.kind;
    if (d.step && kindOf(d.step) === "agent") return d.step;
    if (d.step && kindOf(d.step) === "human") {
      const h = steps.find((x) => x.file === d.step);
      if (h?.on_fail) return h.on_fail;
    }
    for (const h of [...d.history].reverse()) if (kindOf(h.step) === "agent") return h.step;
    return steps.find((x) => x.kind === "agent" && applies(x, d.kind))?.file ?? null;
  }

  async function writeFeedback(d: RunDoc, text: string, title: string): Promise<string> {
    const k = d.feedback + 1;
    const name = `feedback-${k}.md`;
    const body = `## Summary\n\n- ${title}\n\n## Feedback\n\n${text.trim()}\n`;
    await writeFile(join(await runDir(d.id), name), body, "utf8");
    if (d.worktree) {
      try { const conn = await s.hosts.connect(d.host); await conn.writeFile(`${d.worktree}/.factory/run/${name}`, body); } catch { /* the run folder copy is enough to show it */ }
    }
    await update(d.id, (x) => { x.feedback = k; }, `${title} (${name})`);
    await event(d, "status", d.step, `${title}: ${name}`);
    return name;
  }

  const engine: Engine = {
    async preflight(project, req) {
      validateDispatch(req);
      const ctx = await loadCtx(project, req.task, req.host);
      if (!ctx.task) throw notFound(`no task ${req.task} in ${project}`);
      const runner = req.runner ?? ctx.task.runner ?? ctx.settings.runner;
      const { result } = await computePreflight(ctx, { runner, taskSlug: req.task }, ctx.settings.preflight === "agent");
      return result;
    },

    async dispatch(project, req) {
      validateDispatch(req);
      const p = await s.projects.require(project);
      const task = await s.tasks.get(project, req.task);
      if (!task) throw notFound(`no task ${req.task} in ${project}`);
      const settings = await s.projects.settings(project);
      const host = req.host ?? p.host;
      if (!(await s.hosts.get(host))) throw badRequest(`no host ${host}`);
      const live = (await allDocs(project)).find((d) => d.task === task.slug && ACTIVE_RUN_STATES.includes(d.state));
      if (live) throw conflict(`task ${task.slug} already has an active run (${live.id})`);
      const kind = req.kind ?? task.kind ?? "task";
      const runner = req.runner ?? task.runner ?? settings.runner;
      const max = req.maxIterations ?? (kind === "goal" ? settings.goal_max_iterations : settings.max_iterations) ?? 4;
      const id = newId(project);
      const now = nowIso();
      const doc: RunDoc = {
        id, project, task: task.slug, title: task.title, kind, state: "queued",
        runner: formatRunner(runner), runner_override: req.runner ? formatRunner(req.runner) : null, host,
        step: null, iteration: 1, max_iterations: max, checks: null, branch: null, worktree: null,
        base_branch: settings.base_branch ?? "main", sessions: {}, waiting_on: null, pr: null,
        started_at: now, updated_at: now, finished_at: null, note: "queued",
        token: randomBytes(24).toString("hex"), phase: "preflight", history: [], scores: [], secrets: [],
        agent_secrets: [], agent_secrets_checked: false, pending: null, active: null, attempts: {}, feedback: 0,
        cost_usd: 0, tokens: 0, budget_usd: req.budgetUsd ?? null, approved: null, checklist_file: null,
      };
      await store.create(doc, `dispatched "${task.title}" (${kind}, ${formatRunner(runner)}, max ${max} iterations)`);
      tokens.set(doc.token, id);
      try { await s.tasks.setRun(project, task.slug, id); } catch (e) { console.warn(`[engine] setRun:`, (e as Error).message); }
      await moveCard(project, task.slug, "doing");
      emitRun(doc);
      await schedule();
      return summarize((await store.read(id))?.doc ?? doc);
    },

    async list(filter = {}) {
      const docs = await allDocs(filter.project);
      return docs
        .filter((d) => !filter.active || ACTIVE_RUN_STATES.includes(d.state))
        .map(summarize)
        .sort((a, b) => b.started_at.localeCompare(a.started_at));
    },

    async get(id) {
      const r = await store.read(id);
      if (!r) return null;
      const d = r.doc;
      const dir = await runDir(id);
      let steps: Step[] = [];
      try { steps = await s.projects.steps(d.project); } catch { /* project gone: history only */ }
      const known = new Set(steps.map((x) => x.file));
      const stepRows: RunStepStatus[] = [];
      const rowFor = async (file: string, kind: Step["kind"], st: Step | null): Promise<RunStepStatus> => {
        const hist = d.history.filter((h) => h.step === file && h.state !== "invalid");
        const last = hist.at(-1) ?? null;
        let state: RunStepStatus["state"];
        if (st && !applies(st, d.kind)) state = "skipped";
        else if (d.step === file && d.phase === "steps" && !TERMINAL.includes(d.state)) state = d.state === "running" ? "running" : "waiting";
        else if (last) state = last.state === "failed" ? "failed" : "done";
        else state = "waiting";
        let summary: string[] = [];
        if (last?.output) { try { summary = summaryBullets(await readFile(join(dir, last.output), "utf8")); } catch { /* missing */ } }
        const row: RunStepStatus = { file, kind, state, verdict: last?.verdict ?? null, iterations: hist.length, output: last?.output ?? null, summary };
        if (d.lanes?.step === file) row.lanes = d.lanes.items.map(({ session: _s, ...l }) => l);
        return row;
      };
      for (const st of steps) stepRows.push(await rowFor(st.file, st.kind, st));
      for (const h of d.history) if (!known.has(h.step)) { known.add(h.step); stepRows.push(await rowFor(h.step, "agent", null)); }
      let log: string[] = r.body.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
      if (log.length > 500) log = log.slice(-500);
      let questions: RunDetail["questions"];
      if (d.state === "needs-you" && !d.waiting_on?.human && d.step) {
        const stopOut = stepRows.find((row) => row.file === d.step)?.output;
        if (stopOut) {
          try {
            const parsed = parseQuestions(await readFile(join(dir, stopOut), "utf8"));
            if (parsed.length) questions = parsed;
          } catch { /* output file missing */ }
        }
      }
      return {
        run: summarize(d),
        steps: stepRows,
        checklist: await engine.checklist(id),
        iterations: d.scores,
        secrets: d.secrets,
        files: await store.files(id),
        screenshots: await store.screenshots(id),
        log,
        ...(questions ? { questions } : {}),
        branch: d.branch,
        worktree: d.worktree,
        cost: { usd: d.cost_usd || null, tokens: d.tokens || null },
      } satisfies RunDetail;
    },

    events: (id, after = 0) => store.events(id, after),

    async readOutput(id, name) {
      if (!SAFE_NAME.test(name) || name === "run.md" || name === "events.jsonl") throw badRequest("bad file name");
      const dir = await runDir(id);
      const file = insideRun(dir, name);
      if (!file) throw badRequest("bad file name");
      try { return await readFile(file, "utf8"); } catch { throw notFound(`no file ${name} in run ${id}`); }
    },

    async readScreenshot(id, output, name) {
      if (!SAFE_NAME.test(output) || !output.endsWith(".md") || !SHOT_FILE.test(name)) throw badRequest("bad screenshot name");
      await runDir(id);
      const shot = await store.screenshot(id, screenshotStem(output), name);
      if (!shot) throw notFound(`no screenshot ${name} for ${output} in run ${id}`);
      return shot;
    },

    async pause(id) {
      const d = await mustRead(id);
      if (d.state === "paused") return summarize(d);
      if (TERMINAL.includes(d.state)) throw conflict(`run is ${d.state}`);
      await update(id, (x) => {
        x.state = "paused";
        x.note = "paused";
        if (x.active && x.active.step !== "preflight") x.pending = { step: x.active.step, session: x.active.session, message: null };
      }, "paused");
      await stopProc(id, "pause");
      return summarize(await mustRead(id));
    },

    async resume(id) {
      const d = await mustRead(id);
      if (d.state === "running" || d.state === "queued") return summarize(d);
      if (TERMINAL.includes(d.state)) throw conflict(`run is ${d.state}`);
      if (d.state === "needs-you" && d.waiting_on?.human) throw conflict("this run waits for approve or reject");
      if (d.state === "waiting-secrets") {
        await engine.onSecretsChanged();
        return summarize(await mustRead(id));
      }
      const out = await wake(id, (x) => {
        if (x.state === "needs-you") regrant(x);
        if (x.budget_usd != null && x.cost_usd >= x.budget_usd) x.budget_usd = null;
      }, "resumed");
      return summarize(out);
    },

    async cancel(id) {
      const d = await mustRead(id);
      if (TERMINAL.includes(d.state) && d.state !== "done") return summarize(d);
      if (d.state === "done" && !d.pr) return summarize(d);
      await update(id, (x) => { x.state = "cancelled"; x.finished_at = nowIso(); x.waiting_on = null; x.pending = null; x.note = "cancelled"; }, "cancelled");
      await stopProc(id, "cancel");
      // The driver sees `cancelled` at its next read (a turn spawned after this is killed by track()).
      // Don't wait on it for long: it may be inside a slow git or network call.
      const drv = driving.get(id);
      if (drv) await Promise.race([drv.catch(() => {}), Bun.sleep(CANCEL_WAIT)]);
      await event(d, "status", null, "cancelled");
      if (d.state !== "done") await moveCard(d.project, d.task, "backlog");
      if (d.worktree) {
        try {
          const p = await s.projects.require(d.project);
          const conn = await s.hosts.connect(d.host);
          await removeWorktree(conn, p.path, d.worktree);
          await update(id, (x) => { x.worktree = null; }, "worktree removed (the branch is kept)");
        } catch (e) { console.warn(`[engine] ${id}: remove worktree:`, (e as Error).message); }
      }
      return summarize(await mustRead(id));
    },

    async approve(id, note) {
      const d = await mustRead(id);
      if (d.state !== "needs-you") throw conflict(`run is ${d.state}, not waiting for you`);
      if (d.waiting_on?.human) {
        let steps: Step[] = [];
        try { steps = await s.projects.steps(d.project); } catch (e) {
          console.warn(`[engine] approve ${id}: cannot read steps, moving the card to doing:`, (e as Error).message);
        }
        const idx = d.step ? steps.findIndex((x) => x.file === d.step) : -1;
        const rp = reviewPoint(steps, d.kind);
        // Approving a step past the review point: the run is still under review, keep the card there.
        const stayInReview = rp >= 0 && idx >= rp;
        const out = await wake(id, (x) => { x.approved = x.step; x.note = "approved"; }, `approved${note ? `: ${note}` : ""}`);
        if (!stayInReview) await moveCard(d.project, d.task, "doing");
        return summarize(out);
      }
      // Approving any other stop means "carry on past this step as if it passed".
      let steps: Step[] = [];
      try { steps = await s.projects.steps(d.project); } catch { /* none */ }
      const idx = d.step ? steps.findIndex((x) => x.file === d.step) : -1;
      const out = await wake(id, (x) => {
        if (x.phase === "preflight") { x.phase = "steps"; x.agent_secrets_checked = true; }
        else if (x.phase === "steps" && idx >= 0) {
          x.history.push({ step: steps[idx].file, iteration: x.iteration, verdict: "APPROVE", output: null, state: "done", at: nowIso() });
          x.step = steps[idx + 1]?.file ?? null;
          if (!x.step) x.phase = "merge";
        }
        x.note = "approved by you";
      }, `approved past ${d.step ?? d.phase}${note ? `: ${note}` : ""}`);
      return summarize(out);
    },

    async reject(id, why) {
      const d = await mustRead(id);
      if (d.state !== "needs-you") throw conflict(`run is ${d.state}, not waiting for you`);
      let steps: Step[] = [];
      try { steps = await s.projects.steps(d.project); } catch { /* none */ }
      const st = steps.find((x) => x.file === d.step);
      if (d.waiting_on?.human && st?.on_fail) {
        await writeFeedback(d, why || "Rejected without a reason.", `rejected at ${st.file}`);
        const target = st.on_fail;
        const out = await wake(id, (x) => {
          x.history.push({ step: st.file, iteration: x.iteration, verdict: "REJECT", output: null, state: "failed", at: nowIso() });
          x.iteration += 1;
          regrant(x);
          x.step = target;
          x.note = `rejected: ${why}`.slice(0, 300);
        }, `rejected → back to ${target}`);
        await moveCard(d.project, d.task, "doing");
        return summarize(out);
      }
      await update(id, (x) => { x.note = `rejected: ${why}`.slice(0, 300); }, `rejected: ${why}`);
      await writeFeedback(d, why || "Rejected without a reason.", "rejected");
      const out = await engine.cancel(id);
      await update(id, (x) => { x.note = `rejected: ${why}`.slice(0, 300); });
      return { ...out, note: `rejected: ${why}`.slice(0, 300) };
    },

    async message(id, text) {
      if (!text || !text.trim()) throw badRequest("message text is empty");
      const d = await mustRead(id);
      if (d.state === "failed" || d.state === "cancelled" || (d.state === "done" && !d.pr)) throw conflict(`run is ${d.state}`);
      if (d.state === "done" && !d.worktree) throw conflict("run is done and its worktree is gone");
      const target = await messageTarget(d);
      if (!target) throw conflict("this run has no agent step to send a message to");
      // The column the card belongs in once the run resumes at `target` (same rule as the step-entry sync).
      let msgSteps: Step[] = [];
      try { msgSteps = await s.projects.steps(d.project); } catch (e) {
        console.warn(`[engine] message ${id}: cannot read steps, moving the card to doing:`, (e as Error).message);
      }
      const rp = reviewPoint(msgSteps, d.kind);
      const resumeCol: TaskStatus = rp >= 0 && msgSteps.findIndex((x) => x.file === target) >= rp ? "review" : "doing";
      const name = await writeFeedback(d, text, "message from you");
      const fresh = await mustRead(id);
      const msg = resumeMessage("feedback", fresh.worktree ? `${text.trim()}\n\n(Saved as ${fresh.worktree}/.factory/run/${name}.)` : text.trim());
      const pending = { step: target, session: fresh.active?.step === target ? fresh.active.session : (fresh.sessions[target] ?? null), message: msg };
      if (fresh.state === "running") {
        await update(id, (x) => { x.pending = pending; x.step = target; if (x.phase !== "steps") x.phase = "steps"; });
        await stopProc(id, "message");
        return summarize(await mustRead(id));
      }
      if (fresh.state === "waiting-secrets") {
        // The message answers the wait: close the requests it was on and resume now, with the message.
        const open = (await s.secrets.requests("open").catch(() => [])).filter((r) => r.run === id);
        const waited = [...new Set([...(fresh.waiting_on?.secrets ?? []), ...open.map((r) => r.name)])];
        const usable = await Promise.all(waited.map(async (n) => (await s.secrets.status(n, fresh.project).catch(() => "missing")) === "granted"));
        const names = waited.filter((_, i) => !usable[i]);
        const ready = waited.filter((_, i) => usable[i]);
        answering.add(id);
        try {
          for (const r of open) {
            // Still open but usable now: settle it as granted (so the resumed turn's env has it), else close it.
            const close = names.includes(r.name)
              ? s.secrets.deny(r.id)
              : s.secrets.request({ name: r.name, project: r.project, run: r.run, task: r.task, harness: r.harness, why: r.why });
            await close.catch((e) => console.warn(`[engine] message ${id}: close request ${r.id}:`, (e as Error).message));
          }
        } finally { answering.delete(id); }
        const preflight = fresh.phase === "preflight";
        const out = await wake(id, (x) => {
          const message = [
            names.length ? answeredInstead(names) : null, ready.length && !preflight ? nowAvailable(ready) : null,
            preflight ? null : x.pending?.message, msg,
          ].filter(Boolean).join("\n\n");
          x.pending = !preflight && x.pending ? { ...x.pending, message } : { ...pending, message };
          // Past preflight without the secrets it waited for, as approving would; the steps before `target` still run.
          if (preflight) { x.phase = "steps"; x.agent_secrets_checked = true; }
          x.note = "message from you";
        }, `resuming ${preflight ? "past preflight" : (fresh.pending?.step ?? target)} with your message${names.length ? `; no longer waiting for ${names.join(", ")}` : ""}`);
        if (names.length) await event(fresh, "secret", fresh.step, `answered with a message instead: no longer waiting for ${names.join(", ")}`, { names });
        return summarize(out);
      }
      const out = await wake(id, (x) => {
        x.pending = pending;
        x.step = target;
        x.phase = "steps";
        x.approved = null;
        regrant(x);
        x.note = "message from you";
      }, `resuming ${target} with your message`);
      // Moving to the same column the resumed loop's syncCard targets, so their order doesn't matter.
      if (d.state === "done" || d.waiting_on?.human) await moveCard(d.project, d.task, resumeCol);
      return summarize(out);
    },

    async onSecretsChanged() {
      const docs = (await allDocs()).filter((d) => d.state === "waiting-secrets");
      if (!docs.length) return;
      const all = await s.secrets.requests().catch(() => []);
      for (const d of docs) {
        redactors.delete(d.project);
        if (answering.has(d.id)) continue;   // message() is resuming it
        const mine = all.filter((r) => r.run === d.id);
        const names = d.waiting_on?.secrets ?? [];
        if (mine.some((r) => r.state === "open" && names.includes(r.name))) continue;
        const statuses = await Promise.all(names.map(async (n) => [n, await s.secrets.status(n, d.project).catch(() => "missing")] as const));
        const denied = names.filter((n) => mine.some((r) => r.name === n && r.state === "denied") && !statuses.some(([m, st]) => m === n && st === "granted"));
        const notReady = statuses.filter(([, st]) => st !== "granted").map(([n]) => n);
        if (d.phase === "preflight") {
          if (denied.length) { await needsYou(d, `secret denied: ${denied.join(", ")}`, (x) => { x.waiting_on = null; }); continue; }
          if (notReady.length) continue;
          await wake(d.id, () => {}, `secrets available: ${names.join(", ")}`);
          continue;
        }
        const ok = names.filter((n) => !notReady.includes(n));
        const parts: string[] = [];
        if (ok.length) parts.push(nowAvailable(ok));
        if (notReady.length) parts.push(`${notReady.map((n) => `\`${n}\``).join(", ")} ${notReady.length > 1 ? "were" : "was"} not granted. Finish without ${notReady.length > 1 ? "them" : "it"} if you can, and say in your output what could not be done.`);
        const msg = resumeMessage("secrets", parts.join(" "));
        await wake(d.id, (x) => {
          if (x.pending) x.pending.message = [msg, x.pending.message].filter(Boolean).join("\n\n");
        }, ok.length ? `secrets granted: ${ok.join(", ")}` : `secrets not granted: ${notReady.join(", ")}`);
        await event(d, "secret", d.step, parts.join(" "));
      }
    },

    async start() {
      for (const d of await allDocs()) {
        if (d.state !== "running") continue;
        await update(d.id, (x) => {
          x.state = "paused";
          x.note = "interrupted by an app restart; resume to continue";
          if (x.active && x.active.step !== "preflight") x.pending = { step: x.active.step, session: x.active.session, message: null };
          x.active = null;
        }, "interrupted by an app restart");
      }
      await schedule();
    },

    async shutdown() {
      stopping = true;
      await schedChain.catch(() => {});
      const ids = new Set<string>([...procs.keys(), ...driving.keys()]);
      for (const d of await allDocs()) {
        if (d.state === "running") ids.add(d.id);
      }
      await Promise.all([...ids].map(async (id) => {
        try {
          const r = await store.read(id);
          if (r && r.doc.state === "running") {
            await update(id, (x) => {
              x.state = "paused";
              x.note = "interrupted by an app restart; resume to continue";
              if (x.active && x.active.step !== "preflight") x.pending = { step: x.active.step, session: x.active.session, message: null };
              x.active = null;
            }, "interrupted by an app restart");
          }
        } catch { /* best effort during shutdown */ }
        await stopProc(id, "pause").catch(() => {});
      }));
      const live = [...driving.values()];
      if (live.length) await Promise.race([Promise.allSettled(live), Bun.sleep(6_000)]);
      if (procs.size) {
        await Promise.all([...procs.keys()].map((id) => stopProc(id, "pause").catch(() => {})));
      }
    },

    async checklist(id) {
      const r = await store.read(id);
      if (!r) return [];
      const d = r.doc;
      if (d.checklist_file) {
        try { return parseChecks(await readFile(join(await runDir(id), d.checklist_file), "utf8")); } catch { /* fall through */ }
      }
      if (d.kind !== "goal") return [];
      const verify = await s.projects.verifyChecklist(d.project).catch(() => [] as string[]);
      const task = await s.tasks.get(d.project, d.task).catch(() => null);
      return [...verify, ...(task?.doneWhen ?? [])].map((text): CheckItem => ({ text, state: "pending", note: null }));
    },

    async runForToken(token) {
      if (!token) return null;
      let id = tokens.get(token);
      if (!id) { await allDocs(); id = tokens.get(token); }
      if (!id) return null;
      const r = await store.read(id);
      // A token dies with its run: done, failed and cancelled runs answer nothing.
      return r && r.doc.token === token && !TERMINAL.includes(r.doc.state) ? summarize(r.doc) : null;
    },

    async idle() {
      for (;;) {
        await schedChain;
        const live = [...driving.values()];
        if (!live.length) return;
        await Promise.allSettled(live);
      }
    },
  };
  return engine;
}

export function validateDispatch(req: DispatchRequest): void {
  if (!req || typeof req.task !== "string" || !req.task) throw badRequest("dispatch needs a task slug");
  if (req.kind !== undefined && req.kind !== "task" && req.kind !== "goal") throw badRequest("kind must be task or goal");
  if (req.runner !== undefined) {
    const r = req.runner;
    if (!r || !HARNESS_IDS.includes(r.harness) || typeof r.model !== "string" || !r.model || !EFFORTS.includes(r.effort)) throw badRequest("bad runner");
  }
  if (req.maxIterations !== undefined && !(Number.isInteger(req.maxIterations) && req.maxIterations >= 1 && req.maxIterations <= 100)) throw badRequest("maxIterations must be 1..100");
  if (req.budgetUsd != null && !(typeof req.budgetUsd === "number" && req.budgetUsd > 0)) throw badRequest("budgetUsd must be positive");
  if (req.host !== undefined && (typeof req.host !== "string" || !SLUG.test(req.host))) throw badRequest("bad host");
}

export { HttpError };
