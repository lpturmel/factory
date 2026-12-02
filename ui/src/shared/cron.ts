// 5-field cron (`min hour dom month dow`) for scheduled cards: parser, next due time, and UI presets.
// Shared by the server's scheduler and the card sheet; no dependency. Times are local to the process.
//
// Syntax per field: `*`, numbers, lists (`1,15`), ranges (`1-5`), steps (`*/5`, `0-30/10`, `5/15`).
// Day of week is 0–7 (0 and 7 are Sunday). As in Vixie cron, when both day of month and day of week are
// restricted (neither field starts with `*`), a day matches if either one matches.

export interface Cron {
  minute: boolean[];   // 0..59
  hour: boolean[];     // 0..23
  dom: boolean[];      // 1..31 (index 0 unused)
  month: boolean[];    // 1..12 (index 0 unused)
  dow: boolean[];      // 0..6
  domStar: boolean;
  dowStar: boolean;
}

export type CronParse = { ok: true; cron: Cron } | { ok: false; error: string };

const FIELDS = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
] as const;

function num(s: string, name: string, min: number, max: number): number {
  if (!/^\d+$/.test(s)) throw new Error(`${name}: "${s}" is not a number`);
  const n = Number(s);
  if (n < min || n > max) throw new Error(`${name}: ${n} is out of range (${min}–${max})`);
  return n;
}

function parseField(src: string, f: (typeof FIELDS)[number]): boolean[] {
  const out = new Array<boolean>(f.max + 1).fill(false);
  for (const part of src.split(",")) {
    if (!part) throw new Error(`${f.name}: empty list item in "${src}"`);
    const [range, stepS, extra] = part.split("/");
    if (extra !== undefined) throw new Error(`${f.name}: "${part}" has more than one "/"`);
    const step = stepS === undefined ? 1 : num(stepS, f.name, 1, f.max - f.min + 1);
    let lo: number, hi: number;
    if (range === "*") { lo = f.min; hi = f.max; }
    else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (more !== undefined) throw new Error(`${f.name}: "${range}" is not a range`);
      lo = num(a, f.name, f.min, f.max);
      hi = num(b, f.name, f.min, f.max);
      if (lo > hi) throw new Error(`${f.name}: range ${lo}-${hi} goes backwards`);
    } else {
      lo = num(range, f.name, f.min, f.max);
      hi = stepS === undefined ? lo : f.max;   // `5/15` means 5-max/15
    }
    for (let v = lo; v <= hi; v += step) out[v] = true;
  }
  return out;
}

/** Parses a 5-field cron expression. Never throws: errors come back as readable text. */
export function parseCron(expr: unknown): CronParse {
  if (typeof expr !== "string" || !expr.trim()) return { ok: false, error: "cron: expected 5 fields (minute hour day-of-month month day-of-week)" };
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return { ok: false, error: `cron: expected 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}` };
  try {
    const [minute, hour, dom, month, dow7] = parts.map((p, i) => parseField(p, FIELDS[i]));
    const dow = dow7.slice(0, 7);
    if (dow7[7]) dow[0] = true;
    return { ok: true, cron: { minute, hour, dom, month, dow, domStar: parts[2].startsWith("*"), dowStar: parts[4].startsWith("*") } };
  } catch (e) {
    return { ok: false, error: `cron: ${(e as Error).message}` };
  }
}

function dayMatches(c: Cron, d: Date): boolean {
  const dm = c.dom[d.getDate()];
  const wm = c.dow[d.getDay()];
  if (c.domStar || c.dowStar) return dm && wm;
  return dm || wm;
}

const SEARCH_YEARS = 5;

/**
 * The first minute strictly after `from` that matches, in local time; null when nothing matches within
 * five years (an impossible date such as `0 0 31 2 *`) or the expression is invalid.
 */
