// 5-field cron (`min hour dom month dow`) for scheduled tasks: parser, next due time, and UI presets.
// Times are local to the server process.

export interface Cron {
  minute: boolean[]; // 0..59
  hour: boolean[];   // 0..23
  dom: boolean[];    // 1..31 (index 0 unused)
  month: boolean[];  // 1..12 (index 0 unused)
  dow: boolean[];    // 0..6 (0 = Sunday)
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

export const CRON_PRESETS: Array<{ label: string; cron: string }> = [
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Every 6 hours", cron: "0 */6 * * *" },
  { label: "Daily at 9:00", cron: "0 9 * * *" },
  { label: "Weekdays at 9:00", cron: "0 9 * * 1-5" },
  { label: "Weekly (Mon 9:00)", cron: "0 9 * * 1" },
];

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
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = f.min;
      hi = f.max;
    } else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (more !== undefined) throw new Error(`${f.name}: "${range}" is not a range`);
      lo = num(a, f.name, f.min, f.max);
      hi = num(b, f.name, f.min, f.max);
      if (lo > hi) throw new Error(`${f.name}: range ${lo}-${hi} goes backwards`);
    } else {
      lo = num(range, f.name, f.min, f.max);
      hi = stepS === undefined ? lo : f.max;
    }
    for (let v = lo; v <= hi; v += step) out[v] = true;
  }
  return out;
}

export function parseCron(expr: unknown): CronParse {
  if (typeof expr !== "string" || !expr.trim()) {
    return { ok: false, error: "Expected 5 cron fields: minute hour day-of-month month day-of-week" };
  }
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    return { ok: false, error: `Expected 5 cron fields, got ${parts.length}` };
  }
  try {
    const [minute, hour, dom, month, dow7] = parts.map((p, i) => parseField(p, FIELDS[i]));
    const dow = dow7.slice(0, 7);
    if (dow7[7]) dow[0] = true;
    return {
      ok: true,
      cron: { minute, hour, dom, month, dow, domStar: parts[2].startsWith("*"), dowStar: parts[4].startsWith("*") },
    };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

function dayMatches(c: Cron, d: Date): boolean {
  const dm = c.dom[d.getDate()];
  const wm = c.dow[d.getDay()];
  if (c.domStar || c.dowStar) return dm && wm;
  return dm || wm;
}

/** First local minute strictly after `from` that matches the 5-field cron (or null). */
export function nextAfter(expr: string | Cron, from: Date): Date | null {
  let c: Cron;
  if (typeof expr === "string") {
    const p = parseCron(expr);
    if (!p.ok) return null;
    c = p.cron;
  } else {
    c = expr;
  }

  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const maxYear = d.getFullYear() + 5;

  while (d.getFullYear() <= maxYear) {
    if (!c.month[d.getMonth() + 1]) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(c, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!c.hour[d.getHours()]) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!c.minute[d.getMinutes()]) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d;
  }
  return null;
}
