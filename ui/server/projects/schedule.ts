// SchedulerService: dispatches cards whose `schedule` (5-field cron, server local time) falls due.
// Rules (docs/architecture.md "Scheduled cards"): a due time fires at most once; a firing while the card
// has an active run is recorded as skipped; after downtime an overdue schedule fires once (no backfill);
// a disabled, invalid or unparseable schedule never fires. Bookkeeping lives in the card's front matter.
import { ACTIVE_RUN_STATES, type RunSummary } from "../../src/shared/model.ts";
import type { SchedulerService, Services } from "../core/services.ts";
import { listEntries } from "./registry.ts";
import { isoOrNull, parseSchedule, readCards } from "./tasks.ts";
import { errMsg } from "./util.ts";

export const SCHEDULE_TICK_MS = 30_000;

export interface SchedulerOptions {
  tickMs?: number;
  now?: () => Date;
  log?: (msg: string) => void;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 300);

export function createScheduler(s: Services, opts: SchedulerOptions = {}): SchedulerService {
  const tickMs = opts.tickMs ?? SCHEDULE_TICK_MS;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((m: string) => console.warn(`[schedule] ${m}`));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = true;
  let ticking = false;

  async function record(project: string, slug: string, at: Date, last: string) {
    try {
      await s.tasks.setMeta(project, slug, { schedule_last_at: at.toISOString(), schedule_last: oneLine(last) });
    } catch (e) {
      log(`${project}/${slug}: could not record "${last}": ${errMsg(e)}`);
    }
  }

  async function tickProject(project: string, host: string, path: string) {
    const conn = await s.hosts.connect(host);
    const cards = await readCards(conn, path, project);
    const t = now();
    const due = cards.filter((c) => {
      const sc = c.task.schedule;
      return !c.broken && sc && sc.enabled && !sc.error;
    });
    if (!due.length) return;
    let active: RunSummary[] | null = null;
    for (const c of due) {
      const slug = c.task.slug;
      try {
        // A hand-written schedule without a (valid) baseline starts counting now.
        if (isoOrNull(c.data.schedule_since) === null && isoOrNull(c.data.schedule_last_at) === null) {
          await s.tasks.setMeta(project, slug, { schedule_since: t.toISOString() });
          continue;
        }
        const next = parseSchedule(c.data, t)?.next_at;
        if (!next || t.getTime() < Date.parse(next)) continue;
        active ??= (await s.engine.list({ project, active: true })).filter((r) => ACTIVE_RUN_STATES.includes(r.state));
        const live = active.find((r) => r.task === slug);
        if (live) { await record(project, slug, t, `skipped: run ${live.id} still active`); continue; }
        let last: string;
        try {
          const r = await s.engine.dispatch(project, { task: slug });
          active.push(r);
          last = `dispatched ${r.id}`;
        } catch (e) {
          last = `failed: ${errMsg(e)}`;
          log(`${project}/${slug}: ${last}`);
        }
        await record(project, slug, t, last);
      } catch (e) {
        log(`${project}/${slug}: ${errMsg(e)}`);
      }
    }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      let entries;
      try { entries = await listEntries(s.paths); } catch (e) { log(`can't list projects: ${errMsg(e)}`); return; }
      for (const e of entries) {
        if (e.error) continue;
        try { await tickProject(e.slug, e.host, e.path); } catch (err) { log(`${e.slug}: ${errMsg(err)}`); }
      }
    } finally {
      ticking = false;
    }
  }

  const loop = async () => {
    timer = null;
    await tick();
    if (!stopped) timer = setTimeout(loop, tickMs);
  };

  return {
    tick,
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setTimeout(loop, tickMs);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
