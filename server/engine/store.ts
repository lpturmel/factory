import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CheckRunResult,
  CiGateResult,
  DiffSummary,
  DispatchMergeOverride,
  MergePolicy,
  ReviewResult,
  RoleRunners,
  RunDetail,
  RunEventRecord,
  RunIterationRecord,
  RunStage,
  RunStatus,
  RunSummary,
  RunTimelineEntry,
  ScreenshotItem,
  SpecQuestion,
  TaskMode,
} from "../../shared/types.ts";
import { appendJsonl, readJsonl, readMd, withLock, writeFileAtomic, writeMdAtomic } from "../core/md.ts";
import { projectRunsDir, runDir, runEventsPath, runMdPath, runsRootDir } from "../core/paths.ts";
import { bus } from "../core/bus.ts";

export interface StoredRunData {
  retryAt?: number;
  retryStage?: boolean;
  specAnswers?: string;
  lastFailure?: string;
  conflictHead?: string;
  resolvingConflict?: boolean;
  costUsd?: number;
  schemaVersion?: number;
  id: string;
  project: string;
  projectName: string;
  taskSlug: string;
  taskTitle: string;
  mode: TaskMode;
  stage: RunStage;
  status: RunStatus;
  iteration: number;
  maxIterations: number;
  mergePolicy: MergePolicy | null;
  mergeOverride: DispatchMergeOverride;
  scopeReason: string | null;
  downgradedByReviewer: boolean;
  mergedVia: "auto-merged" | "approved" | null;
  currentActivity: string | null;
  blockerReason: string | null;
  branch: string;
  baseRef: string;
  worktree: string | null;
  prUrl: string | null;
  prNumber: number | null;
  ciPushedSha?: string | null;
  issueNumber: number | null;
  activePid: number | null;
  sessions: Partial<Record<RunStage, string>>;
  runners: RoleRunners;
  whatChanged: string[];
  definitionOfDone: string[];
  diffSummary: DiffSummary | null;
  screenshots: ScreenshotItem[];
  questions: SpecQuestion[];
  checksPassed: number;
  checksTotal: number;
  checklistPassed: number;
  checklistTotal: number;
  userFeedback: string[];
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

function parseTimeline(body: string): RunTimelineEntry[] {
  const out: RunTimelineEntry[] = [];
  for (const line of body.split(/\r?\n/)) {
    const m = /^-\s+\[([^\]]+)\]\s+\[([^\]]+)\]\s+(.+)$/.exec(line.trim());
    if (m) {
      out.push({ at: m[1], stage: m[2] as RunStage | "system", message: m[3] });
    }
  }
  return out;
}

function formatTimeline(entries: RunTimelineEntry[]): string {
  return entries.map((e) => `- [${e.at}] [${e.stage}] ${e.message}`).join("\n");
}

export function toRunSummary(data: StoredRunData): RunSummary {
  return {
    id: data.id,
    costUsd: data.costUsd,
    project: data.project,
    projectName: data.projectName,
    taskSlug: data.taskSlug,
    taskTitle: data.taskTitle,
    mode: data.mode,
    stage: data.stage,
    status: data.status,
    iteration: data.iteration,
    maxIterations: data.maxIterations,
    mergePolicy: data.mergePolicy,
    mergeOverride: data.mergeOverride,
    scopeReason: data.scopeReason,
    downgradedByReviewer: data.downgradedByReviewer,
    mergedVia: data.mergedVia,
    currentActivity: data.currentActivity,
    blockerReason: data.blockerReason,
    branch: data.branch,
    prUrl: data.prUrl,
    prNumber: data.prNumber,
    issueNumber: data.issueNumber,
    checksPassed: data.checksPassed,
    checksTotal: data.checksTotal,
    checklistPassed: data.checklistPassed,
    checklistTotal: data.checklistTotal,
    diffSummary: data.diffSummary,
    screenshots: data.screenshots,
    questions: data.questions,
    startedAt: data.startedAt,
    updatedAt: data.updatedAt,
    finishedAt: data.finishedAt,
  };
}

