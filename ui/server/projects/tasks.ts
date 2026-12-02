// TaskService: board cards as `<repo>/.factory/backlog/<slug>.md`, read and written over the project's HostConn.
import type { RunSummary, Task, TaskKind, TaskPatch, TaskSchedule, TaskStatus } from "../../src/shared/model.ts";
import { nextAfter, parseCron } from "../../src/shared/cron.ts";
import { TASK_STATUSES, formatRunner, parseRunner } from "../../src/shared/model.ts";
import { badRequest, conflict, notFound } from "../core/http.ts";
import { checklist, nowIso, parseMd, renderMd, section } from "../core/md.ts";
import { SLUG, slugify } from "../core/paths.ts";
import type { HostConn, Services, TaskService } from "../core/services.ts";
import { requireEntry } from "./registry.ts";
import { coerceRunner, coerceSecretNames, errMsg, makeLock, pjoin, strOrNull, stringList } from "./util.ts";

const KINDS: TaskKind[] = ["task", "goal"];

/** A parsed card plus what's needed to rewrite its file without losing anything. */
export interface Card { task: Task; data: Record<string, unknown>; body: string; broken: boolean }

export const backlogDir = (repo: string) => pjoin(repo, ".factory", "backlog");
const isCardFile = (n: string) => n.endsWith(".md") && !n.startsWith(".") && SLUG.test(n.slice(0, -3));

/** Front-matter keys of a card's schedule (all removed together). */
export const SCHEDULE_KEYS = ["schedule", "schedule_enabled", "schedule_since", "schedule_last_at", "schedule_last"] as const;

export const isoOrNull = (v: unknown): string | null => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const s = strOrNull(v);
  return s && !Number.isNaN(Date.parse(s)) ? s : null;
};

/**
 * The card's schedule from its front matter; `next_at` counts from max(last firing, since). A hand-written
 * schedule with neither counts from `now` (the scheduler stamps `schedule_since` the first time it sees it).
 */
export function parseSchedule(data: Record<string, unknown>, now: Date = new Date()): TaskSchedule | null {
  if (data.schedule === undefined || data.schedule === null) return null;
  const cron = typeof data.schedule === "string" ? data.schedule.trim() : String(data.schedule);
  const enabled = data.schedule_enabled === true;
  const since = isoOrNull(data.schedule_since);
  const last_at = isoOrNull(data.schedule_last_at);
  const last = strOrNull(data.schedule_last);
  const parsed = parseCron(cron);
  if (!parsed.ok) return { cron, enabled, next_at: null, last_at, last, error: parsed.error };
  const from = [since, last_at].filter((x): x is string => x !== null).map((x) => Date.parse(x));
  const next = nextAfter(parsed.cron, from.length ? new Date(Math.max(...from)) : now);
  return { cron, enabled, next_at: next ? next.toISOString() : null, last_at, last, error: null };
}

export function parseCard(project: string, slug: string, text: string): Card {
  let data: Record<string, unknown> = {};
  let body = text;
  let error: string | null = null;
  try { ({ data, body } = parseMd(text)); } catch (e) {
    error = `front matter is not valid YAML: ${errMsg(e).split("\n")[0]}`;
  }
  const status = TASK_STATUSES.includes(data.status as TaskStatus) ? (data.status as TaskStatus) : "backlog";
  const order = typeof data.order === "number" && Number.isFinite(data.order) ? data.order : Number.NaN;
  const task: Task = {
    slug, project, file: `.factory/backlog/${slug}.md`,
    title: typeof data.title === "string" && data.title.trim() ? data.title : slug,
    status,
    kind: KINDS.includes(data.kind as TaskKind) ? (data.kind as TaskKind) : "task",
    order,
    runner: typeof data.runner === "string" ? parseRunner(data.runner) : null,
    secrets: stringList(data.secrets),
    source: strOrNull(data.source),
    sourceUrl: strOrNull(data.source_url),
    author: strOrNull(data.author),
    body,
    doneWhen: checklist(section(body, "Done when")).map((c) => c.text),
    run: null,
    updated_at: strOrNull(data.updated_at) ?? strOrNull(data.created_at) ?? "",
    error,
    schedule: error ? null : parseSchedule(data),
  };
  return { task, data, body, broken: error !== null };
}

