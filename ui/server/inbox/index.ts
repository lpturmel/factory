// InboxService: the user's GitHub notifications via the `gh` CLI, one `$FACTORY_HOME/inbox/<id>.md` per thread.
// Local `unread`/`done` survive syncs; new activity on a thread reopens it. See core/services.ts.
import { join } from "node:path";
import type { InboxItem, InboxKind, RunSummary, Task } from "../../src/shared/model.ts";
import { badRequest, conflict, notFound } from "../core/http.ts";
import { listMd, readMdOrNull, updateMd } from "../core/md.ts";
import type { InboxService, Register, Services } from "../core/services.ts";
import { NO_DETAILS, classify, type Details, type GhComment, type GhNotification, type GhReview, type GhReviewComment, type GhSubject, numberOf } from "./classify.ts";
import { GhError, defaultGh, ghApi, type GhRunner } from "./gh.ts";

export type { GhRunner } from "./gh.ts";

export interface InboxOptions {
  /** `gh` runner; tests pass a fake that answers from fixtures. */
  gh?: GhRunner;
  now?: () => number;
}

const ID = /^[A-Za-z0-9_-]{1,80}$/;
const KINDS: InboxKind[] = ["review", "approved", "comment", "issue", "mention", "ci", "other"];
const DEFAULT_POLL_SECONDS = 60;
const DEFAULT_DAYS = 14;
const DETAIL_CONCURRENCY = 4;

/** Front matter of `inbox/<id>.md` (docs/architecture.md), plus the GitHub thread bookkeeping. */
interface Stored extends Record<string, unknown> {
  id: string;
  kind: InboxKind;
  repo: string;
  ref: string;
  url: string;
  author: string;
  title: string;
  excerpt?: string;
  unread: boolean;
  done: boolean;
  project: string | null;
  task: string | null;
  run: string | null;
  updated_at: string;
  thread?: InboxItem["thread"];
  thread_id?: string;
  reason?: string;
  subject_type?: string;
  number?: number | null;
}

/** `a.b` from settings.md front matter: nested (`inbox: {poll_seconds: 30}`) or a flat dotted key. */
export async function readSetting(settingsPath: string, key: string): Promise<unknown> {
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

const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : v == null ? d : String(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function toItem(data: Stored, body: string): InboxItem {
  return {
    id: str(data.id),
    kind: KINDS.includes(data.kind) ? data.kind : "other",
    repo: str(data.repo),
    ref: str(data.ref),
    url: str(data.url),
    author: str(data.author),
    title: str(data.title),
    excerpt: str(data.excerpt),
    body: body.replace(/\s+$/, ""),
    thread: Array.isArray(data.thread)
      ? data.thread.map((m) => ({ author: str(m?.author), what: str(m?.what), at: str(m?.at), file: strOrNull(m?.file), text: str(m?.text) }))
      : [],
    unread: data.unread !== false,
    done: data.done === true,
    project: strOrNull(data.project),
    task: strOrNull(data.task),
    run: strOrNull(data.run),
    updated_at: str(data.updated_at),
  };
}

/** Runs `fn` over `xs` with at most `n` in flight. */
async function pool<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => {
    while (i < xs.length) { const k = i++; out[k] = await fn(xs[k]); }
  }));
  return out;
}

