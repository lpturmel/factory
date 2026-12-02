// Scheduled: every card with a schedule, across projects, grouped by project. Each row shows what it
// runs, when it fires next and how its last firing went, with an On/Off switch. "New scheduled task"
// opens the New work dialog in Recurring mode for the picked project.
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { Project, Task } from "../shared/model.ts";
import { describeCron } from "../shared/cron.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { lastTone, nextRunText, scheduledCards, whenText } from "../data/schedule.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { lastProject } from "../components/Shell.tsx";
import { DispatchDialog } from "../components/Dispatch.tsx";
import { Empty, PageHead, Segmented, Skeleton } from "../components/ui.tsx";
import "../styles/scheduled.css";

export default function Scheduled() {
  const live = useLive();
  const projects = () => live.state()?.projects ?? [];
  const [pick, setPick] = createSignal<string | null>(null);
  const [dialog, setDialog] = createSignal(false);

  // Load each project's cards (again when the project list changes, e.g. state arrives after mount).
  createEffect(() => projects().map((p) => p.slug).join("\n"), (slugs) => {
    for (const slug of slugs ? slugs.split("\n") : []) void live.loadTasks(slug);
  });

  // Projects whose task list has arrived; the page waits for all of them before saying "none".
  const loaded = () => projects().every((p) => live.tasks(p.slug));
  const groups = createMemo(() => projects()
    .map((p) => ({ project: p, cards: scheduledCards(live.tasks(p.slug) ?? []) }))
    .filter((g) => g.cards.length));
  const target = createMemo((): Project | undefined => {
    const list = projects();
    const want = pick() ?? lastProject();
    return list.find((p) => p.slug === want) ?? list[0];
  });

  const newButton = () => (
    <button type="button" class="btn primary" disabled={!target()} onClick={() => setDialog(true)}>
      <Icon name="clock" size={14} />New scheduled task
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
          <Show when={groups().length || !loaded()} fallback={
            <Empty icon="clock" title="Nothing scheduled">
              A scheduled card dispatches itself every few minutes, hours, or on set days. {newButton()}
            </Empty>
          }>
            <Show when={groups().length} fallback={<Skeleton lines={4} label="Loading scheduled cards" />}>
              <div class="sched-groups">
                <For each={groups()} keyed={(g) => g.project.slug}>
                  {(g) => (
                    <section class="sched-group" aria-label={g().project.name}>
                      <h2 class="sched-group-h">{g().project.name}<span class="sched-n">{g().cards.length}</span></h2>
                      <ul class="sched-list">
                        <For each={g().cards} keyed={(t) => t.slug}>{(t) => <Row task={t()} project={g().project.slug} />}</For>
                      </ul>
                    </section>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </Show>
      </Show>
      <Show when={dialog() && target()}>
        <DispatchDialog project={target()!} open={{ kind: "task", recurring: true }} onClose={() => setDialog(false)} onDispatched={() => {}} />
      </Show>
    </div>
  );
}

function Row(props: { task: Task; project: string }) {
  const live = useLive();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const s = () => props.task.schedule!;
  const next = () => nextRunText(s(), live.now());

  async function toggle(on: boolean) {
    if (on === s().enabled) return;
    setBusy(true);
    const end = live.beginWrite(props.project);
    try {
      const t = await api.patchTask(props.project, props.task.slug, { schedule: { cron: s().cron, enabled: on } });
      live.setTasks(props.project, (live.tasks(props.project) ?? []).map((x) => (x.slug === t.slug ? t : x)));
    } catch (e) {
      toasts.error(`Couldn't switch "${props.task.title}" ${on ? "on" : "off"}: ${errorText(e)}`);
    } finally {
      end();
      setBusy(false);
    }
  }

  return (
    <li class={["sched-row", { off: !s().enabled || !!s().error }]}>
      <div class="sched-main">
        <a class="sched-title ellipsis" href={href(`/p/${encodeURIComponent(props.project)}`)}>{props.task.title}</a>
        <span class="sched-when">
          <Show when={s().error} fallback={describeCron(s().cron)}>
            <span class="mono">{s().cron}</span> · <span class="t-rose">{s().error}</span>
          </Show>
        </span>
      </div>
      <dl class="sched-meta">
        <Show when={next()}><div><dt>next</dt><dd>{next()}</dd></div></Show>
        <Show when={s().last_at}>
          <div><dt>last</dt><dd class={lastTone(s())}>{whenText(s().last_at!)}{s().last ? ` · ${s().last}` : ""}</dd></div>
        </Show>
      </dl>
      <div class={["sched-switch", { busy: busy() }]}>
        <Show when={!s().error} fallback={<span class="chip sm outline">invalid</span>}>
          <Segmented label={`Schedule for ${props.task.title}`} value={s().enabled ? "on" : "off"}
            options={[{ key: "on", label: "On" }, { key: "off", label: "Off" }]}
            onChange={(k) => { if (!busy()) void toggle(k === "on"); }} />
        </Show>
      </div>
    </li>
  );
}
