// Scheduled cards: which cards repeat, in what order, and how their next/last firing reads; plus the Scheduled
// page's Today strip and Last 7 history. Pure (no Solid, `now` passed in) so the page, the card sheet and the
// tests share it. Times are browser-local.
import { describeCron, nextAfter } from "../shared/cron.ts";
import type { RunState, RunSummary, Task, TaskSchedule } from "../shared/model.ts";

export const whenText = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function scheduleTitle(s: TaskSchedule): string {
  if (s.error) return `Schedule: ${s.error}`;
  return `${describeCron(s.cron)}${s.enabled ? "" : " (off)"}`;
}

/** 0: on and valid, 1: off, 2: invalid. */
const rank = (s: TaskSchedule) => (s.error ? 2 : s.enabled ? 0 : 1);
const nextKey = (s: TaskSchedule) => (s.next_at ? Date.parse(s.next_at) : Number.POSITIVE_INFINITY);

/** Order of scheduled cards: on ones first by next run, then off ones, then invalid ones, each by title. */
export function compareScheduled(a: Task, b: Task): number {
  const sa = a.schedule!, sb = b.schedule!;
  const r = rank(sa) - rank(sb);
  if (r) return r;
  if (rank(sa) === 0) {
    const n = nextKey(sa) - nextKey(sb);
    if (n) return n;
  }
  return a.title.localeCompare(b.title);
}

/** Cards with a schedule: on ones first by next run, then off ones, then invalid ones, each by title. */
export function scheduledCards(tasks: Task[]): Task[] {
  return tasks.filter((t) => t.schedule).sort(compareScheduled);
}

/** When the schedule fires next, or null when it is off or invalid. */
export function nextRunText(s: TaskSchedule, now: number): string | null {
  if (!s.enabled || s.error) return null;
  if (!s.next_at) return "never (no matching date)";
  return Date.parse(s.next_at) <= now ? "due now" : whenText(s.next_at);
}

/** Tone of the last firing: rose when it failed, ember when it was skipped. */
export function lastTone(s: TaskSchedule): "rose" | "ember" | undefined {
  if (s.last?.startsWith("failed")) return "rose";
  if (s.last?.startsWith("skipped")) return "ember";
  return undefined;
}

// ---------- Scheduled page: times ----------

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => String(n).padStart(2, "0");
const toMs = (t: string | number) => (typeof t === "number" ? t : Date.parse(t));

/** "09:00" in local time. */
export const hhmm = (t: string | number) => { const d = new Date(toMs(t)); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

/** Local midnight starting the day of `now`, and the next one (a DST day is 23 or 25 hours long). */
export function dayBounds(now: number): [number, number] {
  const d = new Date(now);
  return [new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()];
}

/** "in 2h 57m", "in 57m", "in 3h", "in <1m". */
export function inText(ms: number): string {
  if (ms < 60_000) return "in <1m";
  const m = Math.floor(ms / 60_000), h = Math.floor(m / 60), r = m % 60;
  if (!h) return `in ${m}m`;
  return r ? `in ${h}h ${r}m` : `in ${h}h`;
}

export type NextTone = "soon" | "later" | "paused" | "due" | "never" | "invalid";

/** The Next cell: "in 2h 57m" today, "Tomorrow 09:00", "Fri 22:00" this week, "Dec 14 09:00" later. */
export function nextShort(s: TaskSchedule, now: number): { text: string; tone: NextTone } {
  if (s.error) return { text: "invalid", tone: "invalid" };
  if (!s.enabled) return { text: "Paused", tone: "paused" };
  if (!s.next_at) return { text: "never", tone: "never" };
  const t = Date.parse(s.next_at);
  if (t <= now) return { text: "due now", tone: "due" };
  const [, end] = dayBounds(now);
  if (t < end) return { text: inText(t - now), tone: "soon" };
  const [, end2] = dayBounds(end);
  const d = new Date(t);
  if (t < end2) return { text: `Tomorrow ${hhmm(t)}`, tone: "later" };
  const n = new Date(now);
  const weekEnd = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 7).getTime();
  if (t < weekEnd) return { text: `${DAYS[d.getDay()]} ${hhmm(t)}`, tone: "later" };
  return { text: `${MONTHS[d.getMonth()]} ${d.getDate()} ${hhmm(t)}`, tone: "later" };
}

// ---------- Scheduled page: Last 7 ----------

export type HistTone = "done" | "failed" | "needs" | "live" | "empty";
export interface HistDot { tone: HistTone; label: string }

