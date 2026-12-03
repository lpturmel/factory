// Scheduled: every card with a schedule, across projects. A Today panel draws the day on a 24-hour line
// (what ran, what needed you, what's coming up), then one Schedules table: an On/Off switch, the card's
// harness, title and cadence, its last 7 runs and when it fires next. Clicking a row opens the card's file in
// the inspector sheet with Run now and Edit (the schedule editor). "Schedule" opens the New work dialog in
// Recurring mode for the picked project.
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigate } from "@solidjs/router";
import type { Project, Task } from "../shared/model.ts";
import { describeCron } from "../shared/cron.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { cardHarness, isActiveRun } from "../data/board.ts";
import { compareScheduled, historyLabel, nextShort, nextUp, runHistory, todayMarks } from "../data/schedule.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { lastProject } from "../components/Shell.tsx";
import { DispatchDialog, type DispatchOpen } from "../components/Dispatch.tsx";
import { ScheduleSection } from "../components/ScheduleSection.tsx";
import { Empty, Front, HarnessTile, Markdown, PageHead, RunnerMeta, Sheet, Skeleton } from "../components/ui.tsx";
import "../styles/scheduled.css";

interface Entry { task: Task; project: Project }

export default function Scheduled() {
  const live = useLive();
  const navigate = useNavigate();
  const projects = () => live.state()?.projects ?? [];
  const [pick, setPick] = createSignal<string | null>(null);
  const [dispatch, setDispatch] = createSignal<{ project: Project; open: DispatchOpen } | null>(null);
  const [inspect, setInspect] = createSignal<{ project: string; slug: string } | null>(null);

  // Load each project's cards (again when the project list changes, e.g. state arrives after mount).
  createEffect(() => projects().map((p) => p.slug).join("\n"), (slugs) => {
    for (const slug of slugs ? slugs.split("\n") : []) void live.loadTasks(slug);
  });

  // Projects whose task list has arrived; the page waits for all of them before saying "none".
  const loaded = () => projects().every((p) => live.tasks(p.slug));
  const entries = createMemo((): Entry[] => projects()
    .flatMap((p) => (live.tasks(p.slug) ?? []).filter((t) => t.schedule).map((task) => ({ task, project: p })))
    .sort((a, b) => compareScheduled(a.task, b.task)));
  const target = createMemo((): Project | undefined => {
    const list = projects();
    const want = pick() ?? lastProject();
    return list.find((p) => p.slug === want) ?? list[0];
  });
  // The open card, looked up live so the sheet follows edits (and stays open if its schedule is removed).
  const inspected = createMemo((): Entry | null => {
    const i = inspect();
    const project = i ? projects().find((p) => p.slug === i.project) : undefined;
    const task = project ? live.tasks(project.slug)?.find((t) => t.slug === i!.slug) : undefined;
    return project && task ? { task, project } : null;
  });

  const newSchedule = () => { const p = target(); if (p) setDispatch({ project: p, open: { kind: "task", recurring: true } }); };
  const newButton = () => (
    <button type="button" class="btn primary lg" disabled={!target()} onClick={newSchedule}>
      <Icon name="plus" size={13} stroke={1.8} />Schedule
    </button>
  );

  return (
    <div class="page sched-page">
      <PageHead title="Scheduled">
        <Show when={projects().length}>
          <div class="sched-head">
            <Show when={projects().length > 1}>
              <label>
                <span class="sr-only">Project for the new scheduled task</span>
                <select class="input" value={target()?.slug ?? ""} onChange={(e) => setPick(e.currentTarget.value)}>
                  <For each={projects()}>{(p) => <option value={p.slug} selected={target()?.slug === p.slug}>{p.name}</option>}</For>
                </select>
              </label>
            </Show>
            {newButton()}
          </div>
        </Show>
      </PageHead>
      <Show when={live.state()} fallback={<Skeleton lines={4} label="Loading scheduled cards" />}>
        <Show when={projects().length} fallback={
          <Empty icon="clock" title="No projects yet"><a href={href("/projects/new")}>Add a project</a> to schedule work in it.</Empty>
        }>
          <Show when={entries().length || !loaded()} fallback={<>
            <Today cards={[]} />
            <Empty icon="clock" title="Nothing scheduled">
              <p>A scheduled card dispatches itself every few minutes, hours, or on set days.</p>
              <p class="empty-cta">{newButton()}</p>
            </Empty>
          </>}>
            <Show when={entries().length} fallback={<Skeleton lines={4} label="Loading scheduled cards" />}>
              <Today cards={entries().map((e) => e.task)} />
              <section class="sched-table" aria-label="Schedules">
                <div class="sched-row sched-row-head" aria-hidden="true">
                  <span>On</span><span>Schedule</span><span class="sched-hist-col">Last 7</span><span class="sched-next">Next</span>
                </div>
                <For each={entries()} keyed={(e) => `${e.project.slug}\n${e.task.slug}`}>
                  {(e) => (
                    <Row task={e().task} project={e().project}
                      selected={inspect()?.project === e().project.slug && inspect()?.slug === e().task.slug}
                      onOpen={() => setInspect({ project: e().project.slug, slug: e().task.slug })} />
                  )}
                </For>
              </section>
            </Show>
          </Show>
        </Show>
      </Show>
      <Show when={inspected()}>
        <ScheduleSheet entry={inspected()!} onClose={() => setInspect(null)}
          onRun={() => { const e = inspected()!; setInspect(null); setDispatch({ project: e.project, open: { kind: e.task.kind, task: e.task.slug } }); }} />
      </Show>
      <Show when={dispatch()}>
        <DispatchDialog project={dispatch()!.project} open={dispatch()!.open} onClose={() => setDispatch(null)}
          onDispatched={(run) => {
            if (dispatch()?.open.task) navigate(href(`/p/${encodeURIComponent(run.project)}/runs/${encodeURIComponent(run.id)}`));
          }} />
      </Show>
    </div>
  );
}

