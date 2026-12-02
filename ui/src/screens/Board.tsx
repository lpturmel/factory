// One project's board: a "Live now" strip of the project's active runs, then the quiet kanban
// (ideas → backlog → doing → review → done). Pointer-event drag and drop (mouse, pen, long-press on
// touch) with an optimistic PATCH {status, order}, rollback and a toast on error; the card settles on
// drop. Keyboard: Alt+arrows on a card, or its menu's "Move to". Clicking a card opens its backlog file
// in the inspector sheet.
import "../styles/board.css";
import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { type CronPreset, WEEKDAYS, cronToPreset, describeCron, presetToCron } from "../shared/cron.ts";
import { useNavigate, useParams } from "@solidjs/router";
import type { BacklogSyncStatus, HarnessId, Project, Step, Task, TaskKind, TaskStatus } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { BOARD_FILTERS, type BoardFilter, COLUMNS, type CardDraft, type Move, TITLE_MAX, applyMove, attention, awaitsApproval, cardDraft, cardEditPatch, cardHarness, draftDirty, groupColumns, isActiveRun, keyboardMove, liveTile } from "../data/board.ts";
import { agoText, duration, safeUrl, ts } from "../data/format.ts";
import { runTrack, trackWord } from "../data/track.ts";
import { useToasts } from "../components/toast.tsx";
import { HarnessLogo, Icon } from "../components/icons.tsx";
import { Empty, Front, HarnessTile, IconButton, Markdown, Ping, RunnerMeta, Segmented, Sheet, Skeleton, Track } from "../components/ui.tsx";
import { DispatchDialog, type DispatchOpen } from "../components/Dispatch.tsx";

const FILTER_KEY = "factory-board-filter";

export default function Board() {
  const params = useParams();
  const live = useLive();
  const slug = () => params.project ?? "";
  const project = () => live.project(slug());

  createEffect(slug, (p) => {
    if (!p) return;
    void live.loadTasks(p);
    void live.loadSteps(p);
  });

  return (
    <Show when={project()} fallback={
      <Show when={live.settled()} fallback={<div class="page"><Skeleton lines={4} label="Loading the board" /></div>}>
        <div class="page"><Empty icon="board" title={`No project “${slug()}”`}>It may have been removed. <a href={href("/projects/new")}>Add a project</a> or pick one in the sidebar.</Empty></div>
      </Show>
    }>
      <BoardView project={project()!} />
    </Show>
  );
}

/** GitHub issues backlog: status for the header line, and the sync action. */
function useBacklog(project: () => Project) {
  const live = useLive();
  const toasts = useToasts();
  const [st, setSt] = createSignal<BacklogSyncStatus | null>(null);
  const [busy, setBusy] = createSignal(false);
  const github = () => project().settings?.backlog === "github";
  const load = (slug: string) => api.backlog(slug).then((x) => { if (x.project === project().slug) setSt(x); }, () => {});

  createEffect(() => [project().slug, github()] as const, ([slug, gh]) => {
    setSt(null);
    if (gh) void load(slug);
  });
  onSettled(() => live.subscribe((ev) => {
    if (ev.type === "backlog" && ev.project === project().slug && github()) void load(ev.project);
  }));

  async function sync() {
    setBusy(true);
    try {
      const x = await api.syncBacklog(project().slug);
      setSt(x);
      if (x.error) toasts.error(`Sync: ${x.error}`);
      else if (x.last) {
        const n = x.last.added + x.last.updated + x.last.closed + x.last.published;
        toasts.show(n ? `Synced: ${[x.last.added && `${x.last.added} new`, x.last.updated && `${x.last.updated} updated`, x.last.closed && `${x.last.closed} closed`, x.last.published && `${x.last.published} issues opened`].filter(Boolean).join(", ")}` : "Backlog is up to date");
      }
    } catch (e) { toasts.error(`Couldn't sync: ${errorText(e)}`); }
    finally { setBusy(false); }
  }

  const repo = () => st()?.repo ?? project().repo;
  const label = () => st()?.label ?? project().settings?.backlog_label ?? "factory";
  const issuesUrl = () => (repo() ? safeUrl(`https://github.com/${repo()}/issues?q=${encodeURIComponent(`is:issue is:open label:"${label()}"`)}`) : null);
  const status = () => {
    if (st()?.syncing || busy()) return "syncing…";
    if (st()?.error) return "sync failed";
    return st()?.last_sync_at ? `synced ${agoText(st()!.last_sync_at, live.now())}` : "not synced yet";
  };
  return { github, busy, sync, repo, label, issuesUrl, status, error: () => st()?.error ?? null };
}

interface DragState { slug: string; from: TaskStatus; offX: number; offY: number; ghost: HTMLElement }

