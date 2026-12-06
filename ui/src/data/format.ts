// Pure formatting helpers: relative times, durations, runner labels, numbers. No DOM, no Solid.
import { Marked } from "marked";
import type { HarnessId, RunState, Runner } from "../shared/model.ts";
import { HARNESS_LABELS } from "../shared/model.ts";

export const ts = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const toMs = (t: number | string | null | undefined): number => (typeof t === "number" ? t : ts(t));

/** Short relative time: "just now", "45s", "12m", "2h", "yesterday", "3d", "Nov 3". */
export function ago(t: number | string | null | undefined, now: number): string {
  const ms = toMs(t);
  if (!Number.isFinite(ms)) return "—";
  const d = Math.max(0, now - ms);
  if (d < 10_000) return "just now";
  if (d < MIN) return `${Math.floor(d / 1000)}s`;
  if (d < HOUR) return `${Math.floor(d / MIN)}m`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h`;
  if (d < 2 * DAY) return "yesterday";
  if (d < 14 * DAY) return `${Math.floor(d / DAY)}d`;
  const date = new Date(ms);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

/** `ago` phrased for a sentence: "4m ago", "just now", "yesterday". */
export function agoText(t: number | string | null | undefined, now: number): string {
  const a = ago(t, now);
  return a === "just now" || a === "yesterday" || a === "—" || /^[A-Z]/.test(a) ? a : `${a} ago`;
}

/** Elapsed time: "9s", "12m", "1h 05m", "2d 3h". */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < MIN) return `${Math.floor(ms / 1000)}s`;
  if (ms < HOUR) return `${Math.floor(ms / MIN)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ${String(Math.floor((ms % HOUR) / MIN)).padStart(2, "0")}m`;
  return `${Math.floor(ms / DAY)}d ${Math.floor((ms % DAY) / HOUR)}h`;
}

/** Time until a moment: "in 1h 48m", "in 40s", "now". */
export function until(t: number | string | null | undefined, now: number): string {
  const ms = toMs(t);
  if (!Number.isFinite(ms)) return "—";
  const d = ms - now;
  if (d <= 0) return "now";
  return `in ${duration(d)}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local wall clock "15:42:09". */
export function clock(t: number | string | null | undefined, seconds = true): string {
  const ms = toMs(t);
  if (!Number.isFinite(ms)) return "--:--";
  const d = new Date(ms);
  return seconds ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "resets in 1h 48m · 15:30" within a day, "resets Fri 09:00" later, "" when unknown. */
export function resetLabel(t: string | null | undefined, now: number): string {
  const ms = ts(t);
  if (!Number.isFinite(ms)) return "";
  const d = ms - now;
  if (d <= 0) return "resets now";
  if (d < DAY) return `resets ${until(ms, now)} · ${clock(ms, false)}`;
  return `resets ${DAYS[new Date(ms).getDay()]} ${clock(ms, false)}`;
}

/** 1_900_000 → "1.9M", 820_000 → "820k", 312 → "312". */
export function tokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, "")}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}

