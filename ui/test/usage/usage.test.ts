import { describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BusEvent, HarnessId, HarnessUsage, Project, RunDetail, RunSummary, UsageReport } from "../../src/shared/model.ts";
import { makeBus } from "../../server/core/bus.ts";
import { Router, handleApi } from "../../server/core/http.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Services } from "../../server/core/services.ts";
import { createUsage, register, type UsageOptions } from "../../server/usage/index.ts";
import { claudePlan, codexWindows, isoOf, lastRateLimits, parseCommandWindows, windowLabel, type Exec, type Fetch } from "../../server/usage/sources.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const TOKEN = "sk-ant-oat01-SECRET-test-token";
const FX = join(import.meta.dir, "fixtures");
const claudeBody = JSON.parse(readFileSync(join(FX, "claude-usage.json"), "utf8"));
const creds = JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: "r-SECRET", expiresAt: NOW + 3_600_000, subscriptionType: "max", rateLimitTier: "default_claude_max_5x" } });

const project = (slug: string, harness: HarnessId): Project => ({
  slug, name: slug, host: "local", path: "/x", displayPath: "/x", repo: null, added_at: "", status: "ok", error: null,
  settings: { runner: { harness, model: "default", effort: "high" }, merge: "pr", base_branch: "main", max_iterations: 4, goal_max_iterations: 8, preflight: "agent", secrets: [], backlog: "local", backlog_label: "factory" },
  counts: { tasks: { ideas: 0, backlog: 0, doing: 0, review: 0, done: 0 }, running: 0, needsYou: 0 },
});
const run = (
  id: string, projectSlug: string, harness: RunSummary["runner"]["harness"], state: RunSummary["state"],
  cost: RunSummary["cost"] = { usd: null, tokens: null }, started_at = "",
): RunSummary => ({
  id, project: projectSlug, task: "t", title: "t", kind: "task", state, runner: { harness, model: "default", effort: "high" }, host: "local",
  step: null, iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null, started_at, updated_at: "", finished_at: null, note: "", cost,
});
const iso = (ms: number) => new Date(ms).toISOString();

interface World {
  s: Services;
  events: BusEvent[];
  fetches: { url: string; headers: Record<string, string> }[];
  execs: string[][];
  home: string;
  runs: RunSummary[];
  projects: Project[];
  tokens: Record<string, number>;
  gets: string[];
}