function BoardView(props: { project: Project }) {
  const live = useLive();
  const toasts = useToasts();
  const navigate = useNavigate();
  const p = () => props.project.slug;
  const [filter, setFilterRaw] = createSignal<BoardFilter>(readFilter());
  const setFilter = (f: BoardFilter) => { setFilterRaw(f); try { localStorage.setItem(FILTER_KEY, f); } catch { /* storage blocked */ } };
  const [showFilter, setShowFilter] = createSignal(readFilter() !== "all");
  const [dispatch, setDispatch] = createSignal<DispatchOpen | null>(null);
  const [inspect, setInspect] = createSignal<string | null>(null);
  const [drag, setDrag] = createSignal<DragState | null>(null);
  const [over, setOver] = createSignal<{ status: TaskStatus; before: string | null } | null>(null);
  const [dropped, setDropped] = createSignal<string | null>(null);
  const [said, setSaid] = createSignal("");
  const backlog = useBacklog(() => props.project);

  const tasks = () => live.tasks(p());
  const steps = () => live.steps(p());
  const cols = createMemo(() => groupColumns(tasks() ?? [], filter()));
  const counts = createMemo(() => {
    const all = tasks() ?? [];
    return Object.fromEntries(BOARD_FILTERS.map((f) => [f.key, all.filter((t) => f.key === "all" || t.kind === f.key).length])) as Record<BoardFilter, number>;
  });
  const inspected = () => (inspect() ? tasks()?.find((t) => t.slug === inspect()) ?? null : null);
  const runHref = (t: Task) => href(`/p/${encodeURIComponent(p())}/runs/${encodeURIComponent(t.run!.id)}`);

  // ---------- moves ----------

  const colLabel = (s: TaskStatus) => COLUMNS.find((c) => c.key === s)?.label ?? s;

  async function move(m: Move, focusAfter = false) {
    const before = tasks();
    if (!before) return;
    const res = applyMove(before, m);
    if (!res?.changed) return;
    const t = before.find((x) => x.slug === m.slug)!;
    const end = live.beginWrite(p());
    live.setTasks(p(), res.tasks);
    setDropped(m.slug);
    setTimeout(() => setDropped((d) => (d === m.slug ? null : d)), 400);
    const n = res.tasks.filter((x) => x.status === m.status).length;
    setSaid(`Moved “${t.title}” to ${colLabel(m.status)}, position ${res.patch.order + 1} of ${n}.`);
    if (focusAfter) requestAnimationFrame(() => (document.querySelector(`[data-card="${CSS.escape(m.slug)}"] .card-open`) as HTMLElement | null)?.focus());
    try {
      await api.patchTask(p(), m.slug, res.patch);
    } catch (e) {
      live.setTasks(p(), before);
      setSaid(`Move failed. “${t.title}” is back in ${colLabel(t.status)}.`);
      toasts.error(`Couldn't move “${t.title}”: ${errorText(e)}`);
    } finally {
      end();
    }
  }

  function onCardKey(e: KeyboardEvent, t: Task) {
    if (!e.altKey || e.metaKey || e.ctrlKey) return;
    const dir = ({ ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as const)[e.key as "ArrowLeft"];
    if (!dir) return;
    e.preventDefault();
    const m = keyboardMove(tasks() ?? [], t.slug, dir, filter());
    if (m) void move(m, true);
  }

  async function remove(t: Task) {
    if (!confirm(`Delete “${t.title}”? This deletes .factory/backlog/${t.slug}.md.`)) return;
    const before = tasks() ?? [];
    const end = live.beginWrite(p());
    live.setTasks(p(), before.filter((x) => x.slug !== t.slug));
    try { await api.deleteTask(p(), t.slug); toasts.show(`Deleted “${t.title}”`); }
    catch (e) { live.setTasks(p(), before); toasts.error(`Couldn't delete: ${errorText(e)}`); }
    finally { end(); }
  }

  // ---------- pointer drag ----------

  let scroller!: HTMLDivElement;
  let pending: { slug: string; x: number; y: number; el: HTMLElement; pointerId: number; touch: boolean; timer?: ReturnType<typeof setTimeout> } | null = null;
  let pointer = { x: 0, y: 0 };
  let raf = 0;
  let suppressClick = false;

  function startDrag(el: HTMLElement, slugv: string, x: number, y: number) {
    const t = tasks()?.find((k) => k.slug === slugv);
    if (!t) return;
    const r = el.getBoundingClientRect();
    const ghost = el.cloneNode(true) as HTMLElement;
    ghost.classList.add("ghost");
    ghost.removeAttribute("data-card");
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.width = `${r.width}px`;
    document.body.appendChild(ghost);
    const d: DragState = { slug: slugv, from: t.status, offX: x - r.left, offY: y - r.top, ghost };
    setDrag(d);
    pointer = { x, y };
    placeGhost();
    hitTest();
    document.body.classList.add("is-dragging");
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(frame);
    try { navigator.vibrate?.(8); } catch { /* not supported */ }
  }

  function placeGhost() {
    const d = drag();
    if (d) d.ghost.style.transform = `translate3d(${pointer.x - d.offX}px, ${pointer.y - d.offY}px, 0) rotate(-3deg) scale(1.04)`;
  }

  function hitTest() {
    const d = drag();
    if (!d) return;
    const el = document.elementFromPoint(pointer.x, pointer.y) as HTMLElement | null;
    const col = el?.closest<HTMLElement>("[data-col]");
    if (!col) return;
    const status = col.dataset.col as TaskStatus;
    let before: string | null = null;
    for (const c of col.querySelectorAll<HTMLElement>("[data-card]")) {
      if (c.dataset.card === d.slug) continue;
      const r = c.getBoundingClientRect();
      if (pointer.y < r.top + r.height / 2) { before = c.dataset.card!; break; }
    }
    const o = over();
    if (!o || o.status !== status || o.before !== before) setOver({ status, before });
  }

  // Auto-scroll the board sideways and the page up/down near the edges while dragging.
  function frame() {
    if (!drag()) return;
    const r = scroller.getBoundingClientRect();
    const edge = 56;
    if (pointer.x < r.left + edge) scroller.scrollLeft -= Math.ceil((r.left + edge - pointer.x) / 4);
    else if (pointer.x > r.right - edge) scroller.scrollLeft += Math.ceil((pointer.x - (r.right - edge)) / 4);
    if (pointer.y < 70) window.scrollBy(0, -Math.ceil((70 - pointer.y) / 4));
    else if (pointer.y > window.innerHeight - 70) window.scrollBy(0, Math.ceil((pointer.y - window.innerHeight + 70) / 4));
    hitTest();
    raf = requestAnimationFrame(frame);
  }

  function endDrag(commit: boolean) {
    const d = drag();
    cancelAnimationFrame(raf);
    document.body.classList.remove("is-dragging");
    if (!d) return;
    d.ghost.remove();
    if (commit) hitTest();
    const o = over();
    setDrag(null);
    setOver(null);
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 0);
    if (commit && o) void move({ slug: d.slug, status: o.status, before: o.before === d.slug ? null : o.before });
  }

  function onPointerDown(e: PointerEvent, t: Task) {
    if (e.button !== 0 || drag()) return;
    const target = e.target as HTMLElement;
    if (target.closest("button:not(.card-open), a, input, textarea, select, [role=menu]")) return;
    const el = e.currentTarget as HTMLElement;
    const touch = e.pointerType === "touch";
    pending = { slug: t.slug, x: e.clientX, y: e.clientY, el, pointerId: e.pointerId, touch };
    if (touch) pending.timer = setTimeout(() => { if (pending) { startDrag(pending.el, pending.slug, pointer.x || pending.x, pointer.y || pending.y); pending = null; } }, 260);
    pointer = { x: e.clientX, y: e.clientY };
  }

  onSettled(() => {
    const onMove = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
      if (pending && !drag()) {
        const dist = Math.hypot(e.clientX - pending.x, e.clientY - pending.y);
        if (pending.touch) { if (dist > 10) { clearTimeout(pending.timer); pending = null; } return; }
        if (dist > 5) { const pd = pending; pending = null; startDrag(pd.el, pd.slug, e.clientX, e.clientY); }
        return;
      }
      // Hit-test on every move too, not only per animation frame: a quick flick can be
      // released before the next frame, and frames don't run in a background tab.
      if (drag()) { e.preventDefault(); placeGhost(); hitTest(); }
    };
    const onUp = (e: PointerEvent) => {
      pointer = { x: e.clientX, y: e.clientY };
      if (pending) { clearTimeout(pending.timer); pending = null; }
      if (drag()) endDrag(true);
    };
    const onCancel = (e: PointerEvent) => {
      if (pending) { clearTimeout(pending.timer); pending = null; }
      // Touch drags continue through touch events when the browser cancels the pointer.
      if (drag() && e.pointerType !== "touch") endDrag(false);
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!drag()) return;
      e.preventDefault();
      const tp = e.touches[0];
      if (tp) { pointer = { x: tp.clientX, y: tp.clientY }; placeGhost(); }
    };
    const onTouchEnd = () => { if (drag()) endDrag(true); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && drag()) { e.preventDefault(); endDrag(false); } };
    const onClickCapture = (e: MouseEvent) => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); } };
    const onContext = (e: Event) => { if (drag() || pending?.touch) e.preventDefault(); };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd);
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClickCapture, true);
    window.addEventListener("contextmenu", onContext);
    return () => {
      endDrag(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("contextmenu", onContext);
    };
  });

  // ---------- live now ----------

  const liveNow = createMemo(() => {
    const list = (tasks() ?? []).filter((t) => isActiveRun(t.run));
    const rank = (t: Task) => (t.run!.state === "needs-you" || t.run!.state === "waiting-secrets" ? 0 : t.run!.state === "running" ? 1 : 2);
    return list.sort((a, b) => rank(a) - rank(b) || ts(b.run!.updated_at) - ts(a.run!.updated_at));
  });
  /** Secret requests for this project that no live tile already covers. */
  const looseRequests = createMemo(() => {
    const covered = new Set(liveNow().map((t) => t.slug));
    return live.requests().filter((r) => r.project === p() && !(r.task && covered.has(r.task)));
  });

  const host = () => live.state()?.hosts.find((h) => h.name === props.project.host)?.label ?? props.project.host;

  return (
    <div class="page board-page">
      <header class="page-head">
        <div class="page-title">
          <span class="eyebrow">
            {props.project.displayPath} · {host()}
            <Show when={backlog.github()}>
              {" · "}<Show when={backlog.issuesUrl()} fallback={<span>GitHub issues</span>}><a href={backlog.issuesUrl()!} target="_blank" rel="noreferrer">{backlog.repo()} issues</a></Show>
              {" "}label:{backlog.label()} · <span class={{ "t-rose": !!backlog.error() }} title={backlog.error() ?? undefined}>{backlog.status()}</span>
            </Show>
          </span>
          <h1>{props.project.name}</h1>
          <Show when={props.project.error}><span class="meta t-rose">{props.project.error}</span></Show>
        </div>
        <IconButton icon="search" label="Filter cards" pressed={showFilter()} onClick={() => { const next = !showFilter(); setShowFilter(next); if (!next) setFilter("all"); }} />
        <Show when={backlog.github()}>
          <IconButton icon="sync" label="Sync the backlog with GitHub issues now" disabled={backlog.busy()} onClick={() => void backlog.sync()} />
        </Show>
        <button type="button" class="btn primary" onClick={() => setDispatch({ kind: "task" })}><Icon name="plus" size={13} stroke={1.8} />Card</button>
      </header>

      <Show when={showFilter()}>
        <div class="board-filter">
          <Segmented label="Show cards" value={filter()} onChange={setFilter} options={BOARD_FILTERS.map((f) => ({ ...f, count: counts()[f.key] }))} />
          <a class="meta" href={href(`/p/${encodeURIComponent(p())}/pipeline`)}>{steps()?.length ?? "—"} step files →</a>
        </div>
      </Show>

      <Show when={liveNow().length || looseRequests().length}>
        <section class="live-strip" aria-label="Live now">
          <For each={liveNow()} keyed={(t) => t.slug}>
            {(t) => {
              const r = () => t().run!;
              const tile = () => liveTile(r());
              const needs = () => tile().needs;
              const word = () => trackWord(r());
              const att = () => attention(r());
              const meta = () => (r().kind === "goal" ? `↻ ${r().iteration}/${r().max_iterations}` : r().pr ? `PR ${r().pr!.number}` : duration(live.now() - ts(r().started_at)));
              return (
                <a class={["live-tile", { edge: tile().edge }]} href={runHref(t())} title={att()?.headline ?? r().note}>
                  <span class="live-title">
                    <span class="grow ellipsis">{t().title}</span>
                    <Show when={needs()}><Ping label="Needs you" /></Show>
                  </span>
                  <Track segs={runTrack(r(), steps())} />
                  <span class="live-meta">
                    <span class={["grow", "ellipsis", needs() ? "t-ember" : null]}>{needs() ? (att()?.action === "secrets" ? "waiting · key" : word().text) : word().text}</span>
                    <span class={{ "t-iris": r().kind === "goal" }}>{meta()}</span>
                  </span>
                </a>
              );
            }}
          </For>
          <For each={looseRequests()} keyed={(r) => r.id}>
            {(q) => (
              <a class="live-tile" href={href("/secrets")} title={q().why}>
                <span class="live-title"><span class="grow ellipsis mono">{q().name}</span><Ping label="Needs you" /></span>
                <Track segs={["needs", "todo", "todo", "todo"]} label="waiting on a secret" />
                <span class="live-meta"><span class="grow ellipsis t-ember">grant key</span><Show when={q().harness}><HarnessLogo harness={q().harness!} size={12} /></Show></span>
              </a>
            )}
          </For>
        </section>
      </Show>

      <p class="sr-only" aria-live="polite">{said()}</p>

      <div class="board-scroll" ref={scroller}>
        <Show when={tasks()} fallback={<div class="board-grid"><For each={COLUMNS}>{() => <section class="col"><Skeleton lines={3} /></section>}</For></div>}>
          <div class={["board-grid", { dragging: !!drag() }]}>
            <For each={COLUMNS}>
              {(c) => (
                <section class={["col", `col-${c.key}`, { over: !!drag() && over()?.status === c.key }]} data-col={c.key} aria-labelledby={`col-${c.key}`}>
                  <div class="col-head">
                    <span class={["col-dot", c.key]} aria-hidden="true" />
                    <h2 id={`col-${c.key}`}>{c.label}</h2>
                    <span class="col-n" aria-label={`${cols()[c.key].length} cards`}>{cols()[c.key].length}</span>
                  </div>
                  <div class="col-cards">
                    <For each={cols()[c.key]} keyed={(t: Task) => t.slug}>
                      {(t) => (
                        <>
                          <Show when={over()?.status === c.key && over()?.before === t().slug && drag()?.slug !== t().slug}><div class="drop-line" aria-hidden="true" /></Show>
                          <Card task={t()} steps={steps()} selected={inspect() === t().slug} harness={cardHarness(t(), props.project.settings?.runner)}
                            dragging={drag()?.slug === t().slug} dropped={dropped() === t().slug}
                            onPointerDown={(e) => onPointerDown(e, t())} onKey={(e) => onCardKey(e, t())}
                            onOpen={() => setInspect(t().slug)}
                            onRun={() => t().run && navigate(runHref(t()))}
                            onDispatch={(kind) => setDispatch({ kind, task: t().slug })}
                            onMove={(s) => void move({ slug: t().slug, status: s, before: null }, true)}
                            onDelete={() => void remove(t())} />
                        </>
                      )}
                    </For>
                    <Show when={over()?.status === c.key && over()?.before === null}><div class="drop-line" aria-hidden="true" /></Show>
                    <Show when={!cols()[c.key].length && !(over()?.status === c.key)}>
                      <p class="col-empty">{filter() === "all" ? "—" : "no matching cards"}</p>
                    </Show>
                  </div>
                  <Show when={c.key === "ideas" || c.key === "backlog"}>
                    <button type="button" class="btn text block" aria-label={`Add a card to ${c.label}`}
                      onClick={() => setDispatch({ kind: filter() === "goal" ? "goal" : "task", status: c.key })}>+ Add</button>
                  </Show>
                </section>
              )}
            </For>
          </div>
        </Show>
      </div>
      <p class="meta board-help">Drag cards between columns, or focus a card and press <kbd>Alt</kbd> + arrows.</p>

      <Show when={inspected()}>
        <CardSheet task={inspected()!} project={props.project} onClose={() => setInspect(null)}
          onDispatch={(kind) => { setInspect(null); setDispatch({ kind, task: inspected()!.slug }); }} runHref={runHref} />
      </Show>

      <Show when={dispatch()}>
        <DispatchDialog project={props.project} open={dispatch()!} onClose={() => setDispatch(null)}
          onDispatched={(run) => navigate(href(`/p/${encodeURIComponent(p())}/runs/${encodeURIComponent(run.id)}`))} />
      </Show>
    </div>
  );
}