export const usd = (n: number | null | undefined): string => (n == null || !Number.isFinite(n) ? "—" : `$${n.toFixed(2)}`);
/** Compact cost for rows and cards: "" when unknown or zero, "<$0.01" for crumbs, else "$1.23". */
export const usdShort = (n: number | null | undefined): string =>
  n == null || !Number.isFinite(n) || n <= 0 ? "" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`;

/** A run's cost for a row: "$1.23" when priced, "410k tok" (unpriced) when only tokens are known, else "". */
export function runCost(c: { usd: number | null; tokens: number | null } | null | undefined): { text: string; priced: boolean } {
  const u = usdShort(c?.usd);
  if (u) return { text: u, priced: true };
  return c?.tokens ? { text: `${tokens(c.tokens)} tok`, priced: false } : { text: "", priced: false };
}

export type Tone = "ok" | "warn" | "attn" | "run" | "goal" | "mute";

/** Usage threshold colours: ≥85% attn, ≥60% warn, else ok. */
export const pctTone = (p: number | null | undefined): Tone => (p == null ? "mute" : p >= 85 ? "attn" : p >= 60 ? "warn" : "ok");

/** "Claude Code · opus · high"; the default model is left out: "Codex · high". */
export function shortRunner(r: Runner): string {
  return r.model === "default" ? `${HARNESS_LABELS[r.harness]} · ${r.effort}` : `${HARNESS_LABELS[r.harness]} · ${r.model} · ${r.effort}`;
}

export const sameRunner = (a: Runner | null | undefined, b: Runner | null | undefined): boolean =>
  !!a && !!b && a.harness === b.harness && a.model === b.model && a.effort === b.effort;

export const harnessLabel = (h: HarnessId | null | undefined): string => (h ? HARNESS_LABELS[h] ?? h : "Agent");

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export const RUN_STATE: Record<RunState, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "mute" },
  "waiting-secrets": { label: "Waiting on a secret", tone: "warn" },
  running: { label: "Running", tone: "run" },
  "needs-you": { label: "Needs you", tone: "warn" },
  paused: { label: "Paused", tone: "mute" },
  done: { label: "Done", tone: "ok" },
  failed: { label: "Failed", tone: "attn" },
  cancelled: { label: "Cancelled", tone: "mute" },
};

/** "Remote runner over SSH!" → "remote-runner-over-ssh". */
export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "task";
}

/** Splits "What to do" text into a title (first line) and a body (the rest). */
export function splitWhat(text: string): { title: string; body: string } {
  const lines = text.trim().split(/\r?\n/);
  const first = (lines.shift() ?? "").trim();
  const title = first.length > 120 ? `${first.slice(0, 117).trimEnd()}…` : first;
  const rest = lines.join("\n").trim();
  return { title, body: first.length > 120 ? [first, rest].filter(Boolean).join("\n\n") : rest };
}

/** Initials for an avatar: "mira-k" → "MI". */
export const initials = (who: string): string => who.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "?";

/** A stable project swatch for a name: one of six quiet ground tones (CSS variables --sw-0..5), never a signal colour. */
export function nameColor(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `var(--sw-${h % 6})`;
}

/** Only http(s) URLs are ever put in an href from data. */
export function safeUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? x.href : null; } catch { return null; }
}

/** Shortens text to at most `max` characters, cut on a word boundary, ending in "…" when cut. */
export function clip(text: string, max: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const room = s.slice(0, max - 1);
  const sp = room.lastIndexOf(" ");
  const cut = s.charAt(max - 1) === " " ? room : sp > max * 0.5 ? room.slice(0, sp) : room;
  return `${cut.replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/** CSS class that sets a harness's identity colours (--hx, --hx-bg, --hx-edge, --hx-track); null for an unknown harness (neutral chip colours). */
const HARNESS_CLASSES: Record<HarnessId, string> = { "claude-code": "h-cc", codex: "h-cx", antigravity: "h-ag" };
export const harnessClass = (h: HarnessId | string | null | undefined): string | null =>
  h && Object.hasOwn(HARNESS_CLASSES, h) ? HARNESS_CLASSES[h as HarnessId] : null;

/**
 * Markdown to HTML (not yet sanitized: the caller runs DOMPurify on the result). Task-list boxes are
 * drawn by marked's own checkbox renderer as mono marks, `[x]` (lime) and `[ ]` (dim), so nothing
 * rewrites the HTML after it is sanitized. Raw `<input>` tags written in the text stay inputs.
 */
const md = new Marked({
  renderer: {
    checkbox: ({ checked }) =>
      checked ? '<span class="md-check on" role="img" aria-label="done">[x]</span> ' : '<span class="md-check" role="img" aria-label="not done">[ ]</span> ',
  },
});
export const markdownHtml = (text: string): string => md.parse(text ?? "", { async: false }) as string;