function setup(o: { fetch?: Fetch; exec?: Exec; settings?: string; opts?: Partial<UsageOptions> } = {}) {
  const factoryHome = mkdtempSync(join(tmpdir(), "factory-usage-"));
  const home = mkdtempSync(join(tmpdir(), "factory-usage-home-"));
  const w: World = { s: { paths: makePaths(factoryHome), bus: makeBus(), port: 0 } as Services, events: [], fetches: [], execs: [], home, runs: [], projects: [], tokens: {}, gets: [] };
  if (o.settings) writeFileSync(w.s.paths.settings, `---\n${o.settings}\n---\n`);
  w.s.bus.on((e) => w.events.push(e));
  w.s.projects = { list: async () => w.projects } as unknown as Services["projects"];
  w.s.engine = {
    list: async (f?: { active?: boolean }) => (f?.active ? w.runs.filter((r) => !["done", "failed", "cancelled"].includes(r.state)) : w.runs),
    get: async (id: string) => { w.gets.push(id); return { cost: { usd: null, tokens: w.tokens[id] ?? null } } as RunDetail; },
  } as unknown as Services["engine"];
  const fetchFn: Fetch = o.fetch ?? (async (url, init) => {
    w.fetches.push({ url, headers: init.headers });
    return { status: 200, ok: true, json: async () => claudeBody };
  });
  const exec: Exec = async (argv, opts) => {
    w.execs.push(argv);
    if (o.exec) return o.exec(argv, opts);
    if (argv[0] === "security") return { code: 0, stdout: creds + "\n", stderr: "" };
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
  w.s.usage = createUsage(w.s, { fetch: fetchFn, exec, home, platform: "darwin", now: () => NOW, ...o.opts });
  return w;
}
const h = (r: UsageReport, id: HarnessUsage["harness"]) => r.harnesses.find((x) => x.harness === id)!;

function codexHome(home: string, files: { day: string; name: string; text: string; mtime?: number }[]) {
  for (const f of files) {
    const dir = join(home, ".codex", "sessions", ...f.day.split("/"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, f.name), f.text);
    if (f.mtime) utimesSync(join(dir, f.name), f.mtime / 1000, f.mtime / 1000);
  }
}

describe("helpers", () => {
  it("normalizes timestamps and plan names", () => {
    expect(isoOf("2026-12-01T18:19:59.944318+00:00")).toBe("2026-12-01T18:19:59Z");
    expect(isoOf(1796399609)).toBe("2026-12-04T15:53:29Z");
    expect(isoOf(null)).toBeNull();
    expect(claudePlan("max", "default_claude_max_20x")).toBe("Max 20x");
    expect(claudePlan("pro", undefined)).toBe("Pro");
    expect(windowLabel(300)).toBe("5-hour session");
    expect(windowLabel(10080)).toBe("Weekly");
    expect(windowLabel(1440)).toBe("1-day");
  });

  it("reads old-style resets_in_seconds and zeroes windows that already reset", () => {
    const at = "2026-12-01T10:00:00Z";
    expect(codexWindows({ primary: { used_percent: 40, window_minutes: 300, resets_in_seconds: 600 } }, at, NOW)).toEqual([
      { label: "5-hour session", usedPercent: 0, resetsAt: null, detail: "Reset since the last Codex turn" },
    ]);
    expect(codexWindows({ primary: { used_percent: 40, window_minutes: 300, resets_in_seconds: 9000 } }, at, NOW)[0])
      .toMatchObject({ usedPercent: 40, resetsAt: "2026-12-01T12:30:00Z" });
  });

  it("finds the last token_count with rate limits", () => {
    const found = lastRateLimits(readFileSync(join(FX, "codex-rollout.jsonl"), "utf8"));
    expect(found?.at).toBe("2026-12-01T10:01:00Z");
    expect((found?.rl.primary as { used_percent: number }).used_percent).toBe(12.5);
    expect(lastRateLimits("not json\n")).toBeNull();
  });

  it("parses command windows in either shape", () => {
    expect(parseCommandWindows('[{"label":"Daily","used_percent":5,"resets_at":"2026-12-02T00:00:00Z"}]')).toEqual({
      plan: null, windows: [{ label: "Daily", usedPercent: 5, resetsAt: "2026-12-02T00:00:00Z", detail: null }],
    });
    expect(parseCommandWindows('{"plan":"Pro","windows":[]}')).toEqual({ plan: "Pro", windows: [] });
    expect(parseCommandWindows("nope")).toBeNull();
  });
});

describe("claude-code", () => {
  it("reads the keychain and maps the OAuth usage windows", async () => {
    const w = setup();
    const r = await w.s.usage.refresh();
    const c = h(r, "claude-code");
    expect(c).toMatchObject({ label: "Claude Code", plan: "Max 5x", available: true, reason: null, fetched_at: "2026-12-01T12:00:00Z" });
    expect(c.windows).toEqual([
      { label: "5-hour session", usedPercent: 23, resetsAt: "2026-12-01T18:19:59Z", detail: null },
      { label: "Weekly", usedPercent: 4, resetsAt: "2026-12-08T12:59:59Z", detail: null },
      { label: "Weekly · Opus", usedPercent: 61.5, resetsAt: "2026-12-08T12:59:59Z", detail: null },
      { label: "Weekly · Fable", usedPercent: 0, resetsAt: "2026-12-08T13:00:00Z", detail: null },
    ]);
    expect(w.execs[0]).toEqual(["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"]);
    expect(w.fetches).toEqual([{
      url: "https://api.anthropic.com/api/oauth/usage",
      headers: { Authorization: `Bearer ${TOKEN}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json" },
    }]);
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });

  it("never leaks the token in errors", async () => {
    const thrower = setup({ fetch: async () => { throw new Error(`connect failed for Bearer ${TOKEN}`); } });
    const c = h(await thrower.s.usage.refresh(), "claude-code");
    expect(c.available).toBe(false);
    expect(c.reason).toContain("Could not reach the Claude usage endpoint");
    expect(c.reason).not.toContain("SECRET");

    const denied = setup({ fetch: async () => ({ status: 401, ok: false, json: async () => ({}) }) });
    expect(h(await denied.s.usage.refresh(), "claude-code")).toMatchObject({ available: false, plan: "Max 5x", reason: expect.stringContaining("HTTP 401") });
  });

  it("explains a missing sign-in, an expired one, and the settings switch", async () => {
    const none = setup({ exec: async () => ({ code: 44, stdout: "", stderr: "The specified item could not be found in the keychain." }) });
    expect(h(await none.s.usage.refresh(), "claude-code")).toMatchObject({ available: false, reason: expect.stringContaining("Not signed in") });
    expect(none.fetches).toEqual([]);

    const old = JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: NOW - 1, subscriptionType: "pro" } });
    const expired = setup({ exec: async () => ({ code: 0, stdout: old, stderr: "" }) });
    expect(h(await expired.s.usage.refresh(), "claude-code")).toMatchObject({ available: false, plan: "Pro", reason: expect.stringContaining("expired") });
    expect(expired.fetches).toEqual([]);

    const off = setup({ settings: "usage:\n  claude_oauth: false" });
    expect(h(await off.s.usage.refresh(), "claude-code")).toMatchObject({ available: false, reason: expect.stringContaining("usage.claude_oauth: false") });
    expect(off.execs.filter((a) => a[0] === "security")).toEqual([]);
  });

  it("falls back to ~/.claude/.credentials.json off macOS", async () => {
    const w = setup({ opts: { platform: "linux" } });
    mkdirSync(join(w.home, ".claude"));
    writeFileSync(join(w.home, ".claude", ".credentials.json"), creds);
    expect(h(await w.s.usage.refresh(), "claude-code").available).toBe(true);
    expect(w.execs.filter((a) => a[0] === "security")).toEqual([]);
  });
});

describe("codex", () => {
  it("takes the newest rollout's last rate limits", async () => {
    const w = setup();
    const text = readFileSync(join(FX, "codex-rollout.jsonl"), "utf8");
    codexHome(w.home, [
      { day: "2026/11/30", name: "rollout-2026-11-30T10-00-00-a.jsonl", text: text.replaceAll("12.5", "99"), mtime: NOW - 86_400_000 },
      { day: "2026/12/01", name: "rollout-2026-12-01T09-54-19-b.jsonl", text, mtime: NOW - 3_600_000 },
      // The newest session has no limits yet; the service falls back to the next one.
      { day: "2026/12/01", name: "rollout-2026-12-01T11-00-00-c.jsonl", text: '{"type":"session_meta","payload":{}}\n', mtime: NOW - 60_000 },
    ]);
    copyFileSync(join(FX, "codex-rollout.jsonl"), join(w.home, ".codex", "sessions", "rollout-2025-05-23-old.json"));
    const c = h(await w.s.usage.refresh(), "codex");
    expect(c).toMatchObject({ label: "Codex", plan: "Pro Lite", available: true, reason: null });
    expect(c.windows).toEqual([
      { label: "5-hour session", usedPercent: 12.5, resetsAt: "2026-12-04T10:26:40Z", detail: "As of the last Codex turn, 2026-12-01T10:01:00Z" },
      { label: "Weekly", usedPercent: 3, resetsAt: "2026-12-04T15:53:29Z", detail: "As of the last Codex turn, 2026-12-01T10:01:00Z" },
    ]);
  });

  it("is unavailable without sessions", async () => {
    const c = h(await setup().s.usage.refresh(), "codex");
    expect(c).toMatchObject({ available: false, windows: [], reason: expect.stringContaining("No Codex sessions") });
  });
});

describe("antigravity", () => {
  it("is unavailable unless a command is configured", async () => {
    expect(h(await setup().s.usage.refresh(), "antigravity")).toMatchObject({ available: false, reason: expect.stringContaining("usage.antigravity.command") });
  });

  it("runs the configured command and reads its JSON windows", async () => {
    const w = setup({
      settings: "usage:\n  antigravity:\n    command: ag-usage --json",
      exec: async (argv) => argv[0] === "sh"
        ? { code: 0, stdout: JSON.stringify({ plan: "Ultra", windows: [{ label: "Daily", usedPercent: 30, resetsAt: "2026-12-02T00:00:00Z" }] }), stderr: "" }
        : { code: 44, stdout: "", stderr: "" },
    });
    const a = h(await w.s.usage.refresh(), "antigravity");
    expect(a).toMatchObject({ available: true, plan: "Ultra", windows: [{ label: "Daily", usedPercent: 30, resetsAt: "2026-12-02T00:00:00Z", detail: null }] });
    expect(w.execs).toContainEqual(["sh", "-c", "ag-usage --json"]);

    const bad = setup({ settings: "usage.antigravity.command: broken", exec: async () => ({ code: 2, stdout: "", stderr: "boom\nmore" }) });
    expect(h(await bad.s.usage.refresh(), "antigravity")).toMatchObject({ available: false, reason: "usage.antigravity.command failed: boom" });
  });
});

describe("UsageService", () => {
  it("counts running runs, project defaults and per-project cost from summaries", async () => {
    const w = setup();
    w.projects = [project("api", "claude-code"), project("web", "codex"), project("idle", "claude-code"), project("cheap", "claude-code")];
    w.runs = [
      run("r1", "api", "claude-code", "running", { usd: 1.5, tokens: 1000 }),
      run("r2", "api", "codex", "done", { usd: null, tokens: 50 }),
      run("r3", "web", "codex", "running"),
      run("r4", "api", "claude-code", "paused", { usd: 0.25, tokens: 7 }),
      run("r5", "cheap", "claude-code", "done", { usd: 0.5, tokens: 9 }),
    ];
    const r = await w.s.usage.report();
    expect(h(r, "claude-code")).toMatchObject({ running: 1, defaultFor: 3 });
    expect(h(r, "codex")).toMatchObject({ running: 1, defaultFor: 1 });
    expect(h(r, "antigravity")).toMatchObject({ running: 0, defaultFor: 0 });
    // Ranked by usd, then runs, then name.
    expect(r.byProject).toEqual([
      { project: "api", runs: 3, usd: 1.75, tokens: { "claude-code": 1007, codex: 50 } },
      { project: "cheap", runs: 1, usd: 0.5, tokens: { "claude-code": 9 } },
      { project: "web", runs: 1, usd: 0, tokens: { codex: 0 } },
      { project: "idle", runs: 0, usd: 0, tokens: {} },
    ]);
    // Everything comes from engine.list(): no per-run engine.get.
    await w.s.usage.report();
    expect(w.gets).toEqual([]);
  });

  it("sums spend by run start and counts unpriced runs", async () => {
    const w = setup();
    const day = 24 * 3600_000;
    w.runs = [
      run("now", "api", "claude-code", "running", { usd: 2, tokens: 10 }, iso(NOW)),
      run("week", "api", "claude-code", "done", { usd: 3, tokens: 10 }, iso(NOW - 2 * day)),
      run("edge", "api", "claude-code", "done", { usd: 0.5, tokens: 10 }, iso(NOW - 7 * day + 60_000)),
      run("old", "api", "claude-code", "done", { usd: 4, tokens: 10 }, iso(NOW - 8 * day)),
      run("codex", "api", "codex", "done", { usd: null, tokens: 500 }, iso(NOW)),
      run("empty", "api", "codex", "failed", { usd: null, tokens: null }, iso(NOW)),
    ];
    const r = await w.s.usage.report();
    expect(r.spend).toEqual({ today: 2, week: 5.5, total: 9.5, unpricedRuns: 1 });
    expect(w.gets).toEqual([]);
  });

  it("caches fetches between reports and refreshes on demand", async () => {
    const w = setup();
    await w.s.usage.report();
    await w.s.usage.report();
    expect(w.fetches).toHaveLength(1);
    expect(w.events.filter((e) => e.type === "usage")).toHaveLength(1);
    await w.s.usage.refresh();
    expect(w.fetches).toHaveLength(2);
  });

  it("merges inline snapshots from the engine", async () => {
    let now = NOW;
    const w = setup({ opts: { now: () => now } });
    await w.s.usage.refresh();
    now += 60_000;
    w.events.length = 0;
    const win = [{ label: "5-hour session", usedPercent: 50, resetsAt: "2026-12-01T15:00:00Z" }];
    w.s.usage.observe("codex", win);
    w.s.usage.observe("codex", win);
    expect(w.events).toEqual([{ type: "usage" }]);
    const c = h(await w.s.usage.report(), "codex");
    expect(c).toMatchObject({ available: true, reason: null, windows: win, fetched_at: "2026-12-01T12:01:00Z" });
    // Newer inline data wins over an older fetch; a later successful fetch wins over older inline data.
    w.s.usage.observe("claude-code", win);
    expect(h(await w.s.usage.report(), "claude-code").windows).toEqual(win);
    now += 60_000;
    await w.s.usage.refresh();
    expect(h(await w.s.usage.report(), "claude-code").windows[0].usedPercent).toBe(23);
    // Codex has no sessions here, so the inline snapshot is still the best data.
    expect(h(await w.s.usage.report(), "codex").windows).toEqual(win);
  });

  it("refreshes on start and on a timer, and stops", async () => {
    const w = setup({ opts: { refreshMs: 20 } });
    w.s.usage.start();
    await Bun.sleep(70);
    w.s.usage.stop();
    const n = w.fetches.length;
    expect(n).toBeGreaterThanOrEqual(2);
    await Bun.sleep(50);
    expect(w.fetches.length).toBe(n);
  });

  it("serves /api/usage and /api/usage/refresh", async () => {
    const w = setup();
    const r = new Router();
    register(r, w.s);
    const get = await handleApi(r, new Request("http://127.0.0.1/api/usage", { headers: { host: "127.0.0.1" } }));
    expect(((await get!.json()) as UsageReport).harnesses.map((x) => x.harness)).toEqual(["claude-code", "codex", "antigravity"]);
    const post = await handleApi(r, new Request("http://127.0.0.1/api/usage/refresh", { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: "{}" }));
    expect(post!.status).toBe(200);
    expect(w.fetches).toHaveLength(2);
  });
});