function readFilter(): BoardFilter {
  try { const v = localStorage.getItem(FILTER_KEY); if (v === "task" || v === "goal" || v === "all") return v; } catch { /* storage blocked */ }
  return "all";
}

// ---------- card ----------

interface CardProps {
  task: Task;
  steps: Step[] | undefined;
  /** run → card → project default (cardHarness) */
  harness: HarnessId | null;
  selected: boolean;
  dragging: boolean;
  dropped: boolean;
  onPointerDown: (e: PointerEvent) => void;
  onKey: (e: KeyboardEvent) => void;
  onOpen: () => void;
  onRun: () => void;
  onDispatch: (kind: TaskKind) => void;
  onMove: (s: TaskStatus) => void;
  onDelete: () => void;
}

function Card(props: CardProps) {
  const run = () => props.task.run;
  const kind = () => (props.task.status === "ideas" ? "idea" : props.task.status === "done" ? "done" : "active");
  const showTrack = () => !!run() && props.task.status !== "done" && run()!.state !== "done";
  const waitingKey = () => !!run() && (run()!.state === "waiting-secrets" || !!run()!.waiting_on?.secrets?.length);
  const src = () => {
    const r = run();
    if (r?.pr) return `PR ${r.pr.number}`;
    const s = props.task.source;
    return s ? s.replace(/^gh#/, "#") : null;
  };
  const label = () => {
    const r = run();
    const state = r ? `, ${r.state === "done" ? "done" : trackWord(r).text}` : "";
    return `${props.task.title}${props.task.kind === "goal" ? ", goal loop" : ""}${state}`;
  };

  return (
    <article class={["card", kind(), { dragging: props.dragging, "qm-settle": props.dropped, selected: props.selected, broken: !!props.task.error }]}
      data-card={props.task.slug} onPointerDown={(e) => props.onPointerDown(e)} onKeyDown={(e) => props.onKey(e)}>
      <button type="button" class="card-open" aria-label={label()} onClick={() => props.onOpen()}>
        <span class="card-title">{props.task.title}</span>
      </button>
      <CardMenu task={props.task} onDispatch={props.onDispatch} onMove={props.onMove} onDelete={props.onDelete} onOpen={props.onOpen} onRun={props.onRun} />
      <Show when={showTrack()}>
        <Track segs={runTrack(run(), props.steps)} class="card-track" />
      </Show>
      <Show when={props.task.kind === "goal" || waitingKey() || src() || props.harness || props.task.error || props.task.schedule}>
      <span class="card-meta">
        <Show when={props.task.kind === "goal"}><Icon name="loop" size={14} class="t-iris" /><span class="sr-only">goal loop</span></Show>
        <Show when={waitingKey()}><Icon name="key" size={14} class="t-ember" /><span class="sr-only">waiting on a secret</span></Show>
        <Show when={props.task.error}><span class="t-rose" title={props.task.error!}>unreadable</span></Show>
        <Show when={props.task.schedule}>
          <span class={["card-sched", { off: !props.task.schedule!.enabled || !!props.task.schedule!.error }]} title={scheduleTitle(props.task.schedule!)}>
            <Icon name="clock" size={13} /><span class="sr-only">{scheduleTitle(props.task.schedule!)}</span>
          </span>
        </Show>
        <span class="grow ellipsis">{src()}</span>
        <Show when={props.harness}><HarnessTile harness={props.harness!} size="md" /></Show>
      </span>
      </Show>
    </article>
  );
}

function CardMenu(props: { task: Task; onDispatch: (k: TaskKind) => void; onMove: (s: TaskStatus) => void; onDelete: () => void; onOpen: () => void; onRun: () => void }) {
  const [open, setOpen] = createSignal(false);
  let btn!: HTMLButtonElement;
  let menu: HTMLDivElement | undefined;
  const active = () => isActiveRun(props.task.run);
  const close = (refocus = true) => { setOpen(false); if (refocus) btn.focus(); };
  const items = () => menu ? [...menu.querySelectorAll<HTMLElement>("[role=menuitem]")] : [];

  createEffect(open, (o) => {
    if (!o) return;
    requestAnimationFrame(() => items()[0]?.focus());
    const onDoc = (e: PointerEvent) => { if (!menu?.contains(e.target as Node) && e.target !== btn) close(false); };
    document.addEventListener("pointerdown", onDoc);
    return () => document.removeEventListener("pointerdown", onDoc);
  });

  const onKey = (e: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); list[(i + 1) % list.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === "Tab") close(false);
  };
  const pick = (fn: () => void) => () => { close(); fn(); };

  return (
    <div class={["menu-wrap", "card-menu", { open: open() }]}>
      <button type="button" ref={btn} class="icon-btn xs" aria-haspopup="menu" aria-expanded={open() ? "true" : "false"}
        aria-label={`Actions for ${props.task.title}`} onClick={() => setOpen(!open())}>
        <Icon name="dots" size={16} stroke={2.4} />
      </button>
      <Show when={open()}>
        <div class="menu" role="menu" ref={(el) => { menu = el; }} onKeyDown={onKey} aria-label={`Actions for ${props.task.title}`}>
          <button type="button" role="menuitem" onClick={pick(props.onOpen)}><Icon name="file" size={14} />Open card file</button>
          <Show when={props.task.run}>
            <button type="button" role="menuitem" onClick={pick(props.onRun)}><Icon name="runs" size={14} />Open run</button>
          </Show>
          <Show when={!active()}>
            <button type="button" role="menuitem" onClick={pick(() => props.onDispatch("task"))}><Icon name="play" size={14} />Dispatch as task…</button>
            <button type="button" role="menuitem" onClick={pick(() => props.onDispatch("goal"))}><Icon name="loop" size={14} />Run as goal loop…</button>
          </Show>
          <div class="menu-sep" role="separator" />
          <span class="menu-label">Move to</span>
          <For each={COLUMNS.filter((c) => c.key !== props.task.status)}>
            {(c) => <button type="button" role="menuitem" onClick={pick(() => props.onMove(c.key))}>{c.label}</button>}
          </For>
          <div class="menu-sep" role="separator" />
          <button type="button" role="menuitem" class="danger" disabled={active()} onClick={pick(props.onDelete)}><Icon name="trash" size={14} />Delete card</button>
        </div>
      </Show>
    </div>
  );
}

