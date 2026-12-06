// Scheduled cards helpers: which cards show on the Scheduled page, in what order, and how next/last read.
import { describe, expect, test } from "bun:test";
import type { RunSummary, Task, TaskSchedule } from "../../src/shared/model.ts";
import { dayFraction, historyLabel, inText, isHourly, lastTone, nextRunText, nextShort, nextUp, runHistory, scheduleTitle, scheduledCards, todayMarks, whenText } from "../../src/data/schedule.ts";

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

// ---------- Scheduled page helpers ----------
// Local dates (new Date(y, m, d, h, min)) so these pass in any time zone.
const L = (d: number, h: number, min = 0) => new Date(2026, 11, d, h, min); // December 2026; the 2nd is a Wednesday
const iso = (d: number, h: number, min = 0) => L(d, h, min).toISOString();
const LNOW = L(2, 14, 3).getTime();
const run = (o: Partial<RunSummary> & { task: string; started_at: string }): RunSummary => ({
  id: `r-${o.task}-${o.started_at}`, project: "p", title: o.task, kind: "task", state: "done", runner: { harness: "claude-code", model: "default", effort: "medium" },
  host: "local", step: null, iteration: 1, max_iterations: 1, checks: null, waiting_on: null, pr: null, updated_at: o.started_at, finished_at: null, note: "", cost: { usd: null, tokens: null }, ...o,
} as RunSummary);

describe("inText", () => {
  test("minutes only, hours and minutes, whole hours, under a minute", () => {
    expect(inText(57 * 60_000)).toBe("in 57m");
    expect(inText((2 * 60 + 57) * 60_000 + 30_000)).toBe("in 2h 57m");
    expect(inText(3 * 3600_000)).toBe("in 3h");
    expect(inText(30_000)).toBe("in <1m");
  });
});

describe("nextShort", () => {
  test("off, invalid, overdue and never", () => {
    expect(nextShort(sched({ enabled: false }), LNOW)).toEqual({ text: "Paused", tone: "paused" });
    expect(nextShort(sched({ error: "hour: 25", enabled: false }), LNOW)).toEqual({ text: "invalid", tone: "invalid" });
    expect(nextShort(sched({ next_at: iso(2, 13) }), LNOW)).toEqual({ text: "due now", tone: "due" });
    expect(nextShort(sched({ next_at: null }), LNOW)).toEqual({ text: "never", tone: "never" });
  });
  test("later today reads as a countdown", () => {
    expect(nextShort(sched({ next_at: iso(2, 17) }), LNOW)).toEqual({ text: "in 2h 57m", tone: "soon" });
  });
  test("tomorrow, this week, then a date", () => {
    expect(nextShort(sched({ next_at: iso(3, 9) }), LNOW)).toEqual({ text: "Tomorrow 09:00", tone: "later" });
    expect(nextShort(sched({ next_at: iso(4, 22) }), LNOW)).toEqual({ text: "Fri 22:00", tone: "later" });
    expect(nextShort(sched({ next_at: iso(8, 7, 5) }), LNOW)).toEqual({ text: "Tue 07:05", tone: "later" });
    expect(nextShort(sched({ next_at: iso(9, 9) }), LNOW)).toEqual({ text: "Dec 9 09:00", tone: "later" });
  });
});

describe("runHistory", () => {
  const runs = [
    run({ task: "a", started_at: iso(1, 1), state: "done" }),
    run({ task: "a", started_at: iso(1, 2), state: "failed" }),
    run({ task: "a", started_at: iso(1, 3), state: "needs-you" }),
    run({ task: "a", started_at: iso(1, 4), state: "waiting-secrets" }),
    run({ task: "a", started_at: iso(1, 0), state: "cancelled" }),
    run({ task: "a", started_at: iso(1, 6), state: "done" }),
    run({ task: "a", started_at: iso(1, 7), state: "done" }),
    run({ task: "a", started_at: iso(2, 9), state: "running" }),
    run({ task: "a", started_at: iso(1, 5), state: "done", project: "other" }),
    run({ task: "b", started_at: iso(2, 8), state: "failed" }),
  ];
  test("the 7 newest runs of that card, oldest first, by tone", () => {
    expect(runHistory(runs, "p", "a").map((d) => d.tone)).toEqual(["done", "failed", "needs", "needs", "done", "done", "live"]);
  });
  test("pads to 7 with empty slots and says so in the label", () => {
    const h = runHistory(runs, "p", "b");
    expect(h.map((d) => d.tone)).toEqual(["failed", "empty", "empty", "empty", "empty", "empty", "empty"]);
    expect(historyLabel(h)).toBe("Last 7 runs: failed");
    expect(historyLabel(runHistory(runs, "p", "none"))).toBe("Last 7 runs: no runs yet");
    expect(historyLabel(runHistory(runs, "p", "a"))).toBe("Last 7 runs: passed, failed, needed you, needed you, passed, passed, running");
  });
});

