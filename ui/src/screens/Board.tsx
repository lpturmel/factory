// One project's kanban: ideas → backlog → doing → review → done. Pointer-event drag and drop
// (mouse, pen, long-press on touch) with an optimistic PATCH {status, order}, rollback and a toast
// on error. Keyboard: Alt+arrows on a card, or its menu's "Move to".
import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import { useNavigate, useParams } from "@solidjs/router";
import type { BacklogSyncStatus, Project, Step, Task, TaskKind, TaskStatus } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { BOARD_FILTERS, type BoardFilter, COLUMNS, type Move, applyMove, attention, awaitsApproval, cardProgress, cardTone, groupColumns, isActiveRun, keyboardMove } from "../data/board.ts";
import { duration, harnessLabel, plural, safeUrl, shortRunner, ts } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Ago, Clamp, Empty, KindTag, Ping, RunnerChip, Segmented, Skeleton } from "../components/ui.tsx";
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

/** Header line: where the cards come from; for GitHub issues, the last sync and a Sync button. */
function BacklogSource(props: { project: Project }) {
  const live = useLive();
  const toasts = useToasts();
  const [st, setSt] = createSignal<BacklogSyncStatus | null>(null);
  const [busy, setBusy] = createSignal(false);
  const github = () => props.project.settings?.backlog === "github";
  const load = (slug: string) => api.backlog(slug).then((x) => { if (x.project === props.project.slug) setSt(x); }, () => {});

  createEffect(() => [props.project.slug, github()] as const, ([slug, gh]) => {
    setSt(null);
    if (gh) void load(slug);
  });
  onSettled(() => live.subscribe((ev) => {
    if (ev.type === "backlog" && ev.project === props.project.slug && github()) void load(ev.project);
  }));

  async function sync() {
    setBusy(true);
    try {
      const x = await api.syncBacklog(props.project.slug);
      setSt(x);
      if (x.error) toasts.error(`Sync: ${x.error}`);
      else if (x.last) {
        const n = x.last.added + x.last.updated + x.last.closed + x.last.published;
        toasts.show(n ? `Synced: ${[x.last.added && `${x.last.added} new`, x.last.updated && `${x.last.updated} updated`, x.last.closed && `${x.last.closed} closed`, x.last.published && `${x.last.published} issues opened`].filter(Boolean).join(", ")}` : "Backlog is up to date");
      }
    } catch (e) { toasts.error(`Couldn't sync: ${errorText(e)}`); }
    finally { setBusy(false); }
  }

  const repo = () => st()?.repo ?? props.project.repo;
  const label = () => st()?.label ?? props.project.settings?.backlog_label ?? "factory";
  const issuesUrl = () => (repo() ? safeUrl(`https://github.com/${repo()}/issues?q=${encodeURIComponent(`is:issue is:open label:"${label()}"`)}`) : null);

  return (
    <Show when={github()} fallback={<span>Backlog <span class="mono">.factory/backlog/*.md</span></span>}>
      <span class="backlog-src">
        <Icon name="github" size={13} />
        <Show when={issuesUrl()} fallback={<span>GitHub issues</span>}><a href={issuesUrl()!} target="_blank" rel="noreferrer">{repo()} issues</a></Show>
        <span class="mono faint">label:{label()}</span>
        <Show when={st()?.syncing || busy()} fallback={
          <Show when={st()?.last_sync_at} fallback={<span class="faint">not synced yet</span>}><span class="faint">synced <Ago t={st()!.last_sync_at} /></span></Show>
        }><span class="faint">syncing…</span></Show>
        <Show when={st()?.error}><span class="attn-text" title={st()!.error!}><Icon name="alert" size={13} />sync failed</span></Show>
        <button type="button" class="btn ghost sm backlog-sync" disabled={busy()} onClick={() => void sync()} aria-label="Sync the backlog with GitHub issues now"><Icon name="refresh" size={13} />Sync</button>
      </span>
    </Show>
  );
}

interface DragState { slug: string; from: TaskStatus; offX: number; offY: number; ghost: HTMLElement }

function BoardView(props: { project: Project }) {
  const live = useLive();
  const toasts = useToasts();
  const navigate = useNavigate();
  const p = () => props.project.slug;
  const [filter, setFilterRaw] = createSignal<BoardFilter>(readFilter());
  const setFilter = (f: BoardFilter) => { setFilterRaw(f); try { localStorage.setItem(FILTER_KEY, f); } catch { /* storage blocked */ } };
  const [dispatch, setDispatch] = createSignal<DispatchOpen | null>(null);
  const [drag, setDrag] = createSignal<DragState | null>(null);
  const [over, setOver] = createSignal<{ status: TaskStatus; before: string | null } | null>(null);
  const [dropped, setDropped] = createSignal<string | null>(null);
  const [said, setSaid] = createSignal("");

  const tasks = () => live.tasks(p());
  const steps = () => live.steps(p());
  const cols = createMemo(() => groupColumns(tasks() ?? [], filter()));
  const counts = createMemo(() => {
    const all = tasks() ?? [];
    return Object.fromEntries(BOARD_FILTERS.map((f) => [f.key, all.filter((t) => f.key === "all" || t.kind === f.key).length])) as Record<BoardFilter, number>;
  });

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
    setTimeout(() => setDropped((d) => (d === m.slug ? null : d)), 320);
    const n = res.tasks.filter((x) => x.status === m.status).length;
    setSaid(`Moved “${t.title}” to ${colLabel(m.status)}, position ${res.patch.order + 1} of ${n}.`);
    if (focusAfter) requestAnimationFrame(() => (document.querySelector(`[data-card="${CSS.escape(m.slug)}"] .card-title`) as HTMLElement | null)?.focus());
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
    if (d) d.ghost.style.transform = `translate3d(${pointer.x - d.offX}px, ${pointer.y - d.offY}px, 0) rotate(-1.2deg) scale(1.03)`;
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
    if (target.closest("button, a, input, textarea, select, [role=menu]")) return;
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

  // ---------- waiting on you ----------

  const waits = createMemo(() => {
    const out: { key: string; text: string; title?: string; to: string; action: string }[] = [];
    const list = tasks() ?? [];
    for (const r of live.requests()) {
      if (r.project !== p()) continue;
      const t = list.find((x) => x.slug === r.task);
      out.push({ key: `req-${r.id}`, text: `${harnessLabel(r.harness)} wants ${r.name}${t ? ` for “${t.title}”` : ""}`, to: "/secrets", action: "Review request" });
    }
    for (const t of list) {
      const r = t.run;
      if (!r || r.state !== "needs-you") continue;
      const a = attention(r);
      if (!a) continue;
      out.push({ key: `run-${r.id}`, title: t.title, text: a.headline, to: `/p/${encodeURIComponent(p())}/runs/${encodeURIComponent(r.id)}`, action: a.action === "approve" ? "Review" : "Open run" });
    }
    return out;
  });

  const runner = () => props.project.settings?.runner;
  const stepCount = () => steps()?.length;
  const colHint = (s: TaskStatus) => {
    const list = cols()[s];
    if (s === "doing") { const n = list.filter((t) => t.run?.state === "running").length; return n ? `${n} running` : ""; }
    if (s === "review") { const n = list.filter((t) => awaitsApproval(t.run)).length; return n ? `${n} to approve` : ""; }
    if (s === "backlog") return list.length ? "ready" : "";
    return "";
  };

  return (
    <div class="board-page">
      <header class="page-head board-head">
        <div class="page-head-row">
          <div class="page-head-text">
            <div class="title-line">
              <h1>{props.project.name}</h1>
              <span class="mono faint path">{props.project.displayPath}</span>
              <span class="pill"><span class={["dot", props.project.status === "ok" ? "ok" : "attn"]} aria-hidden="true" />{live.state()?.hosts.find((h) => h.name === props.project.host)?.label ?? props.project.host}</span>
            </div>
            <div class="page-sub">
              <Show when={runner()}><span>Default runner <strong>{shortRunner(runner()!)}</strong></span></Show>
              <BacklogSource project={props.project} />
              <span>Steps <a href={href(`/p/${encodeURIComponent(p())}/pipeline`)}>{stepCount() == null ? "markdown files" : plural(stepCount()!, "markdown file")}</a></span>
              <Show when={props.project.error}><span class="attn-text">{props.project.error}</span></Show>
            </div>
          </div>
          <div class="page-actions">
            <Segmented label="Filter cards" value={filter()} onChange={setFilter} options={BOARD_FILTERS.map((f) => ({ ...f, count: counts()[f.key] }))} />
            <button type="button" class="btn" onClick={() => setDispatch({ kind: "goal" })}><Icon name="loop" size={15} />Goal loop</button>
            <button type="button" class="btn primary" onClick={() => setDispatch({ kind: "task" })}><Icon name="plus" size={15} stroke={2.2} />New task</button>
          </div>
        </div>
      </header>

      <Show when={waits().length}>
        <div class="wait-strip" role="region" aria-label="Waiting on you">
          <Ping tone="warn" />
          <strong>{waits().length === 1 ? "1 thing waits on you" : `${waits().length} things wait on you`}</strong>
          <ul>
            <For each={waits()} keyed={(w) => w.key}>{(w) => (
              <li>
                <Show when={w().title} fallback={<span class="wait-text">{w().text}</span>}>
                  <span class="wait-title" title={w().title}>{w().title}</span>
                  <span class="wait-text">{w().text}</span>
                </Show>
                <a href={href(w().to)}>{w().action}</a>
              </li>
            )}</For>
          </ul>
        </div>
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
                    <span class="col-n">{cols()[c.key].length}</span>
                    <span class="grow" />
                    <span class="col-hint">{colHint(c.key)}</span>
                  </div>
                  <div class="col-cards">
                    <For each={cols()[c.key]} keyed={(t: Task) => t.slug}>
                      {(t) => (
                        <>
                          <Show when={over()?.status === c.key && over()?.before === t().slug && drag()?.slug !== t().slug}><div class="drop-line" aria-hidden="true" /></Show>
                          <Card task={t()} project={p()} steps={steps()} now={live.now()}
                            dragging={drag()?.slug === t().slug} dropped={dropped() === t().slug}
                            onPointerDown={(e) => onPointerDown(e, t())} onKey={(e) => onCardKey(e, t())}
                            onOpen={() => t().run ? navigate(href(`/p/${encodeURIComponent(p())}/runs/${encodeURIComponent(t().run!.id)}`)) : setDispatch({ kind: t().kind, task: t().slug })}
                            onDispatch={(kind) => setDispatch({ kind, task: t().slug })}
                            onMove={(s) => void move({ slug: t().slug, status: s, before: null }, true)}
                            onDelete={() => void remove(t())} />
                        </>
                      )}
                    </For>
                    <Show when={over()?.status === c.key && over()?.before === null}><div class="drop-line" aria-hidden="true" /></Show>
                    <Show when={!cols()[c.key].length && !(over()?.status === c.key)}>
                      <p class="col-empty">{filter() === "all" ? "Nothing here" : "No matching cards"}</p>
                    </Show>
                  </div>
                  <button type="button" class="col-add" onClick={() => setDispatch({ kind: filter() === "goal" ? "goal" : "task", status: c.key })}>
                    <Icon name="plus" size={14} />Add<span class="sr-only"> to {c.label}</span>
                  </button>
                </section>
              )}
            </For>
          </div>
        </Show>
      </div>
      <p class="board-help faint">Drag cards between columns, or focus a card and press <kbd>Alt</kbd> + arrow keys.</p>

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
  project: string;
  steps: Step[] | undefined;
  now: number;
  dragging: boolean;
  dropped: boolean;
  onPointerDown: (e: PointerEvent) => void;
  onKey: (e: KeyboardEvent) => void;
  onOpen: () => void;
  onDispatch: (kind: TaskKind) => void;
  onMove: (s: TaskStatus) => void;
  onDelete: () => void;
}

