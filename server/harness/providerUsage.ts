import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageWindow, UsageReport } from "../../shared/types.ts";
import { localHost } from "../core/host.ts";
import { usageWindows } from "./usage.ts";

function windowFor(
  harness: UsageWindow["harness"],
  label: string,
  percent: unknown,
  reset: number,
  observedAt: number,
): UsageWindow[] {
  if (
    typeof percent !== "number" ||
    !Number.isFinite(percent) ||
    percent < 0 ||
    percent > 100 ||
    !Number.isFinite(reset) ||
    reset <= Date.now() ||
    !Number.isFinite(observedAt)
  )
    return [];
  return [{ harness, label, percent, resetsAt: reset, observedAt }];
}
export function claudeWindows(data: Record<string, unknown>) {
  return [
    ["five_hour", "5h"],
    ["seven_day", "Weekly"],
  ].flatMap(([key, label]) => {
    const w = data[key] as { utilization?: unknown; resets_at?: string } | undefined;
    if (!w) return [];
    return windowFor("claude-code", label, w.utilization, Date.parse(w.resets_at ?? ""), Date.now());
  });
}

async function claudeUsage(): Promise<UsageReport> {
  const harness = "claude-code";
  const unavailable = (reason: string) => ({ harness, reason, windows: [] }) as const;
  let raw = "";
  if (process.platform === "darwin") {
    const result = await localHost.exec(
      ["/usr/bin/security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeoutMs: 6000 },
    );
    if (!result.exitCode) raw = result.stdout;
  }
  if (!raw)
    raw = await readFile(
      join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json"),
      "utf8",
    ).catch(() => "");
  if (!raw) return unavailable("Sign in to Claude Code");
  const token = JSON.parse(raw)?.claudeAiOauth?.accessToken;
  if (typeof token !== "string" || !token) return unavailable("Sign in to Claude Code");
  const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { Authorization: "Bearer " + token, "anthropic-beta": "oauth-2025-04-20", Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok)
    return unavailable(
      response.status === 401 || response.status === 403
        ? "Refresh Claude sign-in"
        : response.status === 429
          ? "Rate limited"
          : "Provider unavailable",
    );
  const windows = claudeWindows((await response.json()) as Record<string, unknown>);
  return windows.length ? { harness, windows } : unavailable("No active window");
}

export function codexWindows(text: string): UsageWindow[] {
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
    try {
      const { timestamp, payload } = JSON.parse(line);
      if (payload?.type !== "token_count") continue;
      const limits = payload.rate_limits;
      if (!limits || (limits.limit_id && limits.limit_id !== "codex")) continue;
      const windows = [limits.primary, limits.secondary].flatMap((w) => {
        if (!w) return [];
        const minutes = w.window_minutes;
        const label =
          minutes === 10080
            ? "Weekly"
            : minutes === 1440
              ? "Daily"
              : minutes > 0 && minutes % 60 === 0
                ? minutes / 60 + "h"
                : minutes > 0
                  ? minutes + "m"
                  : "Session";
        return windowFor("codex", label, w.used_percent, w.resets_at * 1000, Date.parse(timestamp));
      });
      if (windows.length) return windows;
    } catch {
      /* A bounded tail may contain partial lines. */
    }
  }
  return [];
}

async function codexUsage(): Promise<UsageReport> {
  const root = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
  const candidates: { path: string; mtime: number }[] = [];
  for (let days = 0; days < 8; days++) {
    const dir = join(root, ...new Date(Date.now() - days * 86400000).toISOString().slice(0, 10).split("-"));
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const name of files.filter((n) => /^rollout-.*\.jsonl$/.test(n))) {
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      if (info) candidates.push({ path, mtime: info.mtimeMs });
    }
  }
  for (const { path } of candidates.sort((a, b) => b.mtime - a.mtime).slice(0, 8)) {
    const file = await open(path, "r").catch(() => null);
    if (!file) continue;
    try {
      const { size } = await file.stat();
      const buf = Buffer.alloc(Math.min(size, 1024 * 1024));
      const { bytesRead } = await file.read(buf, 0, buf.length, size - buf.length);
      const windows = codexWindows(buf.toString("utf8", 0, bytesRead));
      if (windows.length) return { harness: "codex", windows };
    } finally {
      await file.close();
    }
  }
  return { harness: "codex", windows: [], reason: "No recent limit data" };
}

// Keep provider calls off the overview request and coalesce concurrent tabs.
let cached: Promise<UsageReport[]> | undefined;
let expires = 0;
export async function providerUsage() {
  if (!cached || expires < Date.now()) {
    expires = Date.now() + 5 * 60_000;
    cached = Promise.all([
      claudeUsage().catch(() => ({ harness: "claude-code" as const, windows: [], reason: "Provider unavailable" })),
      codexUsage().catch(() => ({ harness: "codex" as const, windows: [], reason: "No recent limit data" })),
    ]);
  }
  const live = usageWindows();
  return (await cached).map((report) => {
    const windows = report.windows.filter((w) => w.resetsAt > Date.now());
    const inline = live.find((w) => w.harness === report.harness);
    if (inline && !windows.length) windows.push(inline);
    return { ...report, windows };
  });
}
