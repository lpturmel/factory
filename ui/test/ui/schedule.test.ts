// Scheduled cards helpers: which cards show on the Scheduled page, in what order, and how next/last read.
import { describe, expect, test } from "bun:test";
import type { Task, TaskSchedule } from "../../src/shared/model.ts";
import { lastTone, nextRunText, scheduleTitle, scheduledCards, whenText } from "../../src/data/schedule.ts";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const sched = (o: Partial<TaskSchedule> = {}): TaskSchedule => ({ cron: "0 9 * * *", enabled: true, next_at: "2026-12-03T09:00:00Z", last_at: null, last: null, error: null, ...o });
const task = (slug: string, schedule: TaskSchedule | null, title = slug): Task => ({
  slug, project: "p", file: `.factory/backlog/${slug}.md`, title, status: "backlog", kind: "task", order: 0, runner: null, secrets: [],
  source: null, sourceUrl: null, author: null, body: "", doneWhen: [], run: null, updated_at: "2026-12-01T10:00:00Z", schedule,
});

describe("scheduledCards", () => {
  test("drops cards without a schedule", () => {
    expect(scheduledCards([task("a", null), task("b", sched())]).map((t) => t.slug)).toEqual(["b"]);
    expect(scheduledCards([task("a", null)])).toEqual([]);
  });

  test("on cards by next run, then off ones, then invalid ones, each by title", () => {
    const list = [
      task("bad-b", sched({ error: "hour: 25", next_at: null }), "Zeta bad"),
      task("off-b", sched({ enabled: false }), "Off two"),
      task("late", sched({ next_at: "2026-12-05T09:00:00Z" }), "Alpha late"),
      task("bad-a", sched({ error: "minute: 99", enabled: false, next_at: null }), "Alpha bad"),
      task("never", sched({ next_at: null }), "Aaa never"),
      task("soon", sched({ next_at: "2026-12-02T13:00:00Z" }), "Zulu soon"),
      task("off-a", sched({ enabled: false, next_at: "2026-12-02T12:30:00Z" }), "Off one"),
      task("plain", null),
    ];
    expect(scheduledCards(list).map((t) => t.slug)).toEqual(["soon", "late", "never", "off-a", "off-b", "bad-a", "bad-b"]);
  });

  test("on cards with the same next run fall back to title", () => {
    const list = [task("b", sched(), "Beta"), task("a", sched(), "Alpha")];
    expect(scheduledCards(list).map((t) => t.slug)).toEqual(["a", "b"]);
  });
});

describe("nextRunText", () => {
  test("due now when the next run is in the past or now", () => {
    expect(nextRunText(sched({ next_at: "2026-12-02T11:00:00Z" }), NOW)).toBe("due now");
    expect(nextRunText(sched({ next_at: "2026-12-02T12:00:00Z" }), NOW)).toBe("due now");
  });
  test("a date when it is in the future", () => {
    expect(nextRunText(sched(), NOW)).toBe(whenText("2026-12-03T09:00:00Z"));
  });
  test("never when no date matches", () => {
    expect(nextRunText(sched({ next_at: null }), NOW)).toBe("never (no matching date)");
  });
  test("nothing when off or invalid", () => {
    expect(nextRunText(sched({ enabled: false }), NOW)).toBeNull();
    expect(nextRunText(sched({ error: "hour: 25" }), NOW)).toBeNull();
  });
});

describe("lastTone and scheduleTitle", () => {
  test("failed is rose, skipped is ember, dispatched is plain", () => {
    expect(lastTone(sched({ last: "failed: no runner" }))).toBe("rose");
    expect(lastTone(sched({ last: "skipped: already running" }))).toBe("ember");
    expect(lastTone(sched({ last: "dispatched r-1" }))).toBeUndefined();
    expect(lastTone(sched())).toBeUndefined();
  });
  test("title says the schedule, off, or the error", () => {
    expect(scheduleTitle(sched({ enabled: false }))).toEndWith(" (off)");
    expect(scheduleTitle(sched({ error: "hour: 25" }))).toBe("Schedule: hour: 25");
  });
});