function Card(props: CardProps) {
  const tone = createMemo(() => cardTone(props.task));
  const prog = createMemo(() => cardProgress(props.task, props.steps));
  const run = () => props.task.run;
  const ref = () => props.task.source ?? `backlog/${props.task.slug}.md`;
  const runner = () => run()?.runner ?? props.task.runner;
  const meta = () => {
    const t = props.task;
    const r = run();
    if (r && (r.state === "running" || r.state === "queued")) return duration(props.now - ts(r.started_at));
    if (r?.state === "waiting-secrets" || (r?.state === "needs-you" && !awaitsApproval(r))) return "you";
    if (t.status === "done") return null;
    if (t.secrets.length && !r) return `needs ${plural(t.secrets.length, "secret")}`;
    if (t.kind === "goal" && t.doneWhen.length && !r) return plural(t.doneWhen.length, "check");
    if (t.author) return `from ${t.author}`;
    return null;
  };
  const prUrl = () => safeUrl(run()?.pr?.url);
  const doneMeta = () => (props.task.status === "done" ? props.task.updated_at : null);

  return (
    <article class={["card", tone(), { dragging: props.dragging, dropped: props.dropped, done: props.task.status === "done" }]}
      data-card={props.task.slug} onPointerDown={(e) => props.onPointerDown(e)} onKeyDown={(e) => props.onKey(e)}
      aria-label={`${props.task.title}${run() ? `, ${run()!.note}` : ""}`}>
      <div class="card-top">
        <KindTag kind={props.task.kind} />
        <span class="card-ref mono">{ref()}</span>
        <span class="grow" />
        <Show when={tone() === "running"}><Ping label="Running" /></Show>
        <CardMenu task={props.task} onDispatch={props.onDispatch} onMove={props.onMove} onDelete={props.onDelete} onOpen={props.onOpen} />
      </div>
      <h3><button type="button" class="card-title" onClick={() => props.onOpen()}>{props.task.title}</button></h3>
      <Show when={run() && isActiveRun(run()) ? run()!.note : run()?.state === "failed" ? run()!.note : null}>
        <Clamp lines={2} class={["card-status", tone()].join(" ")} title={run()!.note}>{run()!.note}</Clamp>
      </Show>
      <Show when={prog()}>
        <div class="card-prog">
          <div class="pips" role="img" aria-label={`${prog()!.label}: ${prog()!.count}`}>
            <For each={prog()!.segs} keyed={false}>{(s) => <span class={["pip", s()]} />}</For>
          </div>
          <div class="card-prog-label"><span class="grow ellipsis">{prog()!.label}</span><span class="num">{prog()!.count}</span></div>
        </div>
      </Show>
      <div class="card-foot">
        <Show when={runner()}><RunnerChip runner={runner()!} /></Show>
        <span class="grow" />
        <Show when={prUrl()}>
          <a class="pr-link" href={prUrl()!} target="_blank" rel="noreferrer" title={`Open pull request #${run()!.pr!.number} on GitHub`} onClick={(e) => e.stopPropagation()}>
            <Icon name="github" size={13} />PR #{run()!.pr!.number}
          </a>
        </Show>
        <Show when={meta()}><span class="card-meta">{meta()}</span></Show>
        <Show when={doneMeta()}><span class="card-meta">done <Ago t={doneMeta()} suffix=" ago" /></span></Show>
      </div>
    </article>
  );
}

