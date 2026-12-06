// Pure board logic: columns, filter, moves (drag, keyboard) and card progress. No DOM, no Solid.
import type { HarnessId, ProjectSettings, RunSummary, Runner, Step, Task, TaskKind, TaskPatch, TaskStatus } from "../shared/model.ts";
import { ACTIVE_RUN_STATES, TASK_STATUSES } from "../shared/model.ts";
import { clip, safeUrl } from "./format.ts";

export type BoardFilter = "all" | "task" | "goal";
export const BOARD_FILTERS: { key: BoardFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "task", label: "Tasks" },
  { key: "goal", label: "Goal loops" },
];

export const COLUMNS: { key: TaskStatus; label: string }[] = [
  { key: "ideas", label: "Ideas" },
  { key: "backlog", label: "Backlog" },
  { key: "doing", label: "Doing" },
  { key: "review", label: "Review" },
  { key: "done", label: "Done" },
];

export const matchesFilter = (t: Task, f: BoardFilter): boolean => f === "all" || t.kind === f;

/** Column order: `order` ascending, then title for ties. */
export const byOrder = (a: Task, b: Task): number => a.order - b.order || a.title.localeCompare(b.title);

export function groupColumns(tasks: Task[], filter: BoardFilter = "all"): Record<TaskStatus, Task[]> {
  const out = Object.fromEntries(TASK_STATUSES.map((s) => [s, [] as Task[]])) as Record<TaskStatus, Task[]>;
  for (const t of tasks) if (matchesFilter(t, filter) && out[t.status]) out[t.status].push(t);
  for (const s of TASK_STATUSES) out[s].sort(byOrder);
  return out;
}

/** Drop target: the card goes into `status`, right before `before` (null = at the end). */
export interface Move { slug: string; status: TaskStatus; before: string | null }

export interface MoveResult {
  tasks: Task[];
  /** The PATCH body for the moved card: its column and 0-based position in the full column. */
  patch: { status: TaskStatus; order: number };
  changed: boolean;
}

/**
 * Applies a move to the full task list (not the filtered view, so `before` keeps the card's place
 * among hidden cards too). Renumbers the source and destination columns 0..n-1.
 * Unchanged tasks keep their object identity.
 */
export function applyMove(tasks: Task[], m: Move): MoveResult | null {
  const moving = tasks.find((t) => t.slug === m.slug);
  if (!moving) return null;
  const dest = tasks.filter((t) => t.status === m.status && t.slug !== m.slug).sort(byOrder);
  let idx = m.before ? dest.findIndex((t) => t.slug === m.before) : dest.length;
  if (idx < 0) idx = dest.length;
  const oldCol = tasks.filter((t) => t.status === moving.status).sort(byOrder);
  const changed = moving.status !== m.status || oldCol.findIndex((t) => t.slug === m.slug) !== idx;
  if (!changed) return { tasks, patch: { status: m.status, order: idx }, changed: false };

  const placed: Task = { ...moving, status: m.status, order: idx };
  dest.splice(idx, 0, placed);
  const next = new Map<string, Task>();
  dest.forEach((t, i) => next.set(t.slug, t.order === i ? t : { ...t, order: i }));
  if (moving.status !== m.status) {
    tasks.filter((t) => t.status === moving.status && t.slug !== m.slug).sort(byOrder)
      .forEach((t, i) => { if (t.order !== i) next.set(t.slug, { ...t, order: i }); });
  }
  return { tasks: tasks.map((t) => next.get(t.slug) ?? t), patch: { status: m.status, order: idx }, changed: true };
}

/**
 * Keyboard move from the card's place in the visible (filtered) board:
 * left/right = neighbouring column (keeps the row where possible), up/down = swap with the visible neighbour.
 */
export function keyboardMove(tasks: Task[], slug: string, dir: "left" | "right" | "up" | "down", filter: BoardFilter = "all"): Move | null {
  const cols = groupColumns(tasks, filter);
  const t = tasks.find((x) => x.slug === slug);
  if (!t) return null;
  const col = cols[t.status];
  const i = col.findIndex((x) => x.slug === slug);
  if (dir === "up") {
    if (i <= 0) return null;
    return { slug, status: t.status, before: col[i - 1].slug };
  }
  if (dir === "down") {
    if (i < 0 || i >= col.length - 1) return null;
    return { slug, status: t.status, before: col[i + 2]?.slug ?? null };
  }
  const ci = TASK_STATUSES.indexOf(t.status) + (dir === "left" ? -1 : 1);
  if (ci < 0 || ci >= TASK_STATUSES.length) return null;
  const target = cols[TASK_STATUSES[ci]];
  return { slug, status: TASK_STATUSES[ci], before: target[Math.max(0, i)]?.slug ?? null };
}

