// Where each harness's limits come from. Each source returns the HarnessUsage fields it knows;
// the service adds counts. Nothing here logs, stores or returns a credential.
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessUsage, UsageWindow } from "../../src/shared/model.ts";

export interface ExecResult { code: number; stdout: string; stderr: string }
export type Exec = (argv: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>;
export interface FetchResponse { status: number; ok: boolean; json(): Promise<unknown> }
export type Fetch = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<FetchResponse>;

export type SourceResult = Pick<HarnessUsage, "plan" | "available" | "reason" | "windows">;

export interface SourceCtx {
  exec: Exec;
  fetch: Fetch;
  /** The user's home directory (root for ~/.codex and ~/.claude). */
  home: string;
  platform: NodeJS.Platform;
  now: () => number;
  setting: (key: string) => Promise<unknown>;
}

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const KEYCHAIN_ITEM = "Claude Code-credentials";

const unavailable = (reason: string, plan: string | null = null): SourceResult => ({ plan, available: false, reason, windows: [] });
const pct = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null);

/** Any ISO-ish timestamp (micro-second fractions, +00:00 offsets) or epoch seconds → `…Z` ISO, else null. */
export function isoOf(v: unknown): string | null {
  let ms: number;
  if (typeof v === "number" && Number.isFinite(v)) ms = v < 1e12 ? v * 1000 : v;
  else if (typeof v === "string" && v) ms = Date.parse(v.replace(/(\.\d{3})\d+/, "$1"));
  else return null;
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
}

const titleCase = (s: string) => s.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).trim();

// ---------- Claude Code ----------

/** "max" + "default_claude_max_5x" → "Max 5x"; "pro" → "Pro". */
export function claudePlan(subscriptionType: unknown, tier: unknown): string | null {
  if (typeof subscriptionType !== "string" || !subscriptionType) return null;
  const base = titleCase(subscriptionType);
  const mult = typeof tier === "string" ? /_(\d+x)$/i.exec(tier)?.[1] : undefined;
  return mult ? `${base} ${mult.toLowerCase()}` : base;
}

interface ClaudeCreds { accessToken: string; subscriptionType?: unknown; rateLimitTier?: unknown; expiresAt?: unknown }

async function claudeCreds(c: SourceCtx): Promise<ClaudeCreds | null> {
  const pick = (text: string): ClaudeCreds | null => {
    try {
      const o = (JSON.parse(text) as { claudeAiOauth?: Record<string, unknown> }).claudeAiOauth;
      return o && typeof o.accessToken === "string" && o.accessToken ? (o as unknown as ClaudeCreds) : null;
    } catch { return null; }
  };
  if (c.platform === "darwin") {
    const r = await c.exec(["security", "find-generic-password", "-s", KEYCHAIN_ITEM, "-w"], { timeoutMs: 10_000 }).catch(() => null);
    const creds = r && r.code === 0 ? pick(r.stdout.trim()) : null;
    if (creds) return creds;
  }
  // Linux (and old macOS installs) keep the same JSON in a file.
  const text = await readFile(join(c.home, ".claude", ".credentials.json"), "utf8").catch(() => null);
  return text ? pick(text) : null;
}

/** /api/oauth/usage body → windows. Unknown or null buckets are skipped. */
export function claudeWindows(body: unknown): UsageWindow[] {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const out: UsageWindow[] = [];
  const bucket = (key: string, label: string) => {
    const v = b[key] as { utilization?: unknown; resets_at?: unknown } | null | undefined;
    if (!v || typeof v !== "object") return;
    out.push({ label, usedPercent: pct(v.utilization), resetsAt: isoOf(v.resets_at), detail: null });
  };
  bucket("five_hour", "5-hour session");
  bucket("seven_day", "Weekly");
  bucket("seven_day_opus", "Weekly · Opus");
  bucket("seven_day_sonnet", "Weekly · Sonnet");
  // Newer responses also list per-model weekly limits in `limits`.
  if (Array.isArray(b.limits)) {
    for (const l of b.limits as Record<string, unknown>[]) {
      if (l?.kind !== "weekly_scoped") continue;
      const name = (l.scope as { model?: { display_name?: unknown } } | null)?.model?.display_name;
      if (typeof name !== "string" || !name) continue;
      const label = `Weekly · ${name}`;
      if (out.some((w) => w.label === label)) continue;
      out.push({ label, usedPercent: pct(l.percent), resetsAt: isoOf(l.resets_at), detail: null });
    }
  }
  return out;
}