function CardMenu(props: { task: Task; onDispatch: (k: TaskKind) => void; onMove: (s: TaskStatus) => void; onDelete: () => void; onOpen: () => void }) {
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
    <div class="menu-wrap">
      <button type="button" ref={btn} class="icon-btn sm card-menu-btn" aria-haspopup="menu" aria-expanded={open() ? "true" : "false"}
        aria-label={`Actions for ${props.task.title}`} onClick={() => setOpen(!open())}>
        <Icon name="dots" size={16} stroke={3} />
      </button>
      <Show when={open()}>
        <div class="menu" role="menu" ref={(el) => { menu = el; }} onKeyDown={onKey} aria-label={`Actions for ${props.task.title}`}>
          <Show when={props.task.run}>
            <button type="button" role="menuitem" onClick={pick(props.onOpen)}><Icon name="runs" size={14} />Open run</button>
          </Show>
          <Show when={!active()}>
            <button type="button" role="menuitem" onClick={pick(() => props.onDispatch("task"))}><Icon name="play" size={14} />Dispatch as task…</button>
            <button type="button" role="menuitem" onClick={pick(() => props.onDispatch("goal"))}><Icon name="loop" size={14} />Run as goal loop…</button>
          </Show>
          <div class="menu-sep" role="separator" />
          <span class="menu-label">Move to</span>
          <For each={COLUMNS.filter((c) => c.key !== props.task.status)}>
            {(c) => <button type="button" role="menuitem" onClick={pick(() => props.onMove(c.key))}><span class={["col-dot", c.key]} aria-hidden="true" />{c.label}</button>}
          </For>
          <div class="menu-sep" role="separator" />
          <button type="button" role="menuitem" class="danger" disabled={active()} onClick={pick(props.onDelete)}><Icon name="trash" size={14} />Delete card</button>
        </div>
      </Show>
    </div>
  );
}