export function nextAfter(expr: string | Cron, from: Date): Date | null {
  let c: Cron;
  if (typeof expr === "string") {
    const p = parseCron(expr);
    if (!p.ok) return null;
    c = p.cron;
  } else c = expr;
  let t = new Date(from.getTime());
  t.setSeconds(0, 0);
  t = new Date(t.getTime() + 60_000);
  const limit = new Date(from.getTime());
  limit.setFullYear(limit.getFullYear() + SEARCH_YEARS);
  // Each step either matches or jumps to the next month/day/hour/minute boundary, so the loop is bounded.
  for (let guard = 0; t <= limit && guard < 200_000; guard++) {
    if (!c.month[t.getMonth() + 1]) { t = new Date(t.getFullYear(), t.getMonth() + 1, 1, 0, 0); continue; }
    if (!dayMatches(c, t)) { t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, 0, 0); continue; }
    if (!c.hour[t.getHours()]) {
      const next = new Date(t.getFullYear(), t.getMonth(), t.getDate(), t.getHours() + 1, 0);
      // A DST change can map "next hour" back onto the same instant; always move forward.
      t = next.getTime() > t.getTime() ? next : new Date(t.getTime() + 60 * 60_000 - t.getMinutes() * 60_000);
      continue;
    }
    if (!c.minute[t.getMinutes()]) { t = new Date(t.getTime() + 60_000); continue; }
    return t;
  }
  return null;
}

// ---------- presets (the card sheet's picker) ----------

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export type CronPreset =
  | { kind: "minutes"; every: number }
  | { kind: "hours"; every: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; day: number; hour: number; minute: number }
  | { kind: "custom"; cron: string };

export function presetToCron(p: CronPreset): string {
  switch (p.kind) {
    case "minutes": return p.every === 1 ? "* * * * *" : `*/${p.every} * * * *`;
    case "hours": return p.every === 1 ? "0 * * * *" : `0 */${p.every} * * *`;
    case "daily": return `${p.minute} ${p.hour} * * *`;
    case "weekly": return `${p.minute} ${p.hour} * * ${p.day}`;
    case "custom": return p.cron.trim();
  }
}

/** The preset a cron expression was built from, or `custom`. */
export function cronToPreset(expr: string): CronPreset {
  const e = expr.trim().split(/\s+/).join(" ");
  let m: RegExpMatchArray | null;
  const ok = (n: number, lo: number, hi: number) => n >= lo && n <= hi;
  if (e === "* * * * *") return { kind: "minutes", every: 1 };
  if ((m = e.match(/^\*\/(\d+) \* \* \* \*$/)) && ok(+m[1], 1, 59)) return { kind: "minutes", every: +m[1] };
  if (e === "0 * * * *") return { kind: "hours", every: 1 };
  if ((m = e.match(/^0 \*\/(\d+) \* \* \*$/)) && ok(+m[1], 1, 23)) return { kind: "hours", every: +m[1] };
  if ((m = e.match(/^(\d+) (\d+) \* \* \*$/)) && ok(+m[1], 0, 59) && ok(+m[2], 0, 23)) return { kind: "daily", hour: +m[2], minute: +m[1] };
  if ((m = e.match(/^(\d+) (\d+) \* \* (\d)$/)) && ok(+m[1], 0, 59) && ok(+m[2], 0, 23) && ok(+m[3], 0, 7)) {
    return { kind: "weekly", day: +m[3] % 7, hour: +m[2], minute: +m[1] };
  }
  return { kind: "custom", cron: expr.trim() };
}

const hhmm = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

/** Short human text for a schedule: "Every 5 minutes", "Daily at 09:00", or the cron itself. */
export function describeCron(expr: string): string {
  const p = cronToPreset(expr);
  switch (p.kind) {
    case "minutes": return p.every === 1 ? "Every minute" : `Every ${p.every} minutes`;
    case "hours": return p.every === 1 ? "Every hour" : `Every ${p.every} hours`;
    case "daily": return `Daily at ${hhmm(p.hour, p.minute)}`;
    case "weekly": return `${WEEKDAYS[p.day]}s at ${hhmm(p.hour, p.minute)}`;
    case "custom": return `cron ${p.cron}`;
  }
}
