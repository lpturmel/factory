// Every live run as a track, grouped by what it needs: you, nothing (running), or a slot (queued).
// Finished runs follow in a quiet RECENT group.
import { For, Show, createMemo } from "solid-js";
import type { RunSummary } from "../shared/model.ts";
import { ACTIVE_RUN_STATES } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { href } from "../data/mode.ts";
import { ago, duration, nameColor, ts } from "../data/format.ts";
import { runTrack, trackWord } from "../data/track.ts";
import { Icon } from "../components/icons.tsx";
import { Empty, PageHead, Ping, Skeleton, Track } from "../components/ui.tsx";
import "../styles/runs.css";

const needsYou = (r: RunSummary) => r.state === "needs-you" || r.state === "waiting-secrets";

export default function Runs() {
  const live = useLive();
  const all = () => live.runs() ?? [];
  const active = createMemo(() => all().filter((r) => ACTIVE_RUN_STATES.includes(r.state)).sort((a, b) => a.started_at.localeCompare(b.started_at)));
  const you = createMemo(() => active().filter(needsYou));
  const running = createMemo(() => active().filter((r) => r.state === "running" || r.state === "paused"));
  const queued = createMemo(() => active().filter((r) => r.state === "queued"));
  const recent = createMemo(() => all().filter((r) => !ACTIVE_RUN_STATES.includes(r.state))
    .sort((a, b) => (b.finished_at ?? b.updated_at).localeCompare(a.finished_at ?? a.updated_at)).slice(0, 30));
  const groups = createMemo(() => [
    { key: "you", label: "Needs you", rows: you() },
    { key: "running", label: "Running", rows: running() },
    { key: "queued", label: "Queued", rows: queued() },
    { key: "recent", label: "Recent", rows: recent() },
  ].filter((g) => g.rows.length));
  const projectName = (slug: string) => live.project(slug)?.name ?? slug;

  return (
    <div class="page runs-page">
      <PageHead title="Runs">
        <div class="runs-counters" aria-label="Run counts">
          <span class="runs-counter"><span class="runs-big t-ember">{you().length}</span><span class="label">Need you</span></span>
          <span class="runs-counter"><span class="runs-big t-lime">{running().filter((r) => r.state === "running").length}</span><span class="label">Running</span></span>
          <span class="runs-counter"><span class="runs-big quiet">{queued().length}</span><span class="label">Queued</span></span>
        </div>
      </PageHead>
      <Show when={live.runs()} fallback={<Skeleton lines={5} label="Loading runs" />}>
        <For each={groups()} fallback={<Empty icon="runs" title="Nothing running">Dispatch a task or a goal loop from a project's board.</Empty>} keyed={(g) => g.key}>
          {(g) => (
            <section class="runs-group" aria-labelledby={`runs-${g().key}`}>
              <h2 id={`runs-${g().key}`} class="label runs-group-label">{g().label}</h2>
              <div class="scroll-x">
                <ul class="runs-list">
                  <For each={g().rows} keyed={(r) => r.id}>
                    {(r) => <RunRow run={r()} project={projectName(r().project)} now={live.now()} quiet={g().key === "recent"} />}
                  </For>
                </ul>
              </div>
            </section>
          )}
        </For>
      </Show>
    </div>
  );
}

function RunRow(props: { run: RunSummary; project: string; now: number; quiet: boolean }) {
  const live = useLive();
  const r = () => props.run;
  const to = () => href(`/p/${encodeURIComponent(r().project)}/runs/${encodeURIComponent(r().id)}`);
  const word = () => trackWord(r());
  const time = () => (r().finished_at ? ago(r().finished_at, props.now) : r().state === "queued" ? "—" : duration(props.now - ts(r().started_at)));
  return (
    <li>
      <a href={to()} class={["runs-row", { quiet: props.quiet }]}>
        <span class="runs-proj"><span class="runs-swatch" style={{ background: nameColor(r().project) }} aria-hidden="true" /><span class="ellipsis">{props.project}</span></span>
        <span class="runs-title">
          <span class="ellipsis">{r().title}</span>
          <Show when={needsYou(r())}><Ping label="needs you" /></Show>
          <Show when={r().kind === "goal"}><span class="t-iris runs-loop" title={`goal loop · iteration ${r().iteration} of ${r().max_iterations}`}>↻ {r().iteration}/{r().max_iterations}</span></Show>
        </span>
        <Track segs={runTrack(r(), live.steps(r().project))} />
        <span class={["runs-step", word().tone === "ash" ? "ash" : `t-${word().tone}`]}>{word().text}</span>
        <span class="runs-time">{time()}</span>
        <Icon name="chevron" size={14} class="runs-chev" />
      </a>
    </li>
  );
}
