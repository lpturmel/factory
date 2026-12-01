// BacklogService: a `backlog: github` project's GitHub issues <-> its cards in `.factory/backlog/`.
//
// Every poll (settings.md `backlog.poll_seconds`, default 60) and on demand, for each such project:
//   - open issues with the project's label (`backlog_label`) that have no card get one in Backlog
//     (`source: gh#N`); a card whose issue changed on GitHub since the last sync gets its title and body;
//   - a card whose issue was closed moves to Done, unless a run is working on it;
//   - a card that reached Done closes its issue once (with a comment naming the run and PR), and a card
//     whose issue was reopened after that goes back to Backlog;
//   - cards made in the app (no `source`) get an issue with the label; a failed attempt is retried.
// The card's front matter keeps the bookkeeping: `issue_updated_at` (the issue's updated_at we last
// copied) and `issue_closed_at` (when we saw or caused the close). gh runs on this Mac with `--repo`
// semantics (API paths), so ssh-hosted projects sync the same way.
import type { BacklogSyncStatus, Project, RunSummary, Task } from "../../src/shared/model.ts";
import { DEFAULT_BACKLOG_LABEL, linkedIssue } from "../../src/shared/model.ts";
import { nowIso } from "../core/md.ts";
import type { BacklogService, Services } from "../core/services.ts";
import { defaultGh, ghApi, ghFailure, GhError, type GhRunner } from "../inbox/gh.ts";
import { readSetting } from "../inbox/index.ts";
import { readCards, type Card } from "./tasks.ts";
import { requireEntry } from "./registry.ts";
import { errMsg } from "./util.ts";

export const DEFAULT_BACKLOG_POLL_SECONDS = 60;
const ISSUE_BODY_MAX = 60_000;
const TITLE_MAX = 300;

interface GhIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: "open" | "closed";
  updated_at: string;
  user: { login: string } | null;
  pull_request?: unknown;
}

const cleanTitle = (t: string) => (t.trim().replace(/\s+/g, " ") || "Untitled issue").slice(0, TITLE_MAX);
const cleanBody = (b: string | null) => (b ?? "").replace(/\r\n/g, "\n").trim();
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export interface BacklogOptions {
  gh?: GhRunner;
  /** Poll interval override (tests); otherwise settings.md `backlog.poll_seconds`. 0 turns polling off. */
  pollSeconds?: number;
}