// ---------- card state ----------

export type CardTone = "running" | "blocked" | "ready" | "done" | "idle";

export const isActiveRun = (r: RunSummary | null | undefined): r is RunSummary => !!r && ACTIVE_RUN_STATES.includes(r.state);

/** True when the run only waits for an approve/reject click. */
export const awaitsApproval = (r: RunSummary | null | undefined): boolean =>
  !!r && r.state === "needs-you" && !!r.waiting_on?.human && !r.waiting_on?.secrets?.length;

/** The harness a card shows: its run's runner, else the card's own runner, else the project default (so Backlog cards show it too). */
export const cardHarness = (t: Pick<Task, "run" | "runner">, projectRunner: Runner | null | undefined): HarnessId | null =>
  (t.run?.runner ?? t.runner ?? projectRunner)?.harness ?? null;

/**
 * A live-now tile: `needs` (ember ping, ember step text) for any run waiting on the user; `edge` (ember border)
 * only when the run waits for an approve click. A run waiting on a secret keeps the normal border.
 */
export function liveTile(r: RunSummary): { needs: boolean; edge: boolean } {
  const needs = r.state === "needs-you" || r.state === "waiting-secrets";
  return { needs, edge: awaitsApproval(r) };
}

export function cardTone(t: Task): CardTone {
  const r = t.run;
  if (!r) return t.status === "done" ? "done" : "idle";
  if (r.state === "running" || r.state === "queued") return "running";
  if (awaitsApproval(r)) return "ready";
  if (r.state === "waiting-secrets" || r.state === "needs-you") return "blocked";
  if (r.state === "done" || t.status === "done") return "done";
  return "idle";
}

export type Seg = "done" | "live" | "blocked" | "fail" | "todo";

export interface CardProgress {
  mode: "checks" | "steps";
  segs: Seg[];
  label: string;
  count: string;
}

/** Stage pips for a task run, or the goal checklist for a goal loop. Null when there is nothing to show. */
export function cardProgress(t: Task, steps: Step[] | undefined): CardProgress | null {
  const r = t.run;
  const live = r?.state === "running";
  const blocked = r?.state === "waiting-secrets" || (r?.state === "needs-you" && !awaitsApproval(r));
  if (t.kind === "goal") {
    const total = r?.checks?.total ?? t.doneWhen.length;
    if (!total) return null;
    const passed = r?.state === "done" ? total : Math.min(total, r?.checks?.passed ?? 0);
    const segs: Seg[] = Array.from({ length: total }, (_, i) =>
      i < passed ? "done" : i === passed && live ? "live" : i === passed && blocked ? "blocked" : "todo");
    const label = r ? (r.state === "done" ? "all checks pass" : `factory-verification · iteration ${r.iteration}`) : "factory-verification";
    return { mode: "checks", segs, label, count: `${passed}/${total}` };
  }
  if (!r || !steps?.length) return null;
  const relevant = steps.filter((s) => s.when === "always" || s.when === r.kind);
  if (!relevant.length) return null;
  const n = relevant.length;
  const all = r.state === "done";
  const approve = awaitsApproval(r);
  let at = r.step ? relevant.findIndex((s) => s.file === r.step) : 0;
  if (at < 0) at = 0;
  const segs: Seg[] = relevant.map((_, i) => {
    if (all || i < at) return "done";
    if (i > at) return "todo";
    if (approve) return "done";
    if (live) return "live";
    if (blocked) return "blocked";
    if (r.state === "failed") return "fail";
    return "todo";
  });
  const done = segs.filter((s) => s === "done").length;
  const label = all ? "all steps passed" : approve ? "approve" : relevant[at]?.name ?? "";
  return { mode: "steps", segs, label, count: `${done}/${n}` };
}


// ---------- attention ----------

export const HEADLINE_MAX = 90;

/** A short, actionable line for a run that waits on the user. */
export interface Attention {
  headline: string;
  /** The full engine note, or null when it adds nothing beyond the headline. */
  detail: string | null;
  action: "approve" | "secrets" | "answer" | "resume";
}

const stepName = (file: string): string => file.replace(/^\d+-/, "").replace(/\.md$/, "");