describe("dayFraction and isHourly", () => {
  test("start of day is 0, noon is half, other days are null", () => {
    expect(dayFraction(L(2, 0).getTime(), LNOW)).toBe(0);
    expect(dayFraction(iso(2, 12), LNOW)).toBeCloseTo(0.5, 5);
    expect(dayFraction(L(1, 23, 59).getTime(), LNOW)).toBeNull();
    expect(dayFraction(L(3, 0).getTime(), LNOW)).toBeNull();
  });
  test("every hour or more often is hourly; daily is not", () => {
    expect(isHourly("0 * * * *", LNOW)).toBe(true);
    expect(isHourly("*/15 * * * *", LNOW)).toBe(true);
    expect(isHourly("0 9 * * *", LNOW)).toBe(false);
    expect(isHourly("0 */2 * * *", LNOW)).toBe(false);
    expect(isHourly("not cron", LNOW)).toBe(false);
  });
});

describe("todayMarks and nextUp", () => {
  const cards = [
    task("deps", sched({ cron: "0 2 * * *", next_at: iso(3, 2) }), "Nightly deps"),
    task("triage", sched({ cron: "0 9 * * 1-5", next_at: iso(3, 9) }), "Inbox triage"),
    task("flaky", sched({ cron: "0 17 * * 1-5", next_at: iso(2, 17) }), "Flaky sweep"),
    task("sync", sched({ cron: "0 * * * *", next_at: iso(2, 15) }), "Sync issues"),
    task("paused", sched({ cron: "0 20 * * *", enabled: false, next_at: iso(2, 20) }), "Paused one"),
    task("plain", null, "Plain"),
  ];
  const runs = [
    run({ task: "deps", started_at: iso(2, 2), state: "done" }),
    run({ task: "triage", started_at: iso(2, 9), state: "needs-you" }),
    run({ task: "flaky", started_at: iso(2, 11), state: "failed" }),
    run({ task: "flaky", started_at: iso(1, 17), state: "done" }), // yesterday
    run({ task: "sync", started_at: iso(2, 13), state: "done" }), // hourly: no dot
    run({ task: "plain", started_at: iso(2, 10), state: "done" }), // not scheduled
    run({ task: "deps", started_at: iso(2, 2), state: "done", project: "other" }), // another project's card
  ];
  test("today's runs of scheduled cards, then what's coming up later today", () => {
    const { marks, hourly } = todayMarks(cards, runs, LNOW);
    expect(marks.map((m) => [m.tone, m.title])).toEqual([
      ["ran", "Nightly deps · passed"],
      ["needs", "Inbox triage · needs you"],
      ["failed", "Flaky sweep · failed"],
      ["next", "Flaky sweep · 17:00"],
    ]);
    expect(marks[0].at).toBeCloseTo(2 / 24, 1);
    expect(hourly).toEqual(["Sync issues"]);
  });
  test("an off schedule or one due tomorrow gets no coming-up dot", () => {
    const { marks } = todayMarks(cards.filter((t) => t.slug !== "flaky"), [], LNOW);
    expect(marks).toEqual([]);
  });
  test("the earliest on schedule, due now, or nothing", () => {
    expect(nextUp(cards, LNOW)).toBe("Next: Sync issues in 57m");
    expect(nextUp([task("late", sched({ next_at: iso(2, 13) }), "Late one"), ...cards], LNOW)).toBe("Due now: Late one");
    expect(nextUp([cards[4], cards[5]], LNOW)).toBe("Nothing scheduled");
  });
});