const HIST: Record<RunState, HistDot> = {
  done: { tone: "done", label: "passed" },
  cancelled: { tone: "done", label: "cancelled" },
  paused: { tone: "done", label: "paused" },
  failed: { tone: "failed", label: "failed" },
  "needs-you": { tone: "needs", label: "needed you" },
  "waiting-secrets": { tone: "needs", label: "needed you" },
  running: { tone: "live", label: "running" },
  queued: { tone: "live", label: "queued" },
};

/** The card's `n` most recent runs, oldest first, padded with empty slots up to `n`. */
export function runHistory(runs: RunSummary[], project: string, task: string, n = 7): HistDot[] {
  const mine = runs.filter((r) => r.project === project && r.task === task)
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at)).slice(-n);
  const out = mine.map((r) => HIST[r.state] ?? { tone: "done" as const, label: r.state });
  while (out.length < n) out.push({ tone: "empty", label: "" });
  return out;
}

export function historyLabel(dots: HistDot[]): string {
  const said = dots.filter((d) => d.tone !== "empty").map((d) => d.label);
  return `Last ${dots.length} runs: ${said.length ? said.join(", ") : "no runs yet"}`;
}

// ---------- Scheduled page: Today strip ----------

/** Where `t` falls in the local day of `now`, 0..1; null when it is another day. */
export function dayFraction(t: string | number, now: number): number | null {
  const ms = toMs(t);
  const [start, end] = dayBounds(now);
  if (!Number.isFinite(ms) || ms < start || ms >= end) return null;
  return (ms - start) / (end - start);
}

/** True when the cron fires every hour or more often: its next 24 firings all fall within 24 hours. */
export function isHourly(cron: string, now: number): boolean {
  let t = new Date(now);
  for (let i = 0; i < 24; i++) {
    const n = nextAfter(cron, t);
    if (!n || n.getTime() > now + 24 * 3600_000) return false;
    t = n;
  }
  return true;
}

export type MarkTone = "ran" | "needs" | "failed" | "next";
export interface TodayMark { at: number; tone: MarkTone; title: string }

const live = (s: TaskSchedule) => s.enabled && !s.error;

/**
 * The Today strip's dots: today's runs of scheduled cards at their start time, and each on schedule's next
 * firing when it is later today. Schedules that fire hourly or more often get no dots; they are listed instead.
 */
export function todayMarks(cards: Task[], runs: RunSummary[], now: number): { marks: TodayMark[]; hourly: string[] } {
  const hourlyCards = cards.filter((t) => t.schedule && live(t.schedule) && isHourly(t.schedule.cron, now));
  const skip = new Set(hourlyCards.map((t) => `${t.project}\n${t.slug}`));
  const byKey = new Map(cards.filter((t) => t.schedule).map((t) => [`${t.project}\n${t.slug}`, t]));
  const marks: TodayMark[] = [];
  for (const r of runs) {
    const key = `${r.project}\n${r.task}`;
    const card = byKey.get(key);
    if (!card || skip.has(key) || Date.parse(r.started_at) > now) continue;
    const at = dayFraction(r.started_at, now);
    if (at == null) continue;
    const tone: MarkTone = r.state === "failed" ? "failed" : r.state === "needs-you" || r.state === "waiting-secrets" ? "needs" : "ran";
    const word = tone === "failed" ? "failed" : tone === "needs" ? "needs you" : HIST[r.state]?.label ?? r.state;
    marks.push({ at, tone, title: `${card.title} · ${word}` });
  }
  for (const t of cards) {
    const s = t.schedule;
    if (!s || !live(s) || !s.next_at || skip.has(`${t.project}\n${t.slug}`) || Date.parse(s.next_at) <= now) continue;
    const at = dayFraction(s.next_at, now);
    if (at != null) marks.push({ at, tone: "next", title: `${t.title} · ${hhmm(s.next_at)}` });
  }
  marks.sort((a, b) => a.at - b.at);
  return { marks, hourly: hourlyCards.map((t) => t.title) };
}

/** The Today heading's line: the earliest on schedule. */
export function nextUp(cards: Task[], now: number): string {
  const on = cards.filter((t) => t.schedule && live(t.schedule) && t.schedule.next_at)
    .sort((a, b) => Date.parse(a.schedule!.next_at!) - Date.parse(b.schedule!.next_at!));
  const first = on[0];
  if (!first) return "Nothing scheduled";
  const t = Date.parse(first.schedule!.next_at!);
  return t <= now ? `Due now: ${first.title}` : `Next: ${first.title} ${inText(t - now)}`;
}
