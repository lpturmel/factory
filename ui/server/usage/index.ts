// UsageService: per-harness plan limits (Claude OAuth usage, Codex rollout logs, an optional Antigravity
// command), cached and refreshed every 5 minutes while started. See core/services.ts.
import { homedir } from "node:os";
import type { HarnessId, HarnessUsage, RunSummary, UsageReport, UsageSpend } from "../../src/shared/model.ts";
import { HARNESS_IDS, HARNESS_LABELS } from "../../src/shared/model.ts";
import { readMdOrNull } from "../core/md.ts";
import type { Register, Services, UsageService } from "../core/services.ts";
import { antigravitySource, claudeSource, codexSource, defaultExec, type Exec, type Fetch, type SourceCtx, type SourceResult } from "./sources.ts";

export interface UsageOptions {
  fetch?: Fetch;
  exec?: Exec;
  /** Root that holds `.codex/` and `.claude/` (default: the user's home). */
  home?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Refresh period while started (default 5 minutes). */
  refreshMs?: number;
}

const REFRESH_MS = 5 * 60_000;
const SOURCES: Record<HarnessId, (c: SourceCtx) => Promise<SourceResult>> = {
  "claude-code": claudeSource,
  codex: codexSource,
  antigravity: antigravitySource,
};

async function readSetting(settingsPath: string, key: string): Promise<unknown> {
  const doc = await readMdOrNull<Record<string, unknown>>(settingsPath).catch(() => null);
  if (!doc) return undefined;
  if (key in doc.data) return doc.data[key];
  let cur: unknown = doc.data;
  for (const k of key.split(".")) {
    if (!cur || typeof cur !== "object" || !(k in cur)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export function createUsage(s: Services, opts: UsageOptions = {}): UsageService {
  const now = opts.now ?? Date.now;
  const ctx: SourceCtx = {
    exec: opts.exec ?? defaultExec,
    fetch: opts.fetch ?? ((url, init) => fetch(url, init)),
    home: opts.home ?? homedir(),
    platform: opts.platform ?? process.platform,
    now,
    setting: (key) => readSetting(s.paths.settings, key),
  };
  const cache = new Map<HarnessId, SourceResult & { fetched_at: string }>();
  const inline = new Map<HarnessId, { windows: HarnessUsage["windows"]; at: number }>();
  let inflight: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  function fetchAll(): Promise<void> {
    inflight ??= (async () => {
      await Promise.all(HARNESS_IDS.map(async (h) => {
        let r: SourceResult;
        try { r = await SOURCES[h](ctx); } catch (e) {
          r = { plan: null, available: false, reason: `Usage lookup failed: ${(e as Error).message}`.slice(0, 240), windows: [] };
        }
        cache.set(h, { ...r, fetched_at: iso(now()) });
      }));
      s.bus.emit({ type: "usage" });
    })().finally(() => { inflight = null; });
    return inflight;
  }

  async function build(): Promise<UsageReport> {
    const [runs, projects] = await Promise.all([
      s.engine.list().catch(() => [] as RunSummary[]),
      s.projects.list().catch(() => []),
    ]);
    const harnesses: HarnessUsage[] = HARNESS_IDS.map((h) => {
      const c = cache.get(h) ?? { plan: null, available: false, reason: "Not checked yet.", windows: [], fetched_at: iso(now()) };
      const live = inline.get(h);
      const useInline = live && live.windows.length && (!c.available || live.at > Date.parse(c.fetched_at));
      return {
        harness: h,
        label: HARNESS_LABELS[h],
        plan: c.plan,
        available: useInline ? true : c.available,
        reason: useInline ? null : c.reason,
        windows: useInline ? live.windows : c.windows,
        running: runs.filter((r) => r.state === "running" && r.runner.harness === h).length,
        defaultFor: projects.filter((p) => p.settings?.runner.harness === h).length,
        fetched_at: useInline ? iso(live.at) : c.fetched_at,
      };
    });
    const byProject = new Map<string, UsageReport["byProject"][number]>();
    for (const p of projects) byProject.set(p.slug, { project: p.slug, runs: 0, usd: 0, tokens: {} });
    const t = now();
    const dayStart = new Date(t); dayStart.setHours(0, 0, 0, 0);
    const weekStart = t - 7 * 24 * 3600_000;
    const spend: UsageSpend = { today: 0, week: 0, total: 0, unpricedRuns: 0 };
    for (const r of runs) {
      const usd = r.cost?.usd ?? 0;
      const tok = r.cost?.tokens ?? 0;
      const row = byProject.get(r.project) ?? { project: r.project, runs: 0, usd: 0, tokens: {} };
      row.runs++;
      row.usd += usd;
      row.tokens[r.runner.harness] = (row.tokens[r.runner.harness] ?? 0) + tok;
      byProject.set(r.project, row);
      if (usd > 0) {
        const started = Date.parse(r.started_at);
        spend.total += usd;
        if (started >= weekStart) spend.week += usd;
        if (started >= dayStart.getTime()) spend.today += usd;
      } else if (tok > 0) spend.unpricedRuns++;
    }
    const rows = [...byProject.values()].sort((a, b) => b.usd - a.usd || b.runs - a.runs || a.project.localeCompare(b.project));
    return { harnesses, byProject: rows, spend };
  }

  const service: UsageService = {
    async report() {
      if (cache.size < HARNESS_IDS.length) await fetchAll();
      return build();
    },
    async refresh() {
      await fetchAll();
      return build();
    },
    observe(harness, windows) {
      if (!HARNESS_IDS.includes(harness) || !Array.isArray(windows) || !windows.length) return;
      const prev = inline.get(harness);
      inline.set(harness, { windows, at: now() });
      if (!prev || JSON.stringify(prev.windows) !== JSON.stringify(windows)) s.bus.emit({ type: "usage" });
    },
    start() {
      if (timer) return;
      void fetchAll();
      timer = setInterval(() => { void fetchAll(); }, opts.refreshMs ?? REFRESH_MS);
      (timer as { unref?: () => void }).unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
  return service;
}

export const register: Register = (r, s) => {
  r.get("/api/usage", () => s.usage.report());
  r.post("/api/usage/refresh", () => s.usage.refresh());
};
