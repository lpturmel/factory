// Dates are built with local-time constructors so these pass in any TZ.
import { describe, expect, test } from "bun:test";
import { cronToPreset, describeCron, nextAfter, parseCron, presetToCron, type CronPreset } from "../../src/shared/cron.ts";

const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s);
const next = (expr: string, from: Date) => nextAfter(expr, from)?.getTime() ?? null;

describe("parseCron", () => {
  test("accepts every syntax form", () => {
    for (const e of ["* * * * *", "*/5 * * * *", "0 9 * * *", "0,30 9-17 * * 1-5", "0-30/10 * * * *", "5/15 * * * *", "0 0 1,15 * *", "0 0 * 1-12/3 7", "  0  9 * * 0 "]) {
      expect(parseCron(e).ok, e).toBe(true);
    }
    const p = parseCron("0-30/10 */6 1,15 2-3 1-5");
    if (!p.ok) throw new Error(p.error);
    expect(p.cron.minute.flatMap((v, i) => (v ? [i] : []))).toEqual([0, 10, 20, 30]);
    expect(p.cron.hour.flatMap((v, i) => (v ? [i] : []))).toEqual([0, 6, 12, 18]);
    expect(p.cron.dom.flatMap((v, i) => (v ? [i] : []))).toEqual([1, 15]);
    expect(p.cron.month.flatMap((v, i) => (v ? [i] : []))).toEqual([2, 3]);
    expect(p.cron.dow.flatMap((v, i) => (v ? [i] : []))).toEqual([1, 2, 3, 4, 5]);
  });

  test("7 is Sunday", () => {
    const p = parseCron("0 0 * * 7");
    if (!p.ok) throw new Error(p.error);
    expect(p.cron.dow[0]).toBe(true);
  });

  test("returns readable errors and never throws", () => {
    const cases: [unknown, RegExp][] = [
      ["", /5 fields/], [null, /5 fields/], [42, /5 fields/], ["* * * *", /got 4/], ["* * * * * *", /got 6/],
      ["60 * * * *", /minute: 60 is out of range/], ["* 24 * * *", /hour: 24/], ["* * 0 * *", /day of month: 0/], ["* * 32 * *", /day of month/],
      ["* * * 13 *", /month: 13/], ["* * * * 8", /day of week: 8/], ["abc * * * *", /minute: "abc" is not a number/],
      ["5-1 * * * *", /goes backwards/], ["*/0 * * * *", /out of range/], ["1,,2 * * * *", /empty list item/], ["*/5/2 * * * *", /more than one/],
      ["-1 * * * *", /not a number/], ["1-2-3 * * * *", /not a range/],
    ];
    for (const [e, re] of cases) {
      const p = parseCron(e);
      expect(p.ok, String(e)).toBe(false);
      if (!p.ok) expect(p.error, String(e)).toMatch(re);
    }
  });
});

describe("nextAfter", () => {
  test("every 5 minutes is strictly after", () => {
    expect(next("*/5 * * * *", at(2026, 12, 1, 10, 0))).toBe(at(2026, 12, 1, 10, 5).getTime());
    expect(next("*/5 * * * *", at(2026, 12, 1, 10, 3, 30))).toBe(at(2026, 12, 1, 10, 5).getTime());
    expect(next("* * * * *", at(2026, 12, 1, 10, 3, 59))).toBe(at(2026, 12, 1, 10, 4).getTime());
  });

  test("daily at 09:00 before and after", () => {
    expect(next("0 9 * * *", at(2026, 12, 1, 8, 59))).toBe(at(2026, 12, 1, 9, 0).getTime());
    expect(next("0 9 * * *", at(2026, 12, 1, 9, 0))).toBe(at(2026, 12, 2, 9, 0).getTime());
    expect(next("0 9 * * *", at(2026, 12, 1, 12, 0))).toBe(at(2026, 12, 2, 9, 0).getTime());
  });

  test("weekly across a week boundary, 7 as Sunday", () => {
    // 2026-12-01 is a Tuesday.
    expect(at(2026, 12, 1).getDay()).toBe(2);
    expect(next("0 9 * * 1", at(2026, 12, 1, 10, 0))).toBe(at(2026, 12, 7, 9, 0).getTime());
    expect(next("30 8 * * 7", at(2026, 12, 1))).toBe(at(2026, 12, 6, 8, 30).getTime());
    expect(next("30 8 * * 0", at(2026, 12, 1))).toBe(at(2026, 12, 6, 8, 30).getTime());
  });

  test("month and year rollover", () => {
    expect(next("0 0 1 * *", at(2026, 12, 15))).toBe(at(2027, 1, 1).getTime());
    expect(next("15 10 31 * *", at(2026, 11, 1))).toBe(at(2026, 12, 31, 10, 15).getTime());
    expect(next("0 12 29 2 *", at(2026, 3, 1))).toBe(at(2028, 2, 29, 12, 0).getTime());
  });

  test("day of month OR day of week when both are restricted", () => {
    // The 15th or any Monday: from Tue Dec 1, Mon Dec 7 comes first; from Mon Dec 14 01:00, the 15th.
    expect(next("0 0 15 * 1", at(2026, 12, 1))).toBe(at(2026, 12, 7).getTime());
    expect(next("0 0 15 * 1", at(2026, 12, 14, 1))).toBe(at(2026, 12, 15).getTime());
    // A field starting with * is unrestricted, so the other one decides (AND, as in Vixie cron).
    expect(next("0 0 */1 * 1", at(2026, 12, 1))).toBe(at(2026, 12, 7).getTime());
    expect(next("0 0 15 * *", at(2026, 12, 1))).toBe(at(2026, 12, 15).getTime());
  });

  test("an impossible date returns null without looping", () => {
    const t0 = performance.now();
    expect(nextAfter("0 0 31 2 *", at(2026, 1, 1))).toBeNull();
    expect(nextAfter("0 0 30 2 *", at(2026, 1, 1))).toBeNull();
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(nextAfter("not cron", at(2026, 1, 1))).toBeNull();
  });
});

describe("presets", () => {
  test("round trip", () => {
    const presets: CronPreset[] = [
      { kind: "minutes", every: 1 }, { kind: "minutes", every: 5 }, { kind: "hours", every: 1 }, { kind: "hours", every: 6 },
      { kind: "daily", hour: 9, minute: 0 }, { kind: "daily", hour: 23, minute: 45 }, { kind: "weekly", day: 1, hour: 9, minute: 30 },
      { kind: "weekly", day: 0, hour: 7, minute: 0 }, { kind: "custom", cron: "*/30 9-17 * * 1-5" },
    ];
    for (const p of presets) {
      const c = presetToCron(p);
      expect(parseCron(c).ok, c).toBe(true);
      expect(cronToPreset(c)).toEqual(p);
    }
    expect(cronToPreset("0 9 * * 7")).toEqual({ kind: "weekly", day: 0, hour: 9, minute: 0 });
    expect(cronToPreset("0 25 * * *")).toEqual({ kind: "custom", cron: "0 25 * * *" });
  });

  test("describe", () => {
    expect(describeCron("*/5 * * * *")).toBe("Every 5 minutes");
    expect(describeCron("0 */2 * * *")).toBe("Every 2 hours");
    expect(describeCron("0 9 * * *")).toBe("Daily at 09:00");
    expect(describeCron("30 9 * * 1")).toBe("Mondays at 09:30");
    expect(describeCron("0 9 1 * *")).toBe("cron 0 9 1 * *");
  });
});
