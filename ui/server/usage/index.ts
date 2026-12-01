// UsageService: per-harness plan limits (Claude OAuth usage, Codex rollout logs, an optional Antigravity
// command), cached and refreshed every 5 minutes while started. See core/services.ts.
import { homedir } from "node:os";
import type { HarnessId, HarnessUsage, RunSummary, UsageReport } from "../../src/shared/model.ts";
import { ACTIVE_RUN_STATES, HARNESS_IDS, HARNESS_LABELS } from "../../src/shared/model.ts";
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
  /** Token totals of finished runs never change; active ones are re-read. */
  const runTokens = new Map<string, number>();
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

  async function tokensOf(r: RunSummary, active: boolean): Promise<number> {
    if (!active && runTokens.has(r.id)) return runTokens.get(r.id)!;
    let t = 0;
    try { t = (await s.engine.get(r.id))?.cost.tokens ?? 0; } catch { t = 0; }
    if (!active) runTokens.set(r.id, t);
    return t;
  }

  async function build(): Promise<UsageReport> {
    const [runs, projects] = await Promise.all([
      s.engine.list().catch(() => [] as RunSummary[]),
      s.projects.list().catch(() => []),
    ]);
    const activeIds = new Set(runs.filter((r) => ACTIVE_RUN_STATES.includes(r.state)).map((r) => r.id));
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
    const byProject = new Map<string, { project: string; runs: number; tokens: Partial<Record<HarnessId, number>> }>();
    for (const p of projects) byProject.set(p.slug, { project: p.slug, runs: 0, tokens: {} });
    const tokens = await Promise.all(runs.map((r) => tokensOf(r, activeIds.has(r.id))));
    runs.forEach((r, i) => {
      const row = byProject.get(r.project) ?? { project: r.project, runs: 0, tokens: {} };
      row.runs++;
      row.tokens[r.runner.harness] = (row.tokens[r.runner.harness] ?? 0) + tokens[i];
      byProject.set(r.project, row);
    });
    return { harnesses, byProject: [...byProject.values()].sort((a, b) => b.runs - a.runs || a.project.localeCompare(b.project)) };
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
