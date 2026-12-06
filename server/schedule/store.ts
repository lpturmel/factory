import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ScheduledTask, TaskMode } from "../../shared/types.ts";
import { nextAfter, parseCron } from "../../shared/cron.ts";
import { readMd, withLock, writeMdAtomic } from "../core/md.ts";
import { schedulesDir, slugify } from "../core/paths.ts";
import { bus } from "../core/bus.ts";
import { getProject } from "../projects/store.ts";

function schedulePath(id: string): string {
  return join(schedulesDir(), `${id}.md`);
}

function computeNextRunAt(cron: string, enabled: boolean, since: string, lastRunAt: string | null): string | null {
  if (!enabled) return null;
  const baseMs = Math.max(Date.parse(since) || 0, lastRunAt ? Date.parse(lastRunAt) || 0 : 0);
  const base = baseMs > 0 ? new Date(baseMs) : new Date();
  const next = nextAfter(cron, base);
  return next ? next.toISOString() : null;
}

export function getSchedule(id: string): ScheduledTask | null {
  const parsed = readMd<Record<string, any>>(schedulePath(id));
  if (!parsed) return null;
  const d = parsed.data;
  const projectSlug = String(d.project ?? "");
  const proj = getProject(projectSlug);
  const cron = String(d.cron ?? "");
  const enabled = Boolean(d.enabled);
  const since = String(d.since ?? d.created_at ?? new Date().toISOString());
  const lastRunAt = typeof d.last_run_at === "string" ? d.last_run_at : null;

  return {
    id: String(d.id ?? id),
    project: projectSlug,
    projectName: proj?.name ?? projectSlug,
    title: String(d.title ?? id),
    body: parsed.body.trim(),
    mode: d.mode === "goal" ? "goal" : "normal",
    doneWhen: Array.isArray(d.done_when) ? d.done_when.map(String) : [],
    cron,
    enabled,
    since,
    nextRunAt: computeNextRunAt(cron, enabled, since, lastRunAt),
    lastRunAt,
    lastRunId: typeof d.last_run_id === "string" ? d.last_run_id : null,
    lastStatus: typeof d.last_status === "string" ? d.last_status : null,
    createdAt: String(d.created_at ?? since),
    updatedAt: String(d.updated_at ?? since),
  };
}

export function listSchedules(projectSlug?: string): ScheduledTask[] {
  const dir = schedulesDir();
  if (!existsSync(dir)) return [];
  const out: ScheduledTask[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md")) continue;
    const item = getSchedule(file.slice(0, -3));
    if (!item) continue;
    if (projectSlug && item.project !== projectSlug) continue;
    out.push(item);
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

function writeSchedule(item: ScheduledTask): void {
  mkdirSync(schedulesDir(), { recursive: true });
  writeMdAtomic(
    schedulePath(item.id),
    {
      id: item.id,
      project: item.project,
      title: item.title,
      mode: item.mode,
      done_when: item.doneWhen.length ? item.doneWhen : undefined,
      cron: item.cron,
      enabled: item.enabled,
      since: item.since,
      last_run_at: item.lastRunAt,
      last_run_id: item.lastRunId,
      last_status: item.lastStatus,
      created_at: item.createdAt,
      updated_at: item.updatedAt,
    },
    item.body,
  );
}

export interface CreateScheduleInput {
  project: string;
  title: string;
  body?: string;
  mode?: TaskMode;
  doneWhen?: string[];
  cron: string;
  enabled?: boolean;
}

export async function createSchedule(input: CreateScheduleInput): Promise<ScheduledTask> {
  const proj = getProject(input.project);
  if (!proj) throw new Error(`Project not found: ${input.project}`);
  const title = input.title.trim();
  if (!title) throw new Error("Schedule title is required.");
  const cronParsed = parseCron(input.cron);
  if (!cronParsed.ok) throw new Error(cronParsed.error);

  const now = new Date().toISOString();
  const id = `${proj.slug}-${slugify(title).slice(0, 32)}-${randomBytes(2).toString("hex")}`;
  const enabled = input.enabled !== false;

  const item: ScheduledTask = {
    id,
    project: proj.slug,
    projectName: proj.name,
    title,
    body: (input.body ?? "").trim(),
    mode: input.mode === "goal" ? "goal" : "normal",
    doneWhen: (input.doneWhen ?? []).map((s) => s.trim()).filter(Boolean),
    cron: input.cron.trim(),
    enabled,
    since: now,
    nextRunAt: computeNextRunAt(input.cron.trim(), enabled, now, null),
    lastRunAt: null,
    lastRunId: null,
    lastStatus: null,
    createdAt: now,
    updatedAt: now,
  };

  await withLock(`schedule:${id}`, () => writeSchedule(item));
  bus.emit({ type: "schedules:updated" });
  return item;
}

export async function updateSchedule(
  id: string,
  patch: Partial<Pick<ScheduledTask, "title" | "body" | "mode" | "doneWhen" | "cron" | "enabled" | "lastRunAt" | "lastRunId" | "lastStatus">>,
): Promise<ScheduledTask> {
  return withLock(`schedule:${id}`, () => {
    const existing = getSchedule(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);

    const nextCron = patch.cron !== undefined ? patch.cron.trim() : existing.cron;
    const cronParsed = parseCron(nextCron);
    if (!cronParsed.ok) throw new Error(cronParsed.error);

    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const now = new Date().toISOString();
    // Reset `since` when switching on or changing cron so missed windows aren't backfilled
    const resetSince = (nextEnabled && !existing.enabled) || nextCron !== existing.cron;
    const since = resetSince ? now : existing.since;
    const lastRunAt = patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt;

    const updated: ScheduledTask = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title.trim() || existing.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.doneWhen !== undefined ? { doneWhen: patch.doneWhen.map((s) => s.trim()).filter(Boolean) } : {}),
      cron: nextCron,
      enabled: nextEnabled,
      since,
      lastRunAt,
      lastRunId: patch.lastRunId !== undefined ? patch.lastRunId : existing.lastRunId,
      lastStatus: patch.lastStatus !== undefined ? patch.lastStatus : existing.lastStatus,
      nextRunAt: computeNextRunAt(nextCron, nextEnabled, since, lastRunAt),
      updatedAt: now,
    };

    writeSchedule(updated);
    bus.emit({ type: "schedules:updated" });
    return updated;
  });
}

export async function deleteSchedule(id: string): Promise<boolean> {
  const p = schedulePath(id);
  if (!existsSync(p)) return false;
  rmSync(p, { force: true });
  bus.emit({ type: "schedules:updated" });
  return true;
}