export function createBacklog(s: Services, opts: BacklogOptions = {}): BacklogService {
  const gh = opts.gh ?? defaultGh;
  const statuses = new Map<string, BacklogSyncStatus>();
  const inflight = new Map<string, Promise<BacklogSyncStatus>>();
  /** Per-project chain so publish and sync never interleave (a fresh issue must get its card's source first). */
  const chains = new Map<string, Promise<unknown>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let started = false;

  function serial<T>(project: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(project) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    chains.set(project, next.catch(() => {}));
    return next;
  }

  function base(p: Project | null, project: string): BacklogSyncStatus {
    const cur = statuses.get(project);
    return {
      project,
      source: p?.settings?.backlog ?? cur?.source ?? "local",
      repo: p?.repo ?? cur?.repo ?? null,
      label: p?.settings?.backlog_label ?? cur?.label ?? DEFAULT_BACKLOG_LABEL,
      syncing: cur?.syncing ?? false,
      last_sync_at: cur?.last_sync_at ?? null,
      last: cur?.last ?? null,
      error: cur?.error ?? null,
    };
  }

  function save(st: BacklogSyncStatus): BacklogSyncStatus {
    statuses.set(st.project, st);
    s.bus.emit({ type: "backlog", project: st.project });
    return st;
  }

  // ---------- gh calls ----------

  async function ghWrite<T>(method: "POST" | "PATCH", path: string, fields: Record<string, string | string[]>): Promise<T> {
    const args = ["api", "-X", method, path];
    for (const [k, v] of Object.entries(fields)) {
      for (const x of Array.isArray(v) ? v : [v]) args.push("-f", `${Array.isArray(v) ? `${k}[]` : k}=${x}`);
    }
    const r = await gh(args);
    if (r.code !== 0) throw ghFailure(r);
    return (r.stdout.trim() ? JSON.parse(r.stdout) : null) as T;
  }

  const openIssues = async (repo: string, label: string) =>
    (await ghApi<GhIssue[]>(gh, `repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`, { paginate: true }))
      .filter((i) => i && typeof i.number === "number" && !i.pull_request);

  const getIssue = (repo: string, n: number) => ghApi<GhIssue>(gh, `repos/${repo}/issues/${n}`);

  async function ensureLabel(repo: string, label: string): Promise<void> {
    const r = await gh(["api", `repos/${repo}/labels/${encodeURIComponent(label)}`]);
    if (r.code === 0) return;
    if (!/HTTP 404|Not Found/i.test(r.stderr)) throw ghFailure(r);
    const c = await gh(["api", "-X", "POST", `repos/${repo}/labels`, "-f", `name=${label}`, "-f", "color=5319e7",
      "-f", "description=Backlog of the factory app: open issues with this label are its tasks"]);
    if (c.code !== 0 && !/already_exists|HTTP 422/i.test(c.stderr)) throw ghFailure(c);
  }

  async function openIssueFor(p: Project, task: Task): Promise<GhIssue> {
    const label = p.settings!.backlog_label;
    await ensureLabel(p.repo!, label);
    return ghWrite<GhIssue>("POST", `repos/${p.repo}/issues`, {
      title: cleanTitle(task.title),
      body: task.body.trim().slice(0, ISSUE_BODY_MAX),
      labels: [label],
    });
  }

  async function linkIssue(project: string, slug: string, issue: GhIssue): Promise<void> {
    await s.tasks.setMeta(project, slug, {
      source: `gh#${issue.number}`, source_url: issue.html_url, issue_updated_at: issue.updated_at, issue_pending: null,
      ...(issue.user?.login ? { author: issue.user.login } : {}),
    });
  }

  // ---------- one project ----------

  async function load(project: string): Promise<{ p: Project; cards: Card[]; active: Set<string>; latest: Map<string, RunSummary> }> {
    const p = await s.projects.require(project);
    const e = await requireEntry(s.paths, project);
    const conn = await s.hosts.connect(e.host);
    const cards = (await readCards(conn, e.path, project)).filter((c) => !c.broken);
    const runs = await s.engine.list({ project }).catch(() => [] as RunSummary[]);
    const latest = new Map<string, RunSummary>();
    for (const r of runs) {
      const cur = latest.get(r.task);
      if (!cur || r.started_at > cur.started_at) latest.set(r.task, r);
    }
    const active = new Set(runs.filter((r) => ["queued", "waiting-secrets", "running", "needs-you", "paused"].includes(r.state)).map((r) => r.task));
    return { p, cards, active, latest };
  }

  function usable(p: Project): string | null {
    if (p.status !== "ok" || !p.settings) return p.error ?? "the project can't be read";
    if (p.settings.backlog !== "github") return null;
    if (!p.repo) return "backlog: github needs a GitHub remote (origin) on the repo";
    return null;
  }

  async function syncOne(project: string): Promise<BacklogSyncStatus> {
    const p0 = await s.projects.get(project);
    let st = base(p0, project);
    if (!p0 || p0.settings?.backlog !== "github") return save({ ...st, syncing: false });
    const bad = usable(p0);
    if (bad) return save({ ...st, syncing: false, error: bad, last_sync_at: nowIso() });
    st = save({ ...st, syncing: true });
    const counts = { added: 0, updated: 0, closed: 0, published: 0 };
    const problems: string[] = [];
    try {
      await serial(project, async () => {
        const { p, cards, active, latest } = await load(project);
        const repo = p.repo!;
        const label = p.settings!.backlog_label;
        const open = await openIssues(repo, label);
        const openByNum = new Map(open.map((i) => [i.number, i]));
        const byNum = new Map<number, Card>();
        for (const c of cards) {
          // Only cards linked to an issue of this repo: an inbox card can point at a PR or another repo.
          const n = linkedIssue(c.task, repo);
          if (n == null || byNum.has(n)) continue;
          byNum.set(n, c);
        }

        // 1. Open labelled issues → cards.
        for (const issue of open) {
          const card = byNum.get(issue.number);
          if (!card) {
            await s.tasks.create(project, {
              title: cleanTitle(issue.title), body: cleanBody(issue.body), status: "backlog",
              source: `gh#${issue.number}`, sourceUrl: issue.html_url, ...(issue.user?.login ? { author: issue.user.login } : {}),
              meta: { issue_updated_at: issue.updated_at },
            });
            counts.added++;
            continue;
          }
          const slug = card.task.slug;
          if (card.task.status === "done") {
            if (active.has(slug)) continue;
            // The list endpoint lags a few seconds behind a close: confirm with the issue itself before acting.
            let fresh: GhIssue;
            try { fresh = await getIssue(repo, issue.number); } catch (err) { problems.push(`#${issue.number}: ${errMsg(err)}`); continue; }
            if (fresh.state !== "open") {
              if (!str(card.data.issue_closed_at)) await s.tasks.setMeta(project, slug, { issue_closed_at: nowIso() });
            } else if (str(card.data.issue_closed_at)) {
              // Reopened after we saw it closed (or closed it): the work isn't done after all.
              await s.tasks.patch(project, slug, { status: "backlog" });
              await s.tasks.setMeta(project, slug, { issue_closed_at: null, issue_updated_at: fresh.updated_at });
              counts.updated++;
            } else {
              await closeIssue(repo, issue.number, slug, latest.get(slug));
              await s.tasks.setMeta(project, slug, { issue_closed_at: nowIso() });
              counts.closed++;
            }
            continue;
          }
          if (str(card.data.issue_updated_at) !== issue.updated_at) {
            const title = cleanTitle(issue.title);
            const body = cleanBody(issue.body);
            const changed = title !== card.task.title || body !== card.body.trim();
            await s.tasks.setMeta(project, slug, { issue_updated_at: issue.updated_at, source_url: issue.html_url },
              changed ? { title, body } : undefined);
            if (changed) counts.updated++;
          }
        }

        // 2. Linked cards whose issue isn't open with the label: closed, unlabelled, or gone.
        for (const [n, card] of byNum) {
          if (openByNum.has(n)) continue;
          const slug = card.task.slug;
          if (card.task.status === "done") {
            if (str(card.data.issue_closed_at)) continue;
            // Done in the factory, issue maybe still open without the label: close it once.
            try {
              const issue = await getIssue(repo, n);
              if (issue.state === "open") { await closeIssue(repo, n, slug, latest.get(slug)); counts.closed++; }
              await s.tasks.setMeta(project, slug, { issue_closed_at: nowIso() });
            } catch (err) { problems.push(`#${n}: ${errMsg(err)}`); }
            continue;
          }
          let issue: GhIssue;
          try { issue = await getIssue(repo, n); } catch (err) {
            if (err instanceof GhError && /404|Not Found|410/i.test(err.message)) continue; // deleted or transferred: leave the card
            problems.push(`#${n}: ${errMsg(err)}`);
            continue;
          }
          if (issue.state !== "closed" || active.has(slug) || card.task.status === "doing") continue;
          await s.tasks.patch(project, slug, { status: "done" });
          await s.tasks.setMeta(project, slug, { issue_closed_at: nowIso(), issue_updated_at: issue.updated_at });
          counts.updated++;
        }

        // 3. Cards made in the app that still need their issue.
        for (const c of cards) {
          if (c.task.source || c.data.issue_pending !== true || c.task.status === "done") continue;
          try {
            await linkIssue(project, c.task.slug, await openIssueFor(p, c.task));
            counts.published++;
          } catch (err) { problems.push(`couldn't open an issue for "${c.task.title}": ${errMsg(err)}`); }
        }
      });
      return save({ ...st, syncing: false, last_sync_at: nowIso(), last: counts, error: problems.length ? problems.join("; ").slice(0, 500) : null });
    } catch (err) {
      return save({ ...st, syncing: false, last_sync_at: nowIso(), last: counts, error: errMsg(err).slice(0, 500) });
    }
  }

  async function closeIssue(repo: string, n: number, slug: string, run: RunSummary | undefined): Promise<void> {
    const bits = [`Done in the factory${run ? ` (run \`${run.id}\`)` : ""}.`];
    if (run?.pr?.url) bits.push(`Pull request: ${run.pr.url}`);
    bits.push(`Card: \`.factory/backlog/${slug}.md\``);
    await ghWrite("POST", `repos/${repo}/issues/${n}/comments`, { body: bits.join("\n\n") });
    await ghWrite("PATCH", `repos/${repo}/issues/${n}`, { state: "closed", state_reason: "completed" });
  }

  function syncProject(project: string): Promise<BacklogSyncStatus> {
    const cur = inflight.get(project);
    if (cur) return cur;
    const p = syncOne(project).finally(() => inflight.delete(project));
    inflight.set(project, p);
    return p;
  }

  async function githubProjects(): Promise<string[]> {
    return (await s.projects.list()).filter((p) => p.settings?.backlog === "github").map((p) => p.slug);
  }

  async function pollSeconds(): Promise<number> {
    if (opts.pollSeconds !== undefined) return opts.pollSeconds;
    const v = Number(await readSetting(s.paths.settings, "backlog.poll_seconds"));
    return Number.isFinite(v) && v >= 0 ? v : DEFAULT_BACKLOG_POLL_SECONDS;
  }

  const service: BacklogService = {
    async status(project) {
      return base(await s.projects.require(project), project);
    },

    async sync(project) {
      const list = project ? [project] : await githubProjects();
      const out: BacklogSyncStatus[] = [];
      for (const x of list) out.push(await syncProject(x));
      return out;
    },

    async afterCreate(project, task) {
      if (task.source) return task;
      const p = await s.projects.get(project);
      if (!p || p.settings?.backlog !== "github") return task;
      const bad = usable(p);
      return serial(project, async () => {
        try {
          if (bad) throw new Error(bad);
          const issue = await openIssueFor(p, task);
          await linkIssue(project, task.slug, issue);
          return (await s.tasks.get(project, task.slug)) ?? task;
        } catch (err) {
          await s.tasks.setMeta(project, task.slug, { issue_pending: true }).catch(() => {});
          save({ ...base(p, project), error: `couldn't open an issue for "${task.title}" (retried on the next sync): ${errMsg(err)}` });
          return task;
        }
      });
    },

    async prepare(repo, label) {
      const r = await gh(["api", `repos/${repo}`]);
      if (r.code !== 0) {
        const f = ghFailure(r);
        throw new Error(/404|Not Found/i.test(f.message) ? `GitHub repo ${repo} not found, or gh's account can't see it` : f.message);
      }
      let info: { has_issues?: boolean; permissions?: { push?: boolean; triage?: boolean } } = {};
      try { info = JSON.parse(r.stdout); } catch { /* keep going: the label call below reports real failures */ }
      if (info.has_issues === false) throw new Error(`Issues are turned off for ${repo}. Turn them on in the repo's settings, or keep the local backlog.`);
      await ensureLabel(repo, label);
    },

    start() {
      if (started) return;
      started = true;
      const tick = async () => {
        timer = null;
        if (!started) return;
        const secs = await pollSeconds();
        if (secs > 0) {
          try {
            for (const st of await service.sync()) if (st.error) console.warn(`[backlog] ${st.project}: ${st.error}`);
          } catch (err) { console.warn(`[backlog] ${errMsg(err)}`); }
        }
        if (!started) return;
        timer = setTimeout(tick, (secs || DEFAULT_BACKLOG_POLL_SECONDS) * 1000);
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