// ---------- inspector ----------

/** The card's backlog file: front matter, then its body as muted markdown. */
function CardSheet(props: { task: Task; project: Project; onClose: () => void; onDispatch: (k: TaskKind) => void; runHref: (t: Task) => string }) {
  const live = useLive();
  const toasts = useToasts();
  const t = () => props.task;
  const r = () => t().run;
  const active = () => isActiveRun(r());
  const canEdit = () => !t().error && !active();

  // Edit mode. The draft is seeded only when Edit is clicked, so live updates never overwrite typing.
  const [draft, setDraft] = createSignal<CardDraft | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const editing = () => draft() !== null;
  const patchDraft = (d: Partial<CardDraft>) => setDraft((x) => (x ? { ...x, ...d } : x));
  const stopEditing = () => { setDraft(null); setErr(null); };
  // Another card opened in the same sheet: drop the form.
  createEffect(() => props.task.slug, () => { stopEditing(); setBusy(false); });

  /** True when it's fine to leave the form: nothing changed, or the user agreed to discard. */
  const mayDiscard = () => {
    const d = draft();
    return !d || !draftDirty(t(), d) || confirm(`Discard your changes to “${t().title}”?`);
  };
  const cancel = () => { if (mayDiscard()) stopEditing(); };
  const close = () => { if (mayDiscard()) { stopEditing(); props.onClose(); } };

  async function save() {
    const d = draft();
    if (!d || busy()) return;
    const { patch, error } = cardEditPatch(t(), d);
    if (error) { setErr(error); return; }
    if (!patch) { stopEditing(); return; }
    const project = props.project.slug, slug = t().slug;
    setBusy(true);
    setErr(null);
    const end = live.beginWrite(project);
    try {
      const next = await api.patchTask(project, slug, patch);
      live.setTasks(project, (live.tasks(project) ?? []).map((x) => (x.slug === slug ? next : x)));
      if (t().slug === slug) stopEditing();
      toasts.show("Saved");
    } catch (e) {
      if (t().slug === slug) setErr(errorText(e));
    } finally {
      end();
      setBusy(false);
    }
  }

  // Escape in the form cancels (with the discard check) instead of reaching the sheet's own handler.
  // A native listener on the form runs before the sheet's document listener.
  const formRef = (el: HTMLFormElement) => {
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      cancel();
    });
  };
  const sourceUrl = () => safeUrl(t().sourceUrl);
  const prUrl = () => safeUrl(r()?.pr?.url);
  const rows = createMemo(() => {
    const out: { k: string; v: JSX.Element; tone?: "lime" | "rose" | "iris" | "ember" }[] = [
      { k: "kind", v: t().kind, tone: t().kind === "goal" ? "iris" : undefined },
      { k: "status", v: t().status },
    ];
    const runner = t().runner ?? props.project.settings?.runner;
    if (runner) out.push({ k: "runner", v: <><RunnerMeta runner={runner} size={12} />{t().runner ? "" : " (default)"}</> });
    if (t().secrets.length) out.push({ k: "secrets", v: t().secrets.join(", ") });
    if (t().source) out.push({ k: "source", v: t().source! });
    if (t().author) out.push({ k: "author", v: t().author! });
    if (r()) {
      const w = trackWord(r()!);
      out.push({ k: "run", v: `${r()!.state}${r()!.state === "running" && w.text ? ` · ${w.text}` : ""}`, tone: r()!.state === "running" ? "lime" : r()!.state === "failed" ? "rose" : r()!.state === "needs-you" || r()!.state === "waiting-secrets" ? "ember" : undefined });
    }
    if (t().error) out.push({ k: "error", v: t().error!, tone: "rose" });
    return out;
  });
  return (
    <Sheet label={`Card file: ${t().title}`} path={t().file} onClose={close}
      actions={<>
        <Show when={r()}><a class="btn sm" href={props.runHref(t())}>Open run</a></Show>
        <Show when={canEdit() && !editing()}>
          <button type="button" class="btn sm" onClick={() => { setErr(null); setDraft(cardDraft(t())); }}>Edit</button>
          <button type="button" class="btn sm" onClick={() => props.onDispatch(t().kind)}>Dispatch</button>
        </Show>
      </>}>
      <Front rows={rows()} />
      <Show when={r() && (attention(r()) || awaitsApproval(r()))}>
        <p class="note needs"><Icon name="alert" /><span>{attention(r())!.headline}</span></p>
      </Show>
      <Show when={editing()} fallback={<>
        <Show when={!t().error}><ScheduleSection task={t()} project={props.project.slug} /></Show>
        <Show when={t().body.trim()} fallback={<p class="md">{canEdit() ? "No body yet." : `No body yet. Edit ${t().file} to add detail.`}</p>}>
          <Markdown text={t().body} />
        </Show>
      </>}>
        <form ref={formRef} class="card-edit" aria-label="Edit card" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <label class="field">
            <span class="field-label">Title</span>
            <input type="text" value={draft()!.title} autocomplete="off"
              onInput={(e) => patchDraft({ title: e.currentTarget.value })} />
          </label>
          <div class="field">
            <span class="field-label">Kind</span>
            <Segmented label="Kind" value={draft()!.kind} options={[{ key: "task", label: "Task" }, { key: "goal", label: "Goal loop" }]}
              onChange={(k) => patchDraft({ kind: k })} />
          </div>
          <label class="field">
            <span class="field-label">Body · markdown{draft()!.kind === "goal" ? " · checklist under ## Done when" : ""}</span>
            <textarea class="mono" rows={12} spellcheck={false} value={draft()!.body}
              onInput={(e) => patchDraft({ body: e.currentTarget.value })} />
          </label>
          <Show when={t().source?.startsWith("gh#")}>
            <span class="hint">Edits stay on this card; the GitHub issue isn't changed. A later edit of the issue on GitHub replaces the title and body.</span>
          </Show>
          <Show when={err()}><p class="note fail" role="alert"><Icon name="alert" /><span>{err()}</span></p></Show>
          <div class="row wrap">
            <span class="grow" />
            <button type="button" class="btn sm text" disabled={busy()} onClick={cancel}>Cancel</button>
            <button type="submit" class="btn sm primary" disabled={busy()}>{busy() ? "Saving…" : "Save"}</button>
          </div>
        </form>
      </Show>
      <Show when={sourceUrl() || prUrl()}>
        <div class="row wrap">
          <Show when={sourceUrl()}><a class="chip outline" href={sourceUrl()!} target="_blank" rel="noreferrer"><Icon name="github" size={12} />{t().source ?? "source"} ↗</a></Show>
          <Show when={prUrl()}><a class="chip outline" href={prUrl()!} target="_blank" rel="noreferrer"><Icon name="github" size={12} />PR #{r()!.pr!.number} ↗</a></Show>
        </div>
      </Show>
    </Sheet>
  );
}