/** Sorts a column by (order, slug); cards without a numeric order go last. */
const byOrder = (a: Card, b: Card) => {
  const ao = Number.isNaN(a.task.order) ? Infinity : a.task.order;
  const bo = Number.isNaN(b.task.order) ? Infinity : b.task.order;
  return (ao === bo ? 0 : ao - bo) || a.task.slug.localeCompare(b.task.slug);
};

/** Every card of a repo. Cards without a numeric order get their position in the column. */
export async function readCards(conn: HostConn, repo: string, project: string): Promise<Card[]> {
  const dir = backlogDir(repo);
  const names = (await conn.listDir(dir)).filter(isCardFile).sort();
  const cards = (await Promise.all(names.map(async (n) => {
    const text = await conn.readFile(pjoin(dir, n));
    return text == null ? null : parseCard(project, n.slice(0, -3), text);
  }))).filter((c): c is Card => c !== null);
  for (const st of TASK_STATUSES) {
    const col = cards.filter((c) => c.task.status === st).sort(byOrder);
    let next = 0;
    for (const c of col) {
      if (Number.isNaN(c.task.order)) c.task.order = next;
      next = c.task.order + 1;
    }
  }
  return cards;
}

function latestRuns(runs: RunSummary[]): Map<string, RunSummary> {
  const m = new Map<string, RunSummary>();
  for (const r of runs) {
    const cur = m.get(r.task);
    if (!cur || r.started_at > cur.started_at) m.set(r.task, r);
  }
  return m;
}

function nonEmptyTitle(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) throw badRequest("title: required");
  if (v.length > 300) throw badRequest("title: keep it under 300 characters");
  return v.trim().replace(/\s+/g, " ");
}

/** Front-matter keys the board owns; metadata writers (the backlog sync) can't touch them. */
const PROTECTED = new Set(["title", "status", "kind", "order", "created_at", "updated_at"]);

/** Validates a schedule patch and writes it into `d` (front matter). Throws 400 before touching `d`. */
function applySchedule(d: Record<string, unknown>, p: TaskPatch["schedule"]): void {
  if (p === null) { for (const k of SCHEDULE_KEYS) delete d[k]; return; }
  if (!p || typeof p !== "object") throw badRequest("schedule: expected { cron, enabled } or null");
  if (typeof p.enabled !== "boolean") throw badRequest("schedule.enabled: expected true or false");
  const parsed = parseCron(p.cron);
  if (!parsed.ok) throw badRequest(`schedule.${parsed.error}`);
  const cron = (p.cron as string).trim().split(/\s+/).join(" ");
  const prevCron = typeof d.schedule === "string" ? d.schedule.trim().split(/\s+/).join(" ") : null;
  const wasOn = d.schedule_enabled === true;
  // A new cron or switching on starts counting from now, so nothing fires for the time it was off.
  if (cron !== prevCron || (p.enabled && !wasOn) || d.schedule_since === undefined) d.schedule_since = nowIso();
  d.schedule = cron;
  d.schedule_enabled = p.enabled;
}

function metaFields(meta: Record<string, string | number | boolean | null> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta ?? {})) if (!PROTECTED.has(k) && v !== null && v !== undefined) out[k] = v;
  return out;
}