export function loadStoredRun(projectSlug: string, runId: string): { data: StoredRunData; timeline: RunTimelineEntry[] } | null {
  const parsed = readMd<Record<string, any>>(runMdPath(projectSlug, runId));
  if (!parsed) return null;
  const d = parsed.data;
  const VALID_STATUSES: RunStatus[] = [
    "queued",
    "running",
    "needs-input",
    "ready-for-review",
    "blocked",
    "interrupted",
    "done",
    "cancelled",
  ];
  // Ignore legacy v3 run.md files (which used `state:` instead of `status:` and lacked `taskSlug`)
  if (d.schemaVersion !== 4 && (!VALID_STATUSES.includes(d.status) || !d.taskSlug)) {
    return null;
  }
  const data: StoredRunData = {
    schemaVersion: 4,
    retryAt: d.retryAt,
    retryStage: d.retryStage,
    specAnswers: d.specAnswers,
    lastFailure: d.lastFailure,
    conflictHead: d.conflictHead,
    resolvingConflict: d.resolvingConflict,
    id: String(d.id ?? runId),
    costUsd: typeof d.costUsd === "number" ? d.costUsd : undefined,
    project: String(d.project ?? projectSlug),
    projectName: String(d.projectName ?? projectSlug),
    taskSlug: String(d.taskSlug ?? ""),
    taskTitle: String(d.taskTitle ?? ""),
    mode: (d.mode === "goal" ? "goal" : "normal") as TaskMode,
    stage: (d.stage ?? "spec") as RunStage,
    status: d.status as RunStatus,
    iteration: Number(d.iteration ?? 1),
    maxIterations: Number(d.maxIterations ?? 3),
    mergePolicy: d.mergePolicy ?? null,
    mergeOverride: d.mergeOverride ?? "auto",
    scopeReason: d.scopeReason ?? null,
    downgradedByReviewer: Boolean(d.downgradedByReviewer),
    mergedVia: d.mergedVia ?? null,
    currentActivity: d.currentActivity ?? null,
    blockerReason: d.blockerReason ?? null,
    branch: String(d.branch ?? ""),
    baseRef: String(d.baseRef ?? "main"),
    worktree: d.worktree ?? null,
    prUrl: d.prUrl ?? null,
    prNumber: typeof d.prNumber === "number" ? d.prNumber : null,
    ciPushedSha: typeof d.ciPushedSha === "string" ? d.ciPushedSha : null,
    issueNumber: typeof d.issueNumber === "number" ? d.issueNumber : null,
    activePid: typeof d.activePid === "number" ? d.activePid : null,
    sessions: d.sessions ?? {},
    runners: d.runners,
    whatChanged: Array.isArray(d.whatChanged) ? d.whatChanged : [],
    definitionOfDone: Array.isArray(d.definitionOfDone) ? d.definitionOfDone.map(String) : [],
    diffSummary: d.diffSummary ?? null,
    screenshots: Array.isArray(d.screenshots) ? d.screenshots : [],
    questions: Array.isArray(d.questions) ? d.questions : [],
    checksPassed: Number(d.checksPassed ?? 0),
    checksTotal: Number(d.checksTotal ?? 0),
    checklistPassed: Number(d.checklistPassed ?? 0),
    checklistTotal: Number(d.checklistTotal ?? 0),
    userFeedback: Array.isArray(d.userFeedback) ? d.userFeedback : [],
    startedAt: String(d.startedAt ?? new Date().toISOString()),
    updatedAt: String(d.updatedAt ?? new Date().toISOString()),
    finishedAt: d.finishedAt ?? null,
  };
  return { data, timeline: parseTimeline(parsed.body) };
}

