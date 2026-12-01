// Every active run across projects, plus the most recent finished ones.
import { For, Show, createMemo, createSignal } from "solid-js";
import type { RunSummary } from "../shared/model.ts";
import { ACTIVE_RUN_STATES } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { href } from "../data/mode.ts";
import { duration, nameColor, ts } from "../data/format.ts";
import { Ago, Empty, KindTag, PageHeader, RunnerChip, Segmented, Skeleton, StateBadge } from "../components/ui.tsx";

type View = "active" | "you" | "recent";

export default function Runs() {
  const live = useLive();
  const [view, setView] = createSignal<View>("active");
  const all = () => live.runs() ?? [];
  const active = createMemo(() => all().filter((r) => ACTIVE_RUN_STATES.includes(r.state)));
  const you = createMemo(() => active().filter((r) => r.state === "needs-you" || r.state === "waiting-secrets"));
  const recent = createMemo(() => all().filter((r) => !ACTIVE_RUN_STATES.includes(r.state)).sort((a, b) => (b.finished_at ?? b.updated_at).localeCompare(a.finished_at ?? a.updated_at)).slice(0, 30));
  const list = () => (view() === "active" ? active() : view() === "you" ? you() : recent());
  const projectName = (slug: string) => live.project(slug)?.name ?? slug;

  return (
    <div class="page">
      <PageHeader title="Runs" sub={<span>{active().length} active across {new Set(active().map((r) => r.project)).size} projects</span>}>
        <Segmented label="Show" value={view()} onChange={setView} options={[
          { key: "active", label: "Active", count: active().length },
          { key: "you", label: "Need you", count: you().length },
          { key: "recent", label: "Finished" },
        ]} />
      </PageHeader>
      <Show when={live.runs()} fallback={<Skeleton lines={5} label="Loading runs" />}>
        <ul class="run-list">
          <For each={list()} fallback={<li><Empty icon="runs" title={view() === "recent" ? "No finished runs yet" : "Nothing running"}>Dispatch a task or a goal loop from a project's board.</Empty></li>} keyed={(r) => r.id}>
            {(r) => <RunRow run={r()} project={projectName(r().project)} now={live.now()} />}
          </For>
        </ul>
      </Show>
    </div>
  );
}

function RunRow(props: { run: RunSummary; project: string; now: number }) {
  const r = () => props.run;
  const to = () => href(`/p/${encodeURIComponent(r().project)}/runs/${encodeURIComponent(r().id)}`);
  return (
    <li class={["run-row", r().state]}>
      <a href={to()} class="run-row-link">
        <span class="run-row-main">
          <span class="row wrap">
            <StateBadge state={r().state} />
            <KindTag kind={r().kind} />
            <span class="proj-tag"><span class="proj-dot" style={{ background: nameColor(r().project) }} aria-hidden="true" />{props.project}</span>
          </span>
          <span class="run-row-title">{r().title}</span>
          <span class="muted small">{r().note}</span>
        </span>
        <span class="run-row-side">
          <RunnerChip runner={r().runner} />
          <span class="muted small">
            <Show when={r().step}>{r().step} · </Show>iteration {r().iteration}/{r().max_iterations}
            <Show when={r().checks}> · {r().checks!.passed}/{r().checks!.total} checks</Show>
          </span>
          <span class="faint small">
            <Show when={r().finished_at} fallback={<>running {duration(props.now - ts(r().started_at))}</>}>finished <Ago t={r().finished_at} suffix=" ago" /></Show>
          </span>
        </span>
      </a>
    </li>
  );
}