export async function claudeSource(c: SourceCtx): Promise<SourceResult> {
  if ((await c.setting("usage.claude_oauth")) === false) return unavailable("Turned off in settings.md (usage.claude_oauth: false).");
  const creds = await claudeCreds(c);
  if (!creds) {
    return unavailable(c.platform === "darwin"
      ? `Not signed in to Claude Code on this Mac (no "${KEYCHAIN_ITEM}" keychain item).`
      : "Not signed in to Claude Code on this machine (~/.claude/.credentials.json not found).");
  }
  const token = creds.accessToken;
  const scrub = (s: string) => s.split(token).join("[redacted]");
  const plan = claudePlan(creds.subscriptionType, creds.rateLimitTier);
  if (typeof creds.expiresAt === "number" && creds.expiresAt < c.now()) {
    return unavailable("The Claude Code sign-in has expired. Run `claude` once to refresh it.", plan);
  }
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15_000);
    const res = await c.fetch(CLAUDE_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json" },
      signal: ctl.signal,
    }).finally(() => clearTimeout(t));
    if (res.status === 401 || res.status === 403) {
      return unavailable(`Claude rejected the sign-in (HTTP ${res.status}). Run \`claude\` once to refresh it.`, plan);
    }
    if (!res.ok) return unavailable(`Claude usage endpoint returned HTTP ${res.status}.`, plan);
    const windows = claudeWindows(await res.json());
    if (!windows.length) return unavailable("Claude usage endpoint returned no limit windows.", plan);
    return { plan, available: true, reason: null, windows };
  } catch (e) {
    const msg = (e as Error)?.name === "AbortError" ? "timed out" : scrub(String((e as Error)?.message ?? e)).slice(0, 200);
    return unavailable(`Could not reach the Claude usage endpoint: ${msg}`, plan);
  }
}

// ---------- Codex ----------

