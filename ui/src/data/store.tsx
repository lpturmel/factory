// App-wide live data: GET /api/state plus the SSE stream (/api/events), refetching what an event
// touches, with a safety poll. Per-project tasks and steps load on demand. A failed read keeps the
// last good data and sets `error`. Optimistic writes call `beginWrite` so an older read never
// overwrites them.
import { createContext, createSignal, onSettled, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { AppState, BusEvent, HarnessId, HarnessInfo, InboxItem, Project, RunSummary, SecretRequest, Step, Task, UsageReport } from "../shared/model.ts";
import { api, errorText, transport } from "./api.ts";

export interface Live {
  state: () => AppState | null;
  /** True once the first state read finished (successfully or not). */
  settled: () => boolean;
  error: () => string | null;
  connected: () => boolean;
  /** Wall clock, ticking every second. */
  now: () => number;
  project: (slug: string) => Project | undefined;
  harness: (id: HarnessId) => HarnessInfo | undefined;

  tasks: (project: string) => Task[] | undefined;
  loadTasks: (project: string) => Promise<void>;
  /** Replace a project's tasks locally (optimistic update or rollback). */
  setTasks: (project: string, tasks: Task[]) => void;
  /** Marks a write in flight for `project`: reads that started earlier are dropped. Call the result when done. */
  beginWrite: (project: string) => () => void;

  steps: (project: string) => Step[] | undefined;
  loadSteps: (project: string) => Promise<void>;
  runs: () => RunSummary[] | undefined;
  requests: () => SecretRequest[];
  inbox: () => InboxItem[] | undefined;
  loadInbox: () => Promise<void>;
  usage: () => UsageReport | null;

  /** Bus events, after the store has scheduled its own refetches. */
  subscribe: (fn: (ev: BusEvent) => void) => () => void;
  reload: () => void;
  refreshState: () => void;
  refreshRuns: () => void;
  refreshRequests: () => void;
  refreshUsage: () => void;
}

const LiveContext = createContext<Live>();
export const useLive = (): Live => useContext(LiveContext);

const VISIBLE_POLL = 15_000;
const HIDDEN_POLL = 60_000;

export function LiveProvider(props: { children: JSX.Element }) {
  const [state, setState] = createSignal<AppState | null>(null);
  const [settled, setSettled] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [connected, setConnected] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  const [taskMap, setTaskMap] = createSignal<Record<string, Task[]>>({});
  const [stepMap, setStepMap] = createSignal<Record<string, Step[]>>({});
  const [runs, setRuns] = createSignal<RunSummary[] | undefined>(undefined);
  const [requests, setRequests] = createSignal<SecretRequest[]>([]);
  const [inbox, setInbox] = createSignal<InboxItem[] | undefined>(undefined);
  const [usage, setUsage] = createSignal<UsageReport | null>(null);
  const listeners = new Set<(ev: BusEvent) => void>();

  const ok = () => setError(null);
  const fail = (e: unknown) => setError(errorText(e));

  // One in-flight read per key; a request while one runs queues exactly one more.
  const inflight = new Map<string, Promise<void>>();
  const again = new Set<string>();
  function single(key: string, fn: () => Promise<void>): Promise<void> {
    if (inflight.has(key)) { again.add(key); return inflight.get(key)!; }
    const p = fn().finally(() => {
      inflight.delete(key);
      if (again.delete(key)) void single(key, fn);
    });
    inflight.set(key, p);
    return p;
  }

  const loadState = () => single("state", async () => {
    try { setState(await api.state()); ok(); } catch (e) { fail(e); } finally { setSettled(true); }
  });
  const loadRuns = () => single("runs", async () => {
    try { setRuns(await api.runs()); } catch (e) { fail(e); }
  });
  const loadRequests = () => single("requests", async () => {
    try { setRequests((await api.secretRequests("open")).filter((r) => r.state === "open")); } catch (e) { fail(e); }
  });
  const loadUsage = () => single("usage", async () => {
    try { setUsage(await api.usage()); } catch { /* usage is optional; the screen shows its own error */ }
  });
  const loadInbox = () => single("inbox", async () => {
    try { setInbox(await api.inbox()); } catch (e) { fail(e); }
  });

  // Tasks: a write generation per project. A read only lands if no write started after it began.
  const writeGen = new Map<string, number>();
  const writing = new Map<string, number>();
  const loadTasks = (project: string) => single(`tasks:${project}`, async () => {
    const gen = writeGen.get(project) ?? 0;
    try {
      const list = await api.tasks(project);
      if ((writeGen.get(project) ?? 0) !== gen || (writing.get(project) ?? 0) > 0) return;
      setTaskMap((m) => ({ ...m, [project]: list }));
    } catch (e) { fail(e); }
  });
  const loadSteps = (project: string) => single(`steps:${project}`, async () => {
    try { const list = await api.steps(project); setStepMap((m) => ({ ...m, [project]: list })); } catch { /* the board works without pips */ }
  });

  // Coalesce bursts of events: each key refetches at most once per 150 ms.
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  function soon(key: string, fn: () => unknown) {
    if (timers.has(key)) return;
    timers.set(key, setTimeout(() => { timers.delete(key); void fn(); }, 150));
  }
  const tasksLoaded = (p: string) => p in taskMap();

  function onEvent(ev: BusEvent) {
    switch (ev.type) {
      case "project":
        soon("state", loadState);
        if (tasksLoaded(ev.project)) soon(`tasks:${ev.project}`, () => loadTasks(ev.project));
        if (ev.project in stepMap()) soon(`steps:${ev.project}`, () => loadSteps(ev.project));
        break;
      case "task":
        if (tasksLoaded(ev.project)) soon(`tasks:${ev.project}`, () => loadTasks(ev.project));
        soon("state", loadState);
        break;
      case "run":
        soon("runs", loadRuns);
        soon("state", loadState);
        if (tasksLoaded(ev.project)) soon(`tasks:${ev.project}`, () => loadTasks(ev.project));
        break;
      case "secret":
        soon("requests", loadRequests);
        soon("state", loadState);
        break;
      case "inbox":
        if (inbox()) soon("inbox", loadInbox);
        soon("state", loadState);
        break;
      case "usage":
        soon("usage", loadUsage);
        break;
      case "host":
        soon("state", loadState);
        break;
      case "run-event":
      case "backlog":
        break;
    }
    for (const fn of listeners) { try { fn(ev); } catch { /* a bad listener never breaks the stream */ } }
  }

  function reloadAll() {
    void loadState();
    void loadRuns();
    void loadRequests();
    for (const p of Object.keys(taskMap())) void loadTasks(p);
    if (inbox()) void loadInbox();
  }

  onSettled(() => {
    reloadAll();
    void loadUsage();
    const clock = setInterval(() => setNow(Date.now()), 1000);
    let off: (() => void) | null = null;
    let dead = false;
    void transport().then((t) => { if (!dead) off = t.events(onEvent, setConnected); });

    let poll: ReturnType<typeof setInterval>;
    let usagePoll: ReturnType<typeof setInterval>;
    const schedule = () => {
      clearInterval(poll);
      clearInterval(usagePoll);
      poll = setInterval(reloadAll, document.hidden ? HIDDEN_POLL : VISIBLE_POLL);
      usagePoll = setInterval(() => void loadUsage(), document.hidden ? 5 * HIDDEN_POLL : HIDDEN_POLL);
    };
    const onVisibility = () => { schedule(); if (!document.hidden) reloadAll(); };
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      dead = true;
      off?.();
      clearInterval(clock);
      clearInterval(poll);
      clearInterval(usagePoll);
      document.removeEventListener("visibilitychange", onVisibility);
      for (const t of timers.values()) clearTimeout(t);
    };
  });

  const live: Live = {
    state, settled, error, connected, now,
    project: (slug) => state()?.projects.find((p) => p.slug === slug),
    harness: (id) => state()?.harnesses.find((h) => h.id === id),
    tasks: (p) => taskMap()[p],
    loadTasks,
    setTasks: (p, list) => setTaskMap((m) => ({ ...m, [p]: list })),
    beginWrite: (p) => {
      writeGen.set(p, (writeGen.get(p) ?? 0) + 1);
      writing.set(p, (writing.get(p) ?? 0) + 1);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        writing.set(p, Math.max(0, (writing.get(p) ?? 1) - 1));
        soon(`tasks:${p}`, () => loadTasks(p));
      };
    },
    steps: (p) => stepMap()[p],
    loadSteps,
    runs, requests, inbox, loadInbox, usage,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    reload: reloadAll,
    refreshState: () => void loadState(),
    refreshRuns: () => void loadRuns(),
    refreshRequests: () => void loadRequests(),
    refreshUsage: () => void loadUsage(),
  };

  return <LiveContext value={live}>{props.children}</LiveContext>;
}
