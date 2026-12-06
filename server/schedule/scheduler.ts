import type { RunSummary } from "../../shared/types.ts";
import { nextAfter } from "../../shared/cron.ts";
import type { FactoryEngine } from "../engine/engine.ts";
import { loadRunDetail } from "../engine/store.ts";
import { createTask } from "../projects/backlog.ts";
import { getSchedule, listSchedules, updateSchedule } from "./store.ts";

export async function fireScheduleNow(scheduleId: string, engine: FactoryEngine): Promise<{ skipped?: string; run?: RunSummary }> {
  const sched = getSchedule(scheduleId);
  if (!sched) throw new Error(`Schedule not found: ${scheduleId}`);

  // Never stack overlapping active runs from the same schedule
  if (sched.lastRunId) {
    const prev = loadRunDetail(sched.lastRunId);
    if (prev && (prev.status === "running" || prev.status === "queued")) {
      const msg = `skipped: run ${prev.id} still active`;
      await updateSchedule(sched.id, { lastRunAt: new Date().toISOString(), lastStatus: msg });
      return { skipped: msg };
    }
  }

  try {
    const task = await createTask(sched.project, {
      title: sched.title,
      body: sched.body,
      mode: sched.mode,
      doneWhen: sched.doneWhen,
    });
    const run = await engine.dispatch(sched.project, {
      taskSlug: task.slug,
      mode: sched.mode,
    });
    await updateSchedule(sched.id, {
      lastRunAt: new Date().toISOString(),
      lastRunId: run.id,
      lastStatus: `dispatched ${run.id}`,
    });
    return { run };
  } catch (err) {
    const msg = `failed: ${err instanceof Error ? err.message : String(err)}`;
    await updateSchedule(sched.id, {
      lastRunAt: new Date().toISOString(),
      lastStatus: msg,
    });
    throw err;
  }
}

export async function tickSchedules(engine: FactoryEngine, now = new Date()): Promise<number> {
  let fired = 0;
  for (const sched of listSchedules()) {
    if (!sched.enabled) continue;
    const baseMs = Math.max(Date.parse(sched.since) || 0, sched.lastRunAt ? Date.parse(sched.lastRunAt) || 0 : 0);
    const due = nextAfter(sched.cron, new Date(baseMs));
    if (!due || due.getTime() > now.getTime()) continue;
    try {
      await fireScheduleNow(sched.id, engine);
      fired++;
    } catch {
      // Failure recorded in schedule lastStatus
    }
  }
  return fired;
}

let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

export function startScheduler(engine: FactoryEngine, intervalMs = 30_000): void {
  stopScheduler();
  timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    void tickSchedules(engine).finally(() => {
      ticking = false;
    });
  }, intervalMs);
}

export function stopScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