export function codexPlan(planType: unknown): string | null {
  if (typeof planType !== "string" || !planType) return null;
  const known: Record<string, string> = { plus: "Plus", pro: "Pro", prolite: "Pro Lite", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu", free: "Free" };
  return known[planType.toLowerCase()] ?? titleCase(planType);
}

export function windowLabel(minutes: number | null): string {
  if (!minutes || minutes <= 0) return "Limit";
  if (minutes === 10080) return "Weekly";
  if (minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour session`;
  return `${minutes}-minute`;
}

interface CodexLimit { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown; resets_in_seconds?: unknown }

/** One `token_count` event's `rate_limits` (seen at `at`) → windows. */
export function codexWindows(rl: Record<string, unknown>, at: string | null, now: number): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const l = rl[key] as CodexLimit | null | undefined;
    if (!l || typeof l !== "object") continue;
    const minutes = typeof l.window_minutes === "number" ? l.window_minutes : null;
    let resetsAt = isoOf(l.resets_at);
    if (!resetsAt && typeof l.resets_in_seconds === "number" && at) resetsAt = isoOf(Date.parse(at) + l.resets_in_seconds * 1000);
    let used = pct(l.used_percent);
    let detail = at ? `As of the last Codex turn, ${at}` : null;
    if (resetsAt && Date.parse(resetsAt) <= now) { used = 0; detail = "Reset since the last Codex turn"; resetsAt = null; }
    out.push({ label: windowLabel(minutes), usedPercent: used, resetsAt, detail });
  }
  return out;
}

/** Newest-first rollout files under `sessions/YYYY/MM/DD/`, at most `max`. */
async function newestRollouts(root: string, max: number): Promise<string[]> {
  const out: string[] = [];
  const dirs = async (p: string) => (await readdir(p, { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory() && /^\d+$/.test(d.name)).map((d) => d.name).sort((a, b) => Number(b) - Number(a));
  for (const y of await dirs(root)) {
    for (const m of await dirs(join(root, y))) {
      for (const d of await dirs(join(root, y, m))) {
        const dir = join(root, y, m, d);
        const files = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.startsWith("rollout-") && n.endsWith(".jsonl"));
        const withTime = await Promise.all(files.map(async (n) => ({ p: join(dir, n), n, t: (await stat(join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })));
        withTime.sort((a, b) => b.t - a.t || b.n.localeCompare(a.n));
        for (const f of withTime) { out.push(f.p); if (out.length >= max) return out; }
      }
    }
  }
  return out;
}

async function tail(path: string, bytes: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally { await fh.close(); }
}

/** The last `token_count` event carrying `rate_limits` in a rollout's text. */
export function lastRateLimits(text: string): { rl: Record<string, unknown>; at: string | null } | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes("token_count") || !l.includes("rate_limits")) continue;
    try {
      const ev = JSON.parse(l) as { timestamp?: unknown; payload?: { type?: unknown; rate_limits?: unknown } };
      const rl = ev.payload?.type === "token_count" ? ev.payload.rate_limits : null;
      if (rl && typeof rl === "object") return { rl: rl as Record<string, unknown>, at: isoOf(ev.timestamp) };
    } catch { /* a partial or foreign line */ }
  }
  return null;
}

export async function codexSource(c: SourceCtx): Promise<SourceResult> {
  const root = join(c.home, ".codex", "sessions");
  const files = await newestRollouts(root, 8);
  if (!files.length) return unavailable("No Codex sessions found in ~/.codex/sessions. Limits show after the first Codex turn.");
  for (const f of files) {
    let found = lastRateLimits(await tail(f, 512 * 1024).catch(() => ""));
    if (!found) found = lastRateLimits(await readFile(f, "utf8").catch(() => ""));
    if (!found) continue;
    const windows = codexWindows(found.rl, found.at, c.now());
    if (!windows.length) continue;
    return { plan: codexPlan(found.rl.plan_type), available: true, reason: null, windows };
  }
  return unavailable("Recent Codex sessions report no rate limits.");
}

// ---------- Antigravity ----------

/** `[{label, usedPercent, resetsAt}]` or `{plan, windows: [...]}`; snake_case accepted. */
export function parseCommandWindows(text: string): { plan: string | null; windows: UsageWindow[] } | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  const obj = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const list = Array.isArray(v) ? v : Array.isArray(obj.windows) ? obj.windows : null;
  if (!list) return null;
  const windows: UsageWindow[] = [];
  for (const w of list as Record<string, unknown>[]) {
    if (!w || typeof w !== "object" || typeof w.label !== "string") continue;
    windows.push({
      label: w.label,
      usedPercent: pct(w.usedPercent ?? w.used_percent),
      resetsAt: isoOf(w.resetsAt ?? w.resets_at),
      detail: typeof w.detail === "string" ? w.detail : null,
    });
  }
  return { plan: typeof obj.plan === "string" ? obj.plan : null, windows };
}

export async function antigravitySource(c: SourceCtx): Promise<SourceResult> {
  const cmd = await c.setting("usage.antigravity.command");
  const argv = typeof cmd === "string" && cmd.trim() ? ["sh", "-c", cmd]
    : Array.isArray(cmd) && cmd.length && cmd.every((x) => typeof x === "string") ? (cmd as string[]) : null;
  if (!argv) {
    return unavailable("Antigravity has no usage API. Set usage.antigravity.command in settings.md to a command that prints JSON windows.");
  }
  const r = await c.exec(argv, { timeoutMs: 20_000 }).catch((e: Error) => ({ code: -1, stdout: "", stderr: e.message }));
  if (r.code !== 0) {
    const line = r.stderr.trim().split("\n")[0]?.slice(0, 200) || `exit ${r.code}`;
    return unavailable(`usage.antigravity.command failed: ${line}`);
  }
  const parsed = parseCommandWindows(r.stdout);
  if (!parsed) return unavailable("usage.antigravity.command did not print JSON windows.");
  return { plan: parsed.plan, available: true, reason: null, windows: parsed.windows };
}

export const defaultExec: Exec = async (argv, opts = {}) => {
  try {
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => p.kill(), opts.timeoutMs ?? 20_000);
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(timer);
    return { code, stdout, stderr };
  } catch (e) {
    return { code: 127, stdout: "", stderr: (e as Error).message };
  }
};