/** Maps the engine's notes (engine.ts, git.ts) to a short headline. Unknown notes: first clause, clipped. */
function noteHeadline(note: string): string {
  let m: RegExpMatchArray | null;
  if ((m = note.match(/^out of iterations \((\d+\/\d+)\)/))) return `Out of iterations (${m[1]})`;
  if (/^budget of \$/.test(note)) return "Budget reached";
  if ((m = note.match(/^merge conflict with (\S+?)(?::|$|\s)/))) return clip(`Merge conflict with ${m[1]}`, HEADLINE_MAX);
  if (/^push failed|^gh pr\b[^\n]*?failed|auto-merge failed|^PR #\d+ open; [^\n]*failed/.test(note)) return "Couldn't push or open the PR";
  if (/^interrupted by an app restart/.test(note)) return "Interrupted by an app restart";
  if ((m = note.match(/^(\S+\.md) said (\S+)\s*$/))) return clip(`${stepName(m[1])} said ${m[2]}`, HEADLINE_MAX);
  if ((m = note.match(/^secret denied: ([^\n]*)/))) return clip(`Secret denied: ${m[1]}`, HEADLINE_MAX);
  const first = note.split(/: |\n/)[0] ?? note;
  const head = clip(first, HEADLINE_MAX);
  return head ? head.charAt(0).toUpperCase() + head.slice(1) : "Needs you";
}

export function attention(r: RunSummary | null | undefined): Attention | null {
  if (!r || (r.state !== "needs-you" && r.state !== "waiting-secrets")) return null;
  const note = (r.note ?? "").trim();
  const detailOf = (headline: string): string | null => {
    if (!note) return null;
    const norm = (s: string) => s.toLowerCase().replace(/[\s.…]+$/, "");
    return norm(note) === norm(headline) ? null : note;
  };
  if (awaitsApproval(r)) return { headline: "Ready for your approval", detail: null, action: "approve" };
  const secrets = r.waiting_on?.secrets ?? [];
  if (r.state === "waiting-secrets" || secrets.length) {
    const headline = secrets.length
      ? clip(`Needs ${secrets.length === 1 ? "secret" : "secrets"} ${secrets.join(", ")}`, HEADLINE_MAX)
      : "Needs secrets";
    const d = detailOf(headline);
    return { headline, detail: d && /^waiting for secrets:/.test(d) ? null : d, action: "secrets" };
  }
  const qCount = r.waiting_on?.questions ?? 0;
  if (qCount > 0) {
    const who = r.step ? stepName(r.step) : "agent";
    const headline = clip(`${who} has ${qCount} ${qCount === 1 ? "question" : "questions"}`, HEADLINE_MAX);
    return { headline, detail: detailOf(headline), action: "answer" };
  }
  const headline = note ? noteHeadline(note) : "Needs you";
  return { headline, detail: detailOf(headline), action: "resume" };
}

/** What the run page's "Pull request" panel shows: the PR link once the run has one, else a note on when it will. */
export type PrPanel = { url: string; number: number } | { note: string };

export function prPanel(r: RunSummary, merge: ProjectSettings["merge"] | undefined): PrPanel {
  const url = safeUrl(r.pr?.url);
  if (r.pr && url) return { url, number: r.pr.number };
  if ((merge ?? "pr") === "local") return { note: "This project merges locally; no pull request." };
  if (r.state === "failed" || r.state === "cancelled") return { note: "No pull request was opened." };
  return { note: "Opens when the run reaches merge." };
}

// ---------- card edits ----------

/** What the card sheet's edit form holds: the fields a user can change in place. */
export interface CardDraft { title: string; kind: TaskKind; body: string }

export const TITLE_MAX = 300;

export const cardDraft = (t: Task): CardDraft => ({ title: t.title, kind: t.kind, body: t.body });

/** Title as the server stores it: trimmed, inner whitespace collapsed to one space. */
export const normalizeTitle = (s: string): string => s.trim().replace(/\s+/g, " ");

/**
 * The PATCH for a draft: only the fields that changed (null when nothing did), or the reason the
 * draft can't be saved. The body is sent exactly as typed.
 */
export function cardEditPatch(t: Task, d: CardDraft): { patch: TaskPatch | null; error: string | null } {
  const title = normalizeTitle(d.title);
  if (!title) return { patch: null, error: "Give the card a title." };
  if (title.length > TITLE_MAX) return { patch: null, error: `Keep the title under ${TITLE_MAX} characters.` };
  const patch: TaskPatch = {};
  if (title !== t.title) patch.title = title;
  if (d.kind !== t.kind) patch.kind = d.kind;
  if (d.body !== t.body) patch.body = d.body;
  return { patch: Object.keys(patch).length ? patch : null, error: null };
}

/** True when saving the draft would change the card. */
export const draftDirty = (t: Task, d: CardDraft): boolean =>
  normalizeTitle(d.title) !== t.title || d.kind !== t.kind || d.body !== t.body;