const apiPath = (url: string) => url.replace(/^https:\/\/api\.github\.com\//, "");

/** The words sent to a run's agent: who said what on GitHub, newest last. */
export function runMessage(it: InboxItem): string {
  const head = `GitHub ${it.kind === "review" ? "review (changes requested)" : it.kind} on ${it.ref} in ${it.repo}${it.author ? ` from @${it.author}` : ""}: ${it.url}`;
  const lines = [head, ""];
  if (it.thread.length) {
    for (const m of it.thread) {
      lines.push(`@${m.author} ${m.what}${m.file ? ` on ${m.file}` : ""} (${m.at}):`);
      if (m.text) lines.push(m.text.split("\n").map((l) => `> ${l}`).join("\n"));
      lines.push("");
    }
  } else if (it.body) lines.push(it.body, "");
  return lines.join("\n").trimEnd() + "\n";
}

export function createInbox(s: Services, opts: InboxOptions = {}): InboxService {
  const gh = opts.gh ?? defaultGh;
  const now = opts.now ?? Date.now;
  const fileOf = (id: string) => join(s.paths.inbox, `${id}.md`);
  let viewer: string | null = null;
  let lastSince: string | null = null;
  let inflight: Promise<{ added: number; updated: number; error: string | null }> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let started = false;

  async function loadAll(): Promise<Map<string, { data: Stored; body: string }>> {
    const out = new Map<string, { data: Stored; body: string }>();
    for (const name of await listMd(s.paths.inbox)) {
      const doc = await readMdOrNull<Stored>(join(s.paths.inbox, name)).catch(() => null);
      if (!doc) continue;
      const id = str(doc.data.id) || name.slice(0, -3);
      out.set(id, { data: { ...doc.data, id }, body: doc.body });
    }
    return out;
  }

  async function getItem(id: string): Promise<InboxItem> {
    if (!ID.test(id)) throw notFound("No such inbox item");
    const doc = await readMdOrNull<Stored>(fileOf(id));
    if (!doc) throw notFound("No such inbox item");
    return toItem({ ...doc.data, id }, doc.body);
  }

  async function patchItem(id: string, fn: (d: Stored) => Partial<Stored>): Promise<InboxItem> {
    await getItem(id);
    const doc = await updateMd<Stored>(fileOf(id), (d) => ({ data: { ...d.data, ...fn(d.data) }, body: d.body }));
    s.bus.emit({ type: "inbox", id });
    return toItem({ ...doc.data, id }, doc.body);
  }

  async function fetchDetails(n: GhNotification): Promise<Details> {
    const num = numberOf(n);
    const repo = n.repository.full_name;
    if (!num || !n.subject.url || (n.subject.type !== "PullRequest" && n.subject.type !== "Issue")) return NO_DETAILS;
    const since = new Date(Date.parse(n.updated_at) - 30 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const calls: [Promise<GhSubject | null>, Promise<GhReview[]>, Promise<GhReviewComment[]>, Promise<GhComment[]>] = [
      ghApi<GhSubject>(gh, apiPath(n.subject.url)),
      n.subject.type === "PullRequest" ? ghApi<GhReview[]>(gh, `repos/${repo}/pulls/${num}/reviews?per_page=100`, { paginate: true }) : Promise.resolve([]),
      n.subject.type === "PullRequest" ? ghApi<GhReviewComment[]>(gh, `repos/${repo}/pulls/${num}/comments?per_page=100&since=${since}`, { paginate: true }) : Promise.resolve([]),
      ghApi<GhComment[]>(gh, `repos/${repo}/issues/${num}/comments?per_page=100&since=${since}`, { paginate: true }),
    ];
    const settled = await Promise.allSettled(calls);
    for (const r of settled) if (r.status === "rejected" && r.reason instanceof GhError && r.reason.fatal) throw r.reason;
    const val = <T>(r: PromiseSettledResult<T>, d: T): T => (r.status === "fulfilled" && r.value != null ? r.value : d);
    const arr = <T>(v: T[]): T[] => (Array.isArray(v) ? v : []);
    return {
      subject: val(settled[0], null),
      reviews: arr(val(settled[1], [])),
      reviewComments: arr(val(settled[2], [])),
      comments: arr(val(settled[3], [])),
    };
  }

  async function initialSince(stored: Map<string, { data: Stored }>): Promise<string> {
    const daysSetting = Number(await readSetting(s.paths.settings, "inbox.days"));
    const days = Number.isFinite(daysSetting) && daysSetting > 0 ? daysSetting : DEFAULT_DAYS;
    let t = now() - days * 86_400_000;
    let newest = 0;
    for (const { data } of stored.values()) newest = Math.max(newest, Date.parse(str(data.updated_at)) || 0);
    if (newest) t = Math.max(t, newest - 3_600_000);
    return new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  async function doSync(): Promise<{ added: number; updated: number; error: string | null }> {
    const startedAt = now();
    let added = 0, updated = 0;
    try {
      if (!viewer) viewer = (await ghApi<{ login?: string }>(gh, "user"))?.login ?? null;
      const stored = await loadAll();
      const since = lastSince ?? (await initialSince(stored));
      const unreadList = await ghApi<GhNotification[]>(gh, "notifications?per_page=50", { paginate: true });
      const recent = await ghApi<GhNotification[]>(gh, `notifications?all=true&per_page=50&since=${since}`, { paginate: true });
      const byId = new Map<string, GhNotification>();
      for (const n of [...recent, ...unreadList]) {
        const prev = byId.get(n.id);
        if (!prev || n.updated_at >= prev.updated_at) byId.set(n.id, n);
      }
      const unreadIds = new Set(unreadList.map((n) => `gh-${n.id}`));

      const [projects, runs] = await Promise.all([s.projects.list().catch(() => []), s.engine.list().catch(() => [] as RunSummary[])]);
      const tasksBy = new Map<string, Promise<Task[]>>();
      const tasksOf = (p: string) => {
        if (!tasksBy.has(p)) tasksBy.set(p, s.tasks.list(p).catch(() => []));
        return tasksBy.get(p)!;
      };
      const projectFor = (repo: string) => projects.find((p) => p.repo && p.repo.toLowerCase() === repo.toLowerCase())?.slug ?? null;
      async function link(repo: string, num: number | null, prevTask: string | null) {
        const project = projectFor(repo);
        if (!project || !num) return { project, run: null, task: project ? prevTask : null };
        const run = runs.filter((r) => r.project === project && r.pr?.number === num)
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0] ?? null;
        const fromSource = (await tasksOf(project)).find((t) => t.source === `gh#${num}`)?.slug ?? null;
        return { project, run: run?.id ?? null, task: run?.task ?? fromSource ?? prevTask };
      }

      const fresh = [...byId.values()].filter((n) => {
        const prev = stored.get(`gh-${n.id}`);
        return !prev || str(prev.data.updated_at) < n.updated_at;
      });
      const details = await pool(fresh, DETAIL_CONCURRENCY, fetchDetails);
      const freshIds = new Set<string>();
      for (let k = 0; k < fresh.length; k++) {
        const n = fresh[k];
        const id = `gh-${n.id}`;
        freshIds.add(id);
        const prev = stored.get(id);
        const c = classify(n, details[k], viewer);
        const { number, body, ...rest } = c;
        const links = await link(c.repo, number, prev ? strOrNull(prev.data.task) : null);
        const data: Stored = {
          ...(prev?.data ?? {}),
          id, ...rest, ...links,
          unread: n.unread,
          done: false,
          updated_at: n.updated_at,
          thread_id: n.id, reason: n.reason, subject_type: n.subject.type, number,
        };
        await updateMd<Stored>(fileOf(id), (d) => ({ data: { ...d.data, ...data }, body }));
        if (prev) updated++; else added++;
      }

      // Items without new activity: follow GitHub's read state and re-link to projects/runs.
      for (const [id, { data }] of stored) {
        if (freshIds.has(id)) continue;
        const patch: Partial<Stored> = {};
        if (data.unread !== false && !unreadIds.has(id) && data.thread_id) patch.unread = false;
        const num = typeof data.number === "number" ? data.number : null;
        const links = await link(str(data.repo), num, strOrNull(data.task));
        if (links.project !== strOrNull(data.project)) patch.project = links.project;
        if (links.run !== strOrNull(data.run)) patch.run = links.run;
        if (links.task !== strOrNull(data.task)) patch.task = links.task;
        if (!Object.keys(patch).length) continue;
        await updateMd<Stored>(fileOf(id), (d) => ({ data: { ...d.data, ...patch }, body: d.body }));
        updated++;
      }
      lastSince = new Date(startedAt - 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
      if (added || updated) s.bus.emit({ type: "inbox" });
      return { added, updated, error: null };
    } catch (e) {
      if (added || updated) s.bus.emit({ type: "inbox" });
      const msg = e instanceof GhError ? e.message : `inbox sync failed: ${(e as Error).message}`;
      return { added, updated, error: msg };
    }
  }

  async function pollSeconds(): Promise<number> {
    const v = Number(await readSetting(s.paths.settings, "inbox.poll_seconds"));
    if (!Number.isFinite(v) || v < 0) return DEFAULT_POLL_SECONDS;
    return v === 0 ? 0 : Math.max(10, v);
  }

  const service: InboxService = {
    async list() {
      const all = await loadAll();
      return [...all.values()].map(({ data, body }) => toItem(data, body))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    },

    sync() {
      inflight ??= doSync().finally(() => { inflight = null; });
      return inflight;
    },

    async markRead(id) {
      const it = await getItem(id);
      if (!it.unread) return it;
      const doc = await readMdOrNull<Stored>(fileOf(id));
      const threadId = str(doc?.data.thread_id);
      if (/^\d+$/.test(threadId)) {
        const r = await gh(["api", "-X", "PATCH", `notifications/threads/${threadId}`]);
        if (r.code !== 0) console.warn(`[inbox] could not mark ${id} read on GitHub: ${r.stderr.trim().split("\n")[0] || `exit ${r.code}`}`);
      }
      return patchItem(id, () => ({ unread: false }));
    },

    async markDone(id) {
      const it = await getItem(id);
      if (it.unread) await service.markRead(id);
      return patchItem(id, () => ({ done: true, unread: false }));
    },

    async toTask(id, project) {
      const it = await getItem(id);
      const slug = project ?? it.project;
      if (!slug) throw badRequest(`${it.repo} is not a registered project; choose a project for the task`);
      await s.projects.require(slug);
      const doc = await readMdOrNull<Stored>(fileOf(id));
      const num = typeof doc?.data.number === "number" ? doc.data.number : null;
      const body = [it.body || it.excerpt, `From ${it.ref} in ${it.repo}: ${it.url}`].filter(Boolean).join("\n\n");
      const task = await s.tasks.create(slug, {
        title: it.title, body, sourceUrl: it.url,
        ...(num ? { source: `gh#${num}` } : {}),
        ...(it.author ? { author: it.author } : {}),
      });
      await patchItem(id, () => ({ project: slug, task: task.slug, unread: false }));
      return task;
    },

    async send(id) {
      const it = await getItem(id);
      if (!it.run) throw conflict("No run is linked to this item");
      const run = await s.engine.message(it.run, runMessage(it));
      if (it.unread) await service.markRead(id);
      return run;
    },

    start() {
      if (started) return;
      started = true;
      const tick = async () => {
        timer = null;
        if (!started) return;
        const secs = await pollSeconds();
        if (secs > 0) {
          const r = await service.sync();
          if (r.error) console.warn(`[inbox] ${r.error}`);
        }
        if (!started) return;
        timer = setTimeout(tick, (secs || DEFAULT_POLL_SECONDS) * 1000);
        (timer as { unref?: () => void }).unref?.();
      };
      void tick();
    },

    stop() {
      started = false;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
  return service;
}

export const register: Register = (r, s) => {
  r.get("/api/inbox", () => s.inbox.list());
  r.post("/api/inbox/sync", () => s.inbox.sync());
  r.get("/api/inbox/:id", async ({ params }) => {
    const it = (await s.inbox.list()).find((x) => x.id === params.id);
    if (!it) throw notFound("No such inbox item");
    return it;
  });
  r.post("/api/inbox/:id/read", ({ params }) => s.inbox.markRead(params.id));
  r.post("/api/inbox/:id/done", ({ params }) => s.inbox.markDone(params.id));
  r.post("/api/inbox/:id/task", async (c) => {
    const b = await c.json<{ project?: unknown }>();
    if (b.project !== undefined && b.project !== null && typeof b.project !== "string") throw badRequest("project must be a string");
    return s.inbox.toTask(c.params.id, (b.project as string | null | undefined) ?? undefined);
  });
  r.post("/api/inbox/:id/send", ({ params }) => s.inbox.send(params.id));
};
