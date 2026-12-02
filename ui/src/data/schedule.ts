// Scheduled cards: which cards repeat, in what order, and how their next/last firing reads.
// Pure (no Solid) so the Scheduled page, the card sheet and the tests share it.
import { describeCron } from "../shared/cron.ts";
import type { Task, TaskSchedule } from "../shared/model.ts";

export const whenText = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function scheduleTitle(s: TaskSchedule): string {
  if (s.error) return `Schedule: ${s.error}`;
  return `${describeCron(s.cron)}${s.enabled ? "" : " (off)"}`;
}

/** 0: on and valid, 1: off, 2: invalid. */
const rank = (s: TaskSchedule) => (s.error ? 2 : s.enabled ? 0 : 1);
const nextKey = (s: TaskSchedule) => (s.next_at ? Date.parse(s.next_at) : Number.POSITIVE_INFINITY);

/** Cards with a schedule: on ones first by next run, then off ones, then invalid ones, each by title. */
export function scheduledCards(tasks: Task[]): Task[] {
  return tasks.filter((t) => t.schedule).sort((a, b) => {
    const sa = a.schedule!, sb = b.schedule!;
    const r = rank(sa) - rank(sb);
    if (r) return r;
    if (rank(sa) === 0) {
      const n = nextKey(sa) - nextKey(sb);
      if (n) return n;
    }
    return a.title.localeCompare(b.title);
  });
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