export async function saveStoredRun(
  data: StoredRunData,
  timeline: RunTimelineEntry[],
  emitEvent = true,
): Promise<void> {
  await withLock(`run:${data.project}:${data.id}`, () => {
    data.schemaVersion = 4;
    data.updatedAt = new Date().toISOString();
    writeMdAtomic(runMdPath(data.project, data.id), data as unknown as Record<string, unknown>, formatTimeline(timeline));
  });
  if (emitEvent) {
    bus.emit({ type: "run:updated", run: toRunSummary(data) });
  }
}

export async function updateRun(
  projectSlug: string,
  runId: string,
  mutate: (data: StoredRunData, timeline: RunTimelineEntry[]) => void,
  emitEvent = true,
): Promise<StoredRunData> {
  return withLock(`run:${projectSlug}:${runId}`, () => {
    const loaded = loadStoredRun(projectSlug, runId);
    if (!loaded) throw new Error(`Run not found: ${projectSlug}/${runId}`);
    mutate(loaded.data, loaded.timeline);
    loaded.data.updatedAt = new Date().toISOString();
    writeMdAtomic(
      runMdPath(projectSlug, runId),
      loaded.data as unknown as Record<string, unknown>,
      formatTimeline(loaded.timeline),
    );
    if (emitEvent) {
      bus.emit({ type: "run:updated", run: toRunSummary(loaded.data) });
    }
    return loaded.data;
  });
}

export function findRunLocation(runId: string): { projectSlug: string; runId: string } | null {
  const root = runsRootDir();
  if (!existsSync(root)) return null;
  for (const proj of readdirSync(root)) {
    const p = runMdPath(proj, runId);
    if (existsSync(p)) return { projectSlug: proj, runId };
  }
  return null;
}