// ---------- Today ----------

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const pct = (f: number) => `${(f * 100).toFixed(2)}%`;

function Today(props: { cards: Task[] }) {
  const live = useLive();
  const now = () => live.now();
  // The marks only move by the minute; recompute on the minute, not every tick of the clock.
  const minute = createMemo(() => Math.floor(now() / 60_000) * 60_000);
  const today = createMemo(() => todayMarks(props.cards, live.runs() ?? [], minute()));
  const frac = () => {
    const d = new Date(now());
    return (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
  };
  const failed = () => today().marks.some((m) => m.tone === "failed");
  const hourly = () => {
    const h = today().hourly;
    return h.length === 1 ? `Hourly: ${h[0]}` : `Hourly: ${h.length} schedules`;
  };
  return (
    <section class="sched-today" aria-label="Today">
      <div class="sched-today-head">
        <h2>Today</h2>
        <span class="sched-today-next">{nextUp(props.cards, now())}</span>
      </div>
      <div class="sched-track">
        <span class="sched-bar" aria-hidden="true" />
        <span class="sched-bar elapsed" aria-hidden="true" style={{ width: pct(frac()) }} />
        <For each={HOURS}>{(i) => <span class={["sched-tick", { past: i / 24 <= frac() }]} aria-hidden="true" style={{ left: pct(i / 24) }} />}</For>
        <span class="sched-now-line" aria-hidden="true" style={{ left: pct(frac()) }} />
        <span class="sched-now" aria-hidden="true" style={{ left: pct(frac()) }}>now</span>
        <For each={today().marks}>
          {(m) => <span class={["sched-mark", m.tone]} aria-hidden="true" title={m.title} style={{ left: pct(m.at) }} />}
        </For>
      </div>
      <div class="sched-axis" aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
      <div class="sched-legend">
        <span><span class="sched-key ran" aria-hidden="true" />Ran</span>
        <span><span class="sched-key needs" aria-hidden="true" />Needs you</span>
        <Show when={failed()}><span><span class="sched-key failed" aria-hidden="true" />Failed</span></Show>
        <span><span class="sched-key next" aria-hidden="true" />Coming up</span>
        <Show when={today().hourly.length}><span><span class="sched-key tick" aria-hidden="true" />{hourly()}</span></Show>
      </div>
    </section>
  );
}

// ---------- rows ----------

function Row(props: { task: Task; project: Project; selected: boolean; onOpen: () => void }) {
  const live = useLive();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const s = () => props.task.schedule!;
  const on = () => s().enabled && !s().error;
  const next = () => nextShort(s(), live.now());
  const hist = createMemo(() => runHistory(live.runs() ?? [], props.project.slug, props.task.slug));
  const harness = () => cardHarness(props.task, props.project.settings?.runner);

  async function toggle() {
    if (busy() || s().error) return;
    const want = !s().enabled;
    const p = props.project.slug;
    setBusy(true);
    const end = live.beginWrite(p);
    try {
      const t = await api.patchTask(p, props.task.slug, { schedule: { cron: s().cron, enabled: want } });
      live.setTasks(p, (live.tasks(p) ?? []).map((x) => (x.slug === t.slug ? t : x)));
    } catch (e) {
      toasts.error(`Couldn't switch "${props.task.title}" ${want ? "on" : "off"}: ${errorText(e)}`);
    } finally {
      end();
      setBusy(false);
    }
  }

  return (
    <div class={["sched-row", { off: !on(), selected: props.selected }]}>
      <button type="button" role="switch" class={["sched-switch", { on: s().enabled && !s().error, busy: busy() }]}
        aria-checked={s().enabled && !s().error ? "true" : "false"} aria-label={`Turn ${props.task.title} on or off`}
        disabled={!!s().error} aria-busy={busy() ? "true" : undefined} onClick={() => void toggle()}>
        <span class="sched-knob" aria-hidden="true" />
      </button>
      <button type="button" class="sched-open" onClick={() => props.onOpen()}>
        <Show when={harness()}><HarnessTile harness={harness()!} class="sched-tile" /></Show>
        <span class="sched-what">
          <span class="sched-title ellipsis">{props.task.title}</span>
          <span class="sched-when">
            <Show when={s().error} fallback={`${describeCron(s().cron)} · ${props.project.name}`}>
              <span class="mono">{s().cron}</span> · <span class="t-rose">{s().error}</span>
            </Show>
          </span>
        </span>
      </button>
      <span class="sched-hist sched-hist-col" role="img" aria-label={historyLabel(hist())}>
        <For each={hist()}>{(d) => <span class={["sched-sq", d.tone === "empty" ? "none" : d.tone]} />}</For>
      </span>
      <span class={["sched-next", next().tone]}>{next().text}</span>
    </div>
  );
}

// ---------- sheet ----------

function ScheduleSheet(props: { entry: Entry; onClose: () => void; onRun: () => void }) {
  const [editing, setEditing] = createSignal(false);
  const t = () => props.entry.task;
  // Another card opened in the same sheet: back to reading.
  createEffect(() => `${props.entry.project.slug}\n${t().slug}`, () => { setEditing(false); });
  const rows = createMemo(() => {
    const out: { k: string; v: JSX.Element; tone?: "lime" | "rose" | "iris" | "ember" }[] = [];
    if (t().schedule) out.push({ k: "schedule", v: t().schedule!.cron });
    out.push({ k: "project", v: props.entry.project.name });
    out.push({ k: "kind", v: t().kind, tone: t().kind === "goal" ? "iris" : undefined });
    const runner = t().runner ?? props.entry.project.settings?.runner;
    if (runner) out.push({ k: "runner", v: <><RunnerMeta runner={runner} size={12} />{t().runner ? "" : " (default)"}</> });
    if (t().schedule?.error) out.push({ k: "error", v: t().schedule!.error!, tone: "rose" });
    return out;
  });
  return (
    <Sheet label={`Card file: ${t().title}`} path={t().file} onClose={() => props.onClose()}>
      <h2 class="sched-sheet-title">{t().title}</h2>
      <Front rows={rows()} />
      <Show when={t().body.trim()} fallback={<p class="md">No body yet.</p>}>
        <Markdown text={t().body} />
      </Show>
      <div class="row wrap">
        <button type="button" class="btn primary" disabled={isActiveRun(t().run) || !!t().error} onClick={() => props.onRun()}>Run now</button>
        <button type="button" class="btn" aria-pressed={editing() ? "true" : "false"} disabled={!!t().error} onClick={() => setEditing((x) => !x)}>Edit</button>
      </div>
      <Show when={editing() && !t().error}><ScheduleSection task={t()} project={props.entry.project.slug} /></Show>
    </Sheet>
  );
}