// ---------- schedule ----------

type PresetKind = CronPreset["kind"];
const PRESETS: { key: PresetKind; label: string }[] = [
  { key: "minutes", label: "Every N minutes" },
  { key: "hours", label: "Every N hours" },
  { key: "daily", label: "Daily at…" },
  { key: "weekly", label: "Weekly on…" },
  { key: "custom", label: "Custom cron" },
];

const whenText = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function scheduleTitle(s: NonNullable<Task["schedule"]>): string {
  if (s.error) return `Schedule: ${s.error}`;
  return `${describeCron(s.cron)}${s.enabled ? "" : " (off)"}`;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const clampInt = (v: string, lo: number, hi: number, dflt: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && v.trim() !== "" ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** The card's recurring dispatch: preset picker that builds a cron, On/Off, Save and Remove. */
function ScheduleSection(props: { task: Task; project: string }) {
  const toasts = useToasts();
  const sc = () => props.task.schedule;
  const [adding, setAdding] = createSignal(false);
  const [kind, setKind] = createSignal<PresetKind>("daily");
  const [everyMin, setEveryMin] = createSignal("15");
  const [everyHour, setEveryHour] = createSignal("2");
  const [time, setTime] = createSignal("09:00");
  const [day, setDay] = createSignal(1);
  const [custom, setCustom] = createSignal("");
  const [enabled, setEnabled] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);

  // Load the saved schedule into the form (again when another card opens or the saved schedule changes).
  createEffect(() => [props.task.slug, sc()?.cron ?? null, sc()?.enabled ?? null] as const, ([, cron, on]) => {
    setAdding(false);
    setErr(null);
    setEnabled(on ?? true);
    const p = cronToPreset(cron ?? "0 9 * * *");
    setKind(p.kind);
    setCustom(cron ?? "");
    if (p.kind === "minutes") setEveryMin(String(p.every));
    if (p.kind === "hours") setEveryHour(String(p.every));
    if (p.kind === "daily" || p.kind === "weekly") setTime(`${pad2(p.hour)}:${pad2(p.minute)}`);
    if (p.kind === "weekly") setDay(p.day);
  });

  const cron = createMemo(() => {
    const [hh, mm] = time().split(":").map((x) => Number(x));
    const hour = Number.isFinite(hh) ? hh : 9, minute = Number.isFinite(mm) ? mm : 0;
    switch (kind()) {
      case "minutes": return presetToCron({ kind: "minutes", every: clampInt(everyMin(), 1, 59, 15) });
      case "hours": return presetToCron({ kind: "hours", every: clampInt(everyHour(), 1, 23, 2) });
      case "daily": return presetToCron({ kind: "daily", hour, minute });
      case "weekly": return presetToCron({ kind: "weekly", day: day(), hour, minute });
      case "custom": return custom().trim();
    }
  });

  const pickKind = (k: PresetKind) => {
    if (k === "custom" && !custom().trim()) setCustom(cron());
    setKind(k);
  };

  async function save(next: { cron: string; enabled: boolean } | null) {
    setBusy(true);
    setErr(null);
    try {
      await api.patchTask(props.project, props.task.slug, { schedule: next });
      if (!next) toasts.show("Schedule removed");
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const editing = () => !!sc() || adding();
  const nextText = () => {
    const s = sc();
    if (!s || !s.enabled || s.error) return null;
    if (!s.next_at) return "never (no matching date)";
    return Date.parse(s.next_at) <= Date.now() ? "due now" : whenText(s.next_at);
  };

  return (
    <section class="sched" aria-label="Schedule">
      <div class="row">
        <span class="label grow">Schedule</span>
        <Show when={sc()}>
          <span class={["chip", "sm", sc()!.enabled && !sc()!.error ? "lime" : "outline"]}>{sc()!.error ? "invalid" : sc()!.enabled ? "on" : "off"}</span>
        </Show>
      </div>
      <Show when={editing()} fallback={
        <div class="row wrap">
          <button type="button" class="btn sm" onClick={() => setAdding(true)}><Icon name="clock" size={14} />Add schedule</button>
          <span class="hint">Dispatch this card by itself every few minutes, hours, or on set days.</span>
        </div>
      }>
        <Show when={sc()}>
          <dl class="front">
            <dt>runs</dt><dd>{sc()!.error ? sc()!.cron : describeCron(sc()!.cron)}</dd>
            <Show when={sc()!.error}><dt>error</dt><dd class="rose">{sc()!.error}</dd></Show>
            <Show when={nextText()}><dt>next</dt><dd>{nextText()}</dd></Show>
            <Show when={sc()!.last_at}>
              <dt>last</dt>
              <dd class={sc()!.last?.startsWith("failed") ? "rose" : sc()!.last?.startsWith("skipped") ? "ember" : undefined}>
                {whenText(sc()!.last_at!)}{sc()!.last ? ` · ${sc()!.last}` : ""}
              </dd>
            </Show>
          </dl>
        </Show>
        <div class="sched-form">
          <label class="field">
            <span class="field-label">Repeat</span>
            <select value={kind()} onChange={(e) => pickKind(e.currentTarget.value as PresetKind)}>
              <For each={PRESETS}>{(o) => <option value={o.key}>{o.label}</option>}</For>
            </select>
          </label>
          <Show when={kind() === "minutes"}>
            <label class="field">
              <span class="field-label">Minutes</span>
              <input type="number" min="1" max="59" class="mono" value={everyMin()} onInput={(e) => setEveryMin(e.currentTarget.value)} />
            </label>
          </Show>
          <Show when={kind() === "hours"}>
            <label class="field">
              <span class="field-label">Hours</span>
              <input type="number" min="1" max="23" class="mono" value={everyHour()} onInput={(e) => setEveryHour(e.currentTarget.value)} />
            </label>
          </Show>
          <Show when={kind() === "weekly"}>
            <label class="field">
              <span class="field-label">Day</span>
              <select value={String(day())} onChange={(e) => setDay(Number(e.currentTarget.value))}>
                <For each={[1, 2, 3, 4, 5, 6, 0]}>{(d) => <option value={String(d)}>{WEEKDAYS[d]}</option>}</For>
              </select>
            </label>
          </Show>
          <Show when={kind() === "daily" || kind() === "weekly"}>
            <label class="field">
              <span class="field-label">At</span>
              <input type="time" class="mono" value={time()} onInput={(e) => setTime(e.currentTarget.value)} />
            </label>
          </Show>
          <Show when={kind() === "custom"}>
            <label class="field sched-cron">
              <span class="field-label">Cron · min hour day month weekday</span>
              <input type="text" class="mono" spellcheck={false} autocomplete="off" placeholder="*/30 9-17 * * 1-5" value={custom()} onInput={(e) => setCustom(e.currentTarget.value)} />
            </label>
          </Show>
        </div>
        <Show when={kind() !== "custom"}><span class="hint">cron <span class="mono">{cron()}</span> · server time</span></Show>
        <Show when={err()}><p class="note fail" role="alert"><Icon name="alert" /><span>{err()}</span></p></Show>
        <div class="row wrap">
          <Segmented label="Schedule on or off" value={enabled() ? "on" : "off"} options={[{ key: "on", label: "On" }, { key: "off", label: "Off" }]}
            onChange={(k) => setEnabled(k === "on")} />
          <span class="grow" />
          <Show when={sc()} fallback={<button type="button" class="btn sm text" onClick={() => { setAdding(false); setErr(null); }}>Cancel</button>}>
            <button type="button" class="btn sm text danger" disabled={busy()} onClick={() => void save(null)}>Remove</button>
          </Show>
          <button type="button" class="btn sm primary" disabled={busy() || !cron()} onClick={() => void save({ cron: cron(), enabled: enabled() })}>Save</button>
        </div>
      </Show>
    </section>
  );
}