export function listRuns(filter?: { project?: string; status?: RunStatus }): RunSummary[] {
  const root = runsRootDir();
  if (!existsSync(root)) return [];
  const projects = filter?.project ? [filter.project] : readdirSync(root);
  const out: RunSummary[] = [];
  for (const proj of projects) {
    const pDir = projectRunsDir(proj);
    if (!existsSync(pDir)) continue;
    for (const runId of readdirSync(pDir)) {
      const loaded = loadStoredRun(proj, runId);
      if (!loaded) continue;
      if (filter?.status && loaded.data.status !== filter.status) continue;
      out.push(toRunSummary(loaded.data));
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function loadIterations(projectSlug: string, runId: string, maxIter: number): RunIterationRecord[] {
  const dir = runDir(projectSlug, runId);
  const items: RunIterationRecord[] = [];
  for (let i = 1; i <= Math.max(1, maxIter); i++) {
    const checksPath = join(dir, `checks-${i}.json`);
    const reviewPath = join(dir, `review-${i}.json`);
    const ciPath = join(dir, `ci-${i}.json`);
    const buildPath = join(dir, `build-${i}.md`);
    let checks: CheckRunResult | undefined;
    let review: ReviewResult | undefined;
    let ci: CiGateResult | undefined;
    let buildSummary: string | undefined;
    if (existsSync(checksPath)) {
      try {
        checks = JSON.parse(readFileSync(checksPath, "utf8")) as CheckRunResult;
      } catch {
        // ignore
      }
    }
    if (existsSync(reviewPath)) {
      try {
        review = JSON.parse(readFileSync(reviewPath, "utf8")) as ReviewResult;
      } catch {
        // ignore
      }
    }
    if (existsSync(ciPath)) {
      try {
        ci = JSON.parse(readFileSync(ciPath, "utf8")) as CiGateResult;
      } catch {
        // ignore
      }
    }
    if (existsSync(buildPath)) {
      buildSummary = readFileSync(buildPath, "utf8").trim();
    }
    if (checks || review || ci || buildSummary) {
      items.push({ iteration: i, buildSummary, checks, review, ci });
    }
  }
  return items;
}

export function loadRunDetail(runId: string): RunDetail | null {
  const loc = findRunLocation(runId);
  if (!loc) return null;
  const loaded = loadStoredRun(loc.projectSlug, loc.runId);
  if (!loaded) return null;
  const dir = runDir(loc.projectSlug, loc.runId);
  const specPath = join(dir, "spec.md");
  const specText = existsSync(specPath) ? readFileSync(specPath, "utf8") : null;
  const iterations = loadIterations(loc.projectSlug, loc.runId, loaded.data.iteration);
  const latestChecks = [...iterations].reverse().find((x) => x.checks)?.checks ?? null;
  const latestReview = [...iterations].reverse().find((x) => x.review)?.review ?? null;
  const latestCi = [...iterations].reverse().find((x) => x.ci)?.ci ?? null;

  return {
    ...toRunSummary(loaded.data),
    worktree: loaded.data.worktree,
    runners: loaded.data.runners,
    specText,
    definitionOfDone: loaded.data.definitionOfDone,
    whatChanged: loaded.data.whatChanged,
    latestChecks,
    latestReview,
    latestCi,
    iterations,
    timeline: loaded.timeline,
  };
}

export function saveRunFile(projectSlug: string, runId: string, filename: string, content: string): void {
  const dir = runDir(projectSlug, runId);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(join(dir, filename), content);
}

export function readRunLogFile(runId: string, relPath: string): string | null {
  if (relPath.includes("..") || relPath.startsWith("/")) return null;
  const loc = findRunLocation(runId);
  if (!loc) return null;
  const full = join(runDir(loc.projectSlug, loc.runId), relPath);
  if (!existsSync(full)) return null;
  return readFileSync(full, "utf8");
}

const eventCounters = new Map<string, number>();

export function appendRunEvent(
  projectSlug: string,
  runId: string,
  stage: RunStage | "system",
  kind: RunEventRecord["kind"],
  text: string,
  iteration?: number,
): RunEventRecord {
  const path = runEventsPath(projectSlug, runId);
  let seq = eventCounters.get(runId);
  if (seq === undefined) {
    seq = readJsonl(path).length;
  }
  seq += 1;
  eventCounters.set(runId, seq);

  const event: RunEventRecord = {
    iteration,
    seq,
    at: new Date().toISOString(),
    stage,
    kind,
    text,
  };
  appendJsonl(path, event);
  bus.emit({ type: "run:event", runId, event });
  return event;
}

export function readRunEvents(runId: string, afterSeq = 0): RunEventRecord[] {
  const loc = findRunLocation(runId);
  if (!loc) return [];
  const all = readJsonl<RunEventRecord>(runEventsPath(loc.projectSlug, loc.runId));
  return afterSeq > 0 ? all.filter((e) => e.seq > afterSeq) : all;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deterministic startup crash recovery:
 * Scans every run in `queued` or `running` state. If its recorded subprocess PID is gone,
 * transitions it to `interrupted` with a clear message so it appears in Overview with 1-click Resume.
 */
export async function reconcileInterruptedRuns(): Promise<number> {
  const root = runsRootDir();
  if (!existsSync(root)) return 0;
  let recovered = 0;
  for (const proj of readdirSync(root)) {
    const pDir = projectRunsDir(proj);
    if (!existsSync(pDir)) continue;
    for (const runId of readdirSync(pDir)) {
      const loaded = loadStoredRun(proj, runId);
      if (!loaded) continue;
      const { status, activePid, stage } = loaded.data;
      if (status !== "running" && status !== "queued") continue;
      if (activePid && isPidAlive(activePid)) continue;

      await updateRun(proj, runId, (d, tl) => {
        d.status = "interrupted";
        d.activePid = null;
        d.currentActivity = null;
        d.blockerReason = `Server restarted while in ${stage} stage. Click Resume to continue cleanly.`;
        tl.push({
          at: new Date().toISOString(),
          stage: "system",
          message: `Recovered after restart (was ${status} in ${stage}); marked interrupted for resume.`,
        });
      });
      recovered++;
    }
  }
  return recovered;
}