export function createTasks(s: Services): TaskService {
  const lock = makeLock();

  async function open(project: string) {
    const e = await requireEntry(s.paths, project);
    if (e.error) throw conflict(`Project "${project}": ${e.error}`);
    const conn = await s.hosts.connect(e.host);
    return { e, conn, dir: backlogDir(e.path) };
  }

  async function runsFor(project: string): Promise<Map<string, RunSummary>> {
    try { return latestRuns(await s.engine.list({ project })); } catch { return new Map(); }
  }

  const write = (conn: HostConn, dir: string, c: Card) => conn.writeFile(pjoin(dir, `${c.task.slug}.md`), renderMd(c.data, c.body));
  const emit = (project: string, task: string) => s.bus.emit({ type: "task", project, task });

  /** Writes `order` 0..n-1 for a column (already in its new order); returns the slugs whose file changed. */
  async function renumber(conn: HostConn, dir: string, col: Card[], skip?: string): Promise<string[]> {
    const changed: string[] = [];
    for (const [i, c] of col.entries()) {
      if (c.broken || c.data.order === i) continue;
      c.data.order = i;
      c.task.order = i;
      if (c.task.slug !== skip) { await write(conn, dir, c); changed.push(c.task.slug); }
    }
    return changed;
  }

  const column = (cards: Card[], st: TaskStatus, without?: string) =>
    cards.filter((c) => c.task.status === st && c.task.slug !== without).sort(byOrder);

  async function finish(project: string, c: Card): Promise<Task> {
    c.task.run = (await runsFor(project)).get(c.task.slug) ?? null;
    return c.task;
  }

  return {
    async list(project) {
      const { e, conn } = await open(project);
      const [cards, runs] = await Promise.all([readCards(conn, e.path, project), runsFor(project)]);
      return cards
        .sort((a, b) => TASK_STATUSES.indexOf(a.task.status) - TASK_STATUSES.indexOf(b.task.status) || byOrder(a, b))
        .map((c) => ({ ...c.task, run: runs.get(c.task.slug) ?? null }));
    },

    async get(project, slug) {
      const { e, conn } = await open(project);
      if (!SLUG.test(slug)) return null;
      const card = (await readCards(conn, e.path, project)).find((c) => c.task.slug === slug);
      return card ? finish(project, card) : null;
    },

    async create(project, t) {
      const title = nonEmptyTitle(t?.title);
      const status = t.status ?? "backlog";
      if (!TASK_STATUSES.includes(status)) throw badRequest(`status: expected one of ${TASK_STATUSES.join(", ")}`);
      const kind = t.kind ?? "task";
      if (!KINDS.includes(kind)) throw badRequest(`kind: expected task or goal`);
      const secrets = coerceSecretNames(t.secrets, "secrets");
      if (t.body != null && typeof t.body !== "string") throw badRequest("body: expected text");
      const { e, conn, dir } = await open(project);
      const card = await lock(project, async () => {
        const taken = new Set((await conn.listDir(dir)).map((n) => n.replace(/\.md$/, "")));
        const base = slugify(title);
        let slug = base;
        for (let n = 2; taken.has(slug); n++) slug = `${base.slice(0, 60).replace(/-+$/, "")}-${n}`;
        const cards = await readCards(conn, e.path, project);
        const col = column(cards, status);
        const order = col.reduce((m, c) => Math.max(m, c.task.order + 1), 0);
        const now = nowIso();
        const data: Record<string, unknown> = {
          title, status, kind, order,
          ...(secrets.length ? { secrets } : {}),
          ...(t.source ? { source: String(t.source) } : {}),
          ...(t.sourceUrl ? { source_url: String(t.sourceUrl) } : {}),
          ...(t.author ? { author: String(t.author) } : {}),
          ...metaFields(t.meta),
          created_at: now, updated_at: now,
        };
        const c = parseCard(project, slug, renderMd(data, t.body ?? ""));
        await write(conn, dir, c);
        return c;
      });
      emit(project, card.task.slug);
      return finish(project, card);
    },

    async patch(project, slug, p) {
      if (!p || typeof p !== "object") throw badRequest("Expected a JSON object");
      const { e, conn, dir } = await open(project);
      const { card, touched } = await lock(project, async () => {
        const cards = await readCards(conn, e.path, project);
        const card = cards.find((c) => c.task.slug === slug);
        if (!card) throw notFound(`Task "${slug}" not found in ${project}`);
        if (card.broken) throw conflict(`.factory/backlog/${slug}.md: ${card.task.error}. Fix the file by hand first.`);
        const d = card.data;
        if (p.title !== undefined) d.title = nonEmptyTitle(p.title);
        if (p.kind !== undefined) {
          if (!KINDS.includes(p.kind)) throw badRequest("kind: expected task or goal");
          d.kind = p.kind;
        }
        if (p.runner !== undefined) {
          if (p.runner === null) delete d.runner;
          else d.runner = formatRunner(coerceRunner(p.runner, "runner"));
        }
        if (p.secrets !== undefined) {
          const sec = coerceSecretNames(p.secrets, "secrets");
          if (sec.length) d.secrets = sec; else delete d.secrets;
        }
        if (p.body !== undefined) {
          if (typeof p.body !== "string") throw badRequest("body: expected text");
          card.body = p.body;
        }
        if (p.schedule !== undefined) applySchedule(d, p.schedule);
        if (p.status !== undefined && !TASK_STATUSES.includes(p.status)) {
          throw badRequest(`status: expected one of ${TASK_STATUSES.join(", ")}`);
        }
        if (p.order !== undefined && (typeof p.order !== "number" || !Number.isInteger(p.order) || p.order < 0)) {
          throw badRequest("order: expected a whole number ≥ 0");
        }
        const from = card.task.status;
        const to = p.status ?? from;
        const touched: string[] = [];
        if (p.status !== undefined || p.order !== undefined) {
          const target = column(cards, to, slug);
          const at = Math.min(p.order ?? target.length, target.length);
          target.splice(at, 0, card);
          d.status = to;
          card.task.status = to;
          touched.push(...(await renumber(conn, dir, target, slug)));
          if (from !== to) touched.push(...(await renumber(conn, dir, column(cards, from, slug))));
          d.order = target.indexOf(card);
        }
        d.updated_at = nowIso();
        await write(conn, dir, card);
        const out = parseCard(project, slug, renderMd(d, card.body));
        if (Number.isNaN(out.task.order)) out.task.order = card.task.order;
        return { card: out, touched };
      });
      emit(project, slug);
      for (const t of touched) emit(project, t);
      return finish(project, card);
    },

    async remove(project, slug) {
      const { e, conn, dir } = await open(project);
      const touched = await lock(project, async () => {
        const cards = await readCards(conn, e.path, project);
        const card = cards.find((c) => c.task.slug === slug);
        if (!card) throw notFound(`Task "${slug}" not found in ${project}`);
        await conn.remove(pjoin(dir, `${slug}.md`));
        return card.broken ? [] : renumber(conn, dir, column(cards, card.task.status, slug));
      });
      emit(project, slug);
      for (const t of touched) emit(project, t);
    },

    async setMeta(project, slug, fields, content) {
      const { conn, dir } = await open(project);
      await lock(project, async () => {
        const file = pjoin(dir, `${slug}.md`);
        const text = SLUG.test(slug) ? await conn.readFile(file) : null;
        if (text == null) throw notFound(`Task "${slug}" not found in ${project}`);
        const card = parseCard(project, slug, text);
        if (card.broken) throw conflict(`.factory/backlog/${slug}.md: ${card.task.error}`);
        for (const [k, v] of Object.entries(fields)) {
          if (PROTECTED.has(k)) throw badRequest(`${k}: not a metadata field`);
          if (v === null || v === undefined) delete card.data[k]; else card.data[k] = v;
        }
        if (content?.title !== undefined) card.data.title = nonEmptyTitle(content.title);
        if (content?.body !== undefined) card.body = content.body;
        card.data.updated_at = nowIso();
        await write(conn, dir, card);
      });
      emit(project, slug);
    },

    async setRun(project, slug, runId) {
      const { conn, dir } = await open(project);
      await lock(project, async () => {
        const file = pjoin(dir, `${slug}.md`);
        const text = SLUG.test(slug) ? await conn.readFile(file) : null;
        if (text == null) throw notFound(`Task "${slug}" not found in ${project}`);
        const card = parseCard(project, slug, text);
        if (card.broken) throw conflict(`.factory/backlog/${slug}.md: ${card.task.error}`);
        card.data.run = runId;
        card.data.updated_at = nowIso();
        await write(conn, dir, card);
      });
      emit(project, slug);
    },
  };
}
