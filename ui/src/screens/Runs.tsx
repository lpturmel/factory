// Every live run, grouped by what it needs: you (cards with the one action), nothing (a running table),
// or a slot (the queue). Finished runs follow in a quiet Recent table.
import { For, Show, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { RunSummary } from "../shared/model.ts";
import { ACTIVE_RUN_STATES } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { attention } from "../data/board.ts";
import { ago, duration, runCost, ts } from "../data/format.ts";
import { doingVerb, queuePositions, trackLabels, waitingFor } from "../data/runs.ts";
import { runTrack, trackWord } from "../data/track.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Empty, PageHead, Pill, Skeleton, Track } from "../components/ui.tsx";
import "../styles/runs.css";

const needsYou = (r: RunSummary) => r.state === "needs-you" || r.state === "waiting-secrets";
const runHref = (r: RunSummary) => href(`/p/${encodeURIComponent(r.project)}/runs/${encodeURIComponent(r.id)}`);

export default function Runs() {
  const live = useLive();
  const all = () => live.runs() ?? [];
  const active = createMemo(() => all().filter((r) => ACTIVE_RUN_STATES.includes(r.state)).sort((a, b) => a.started_at.localeCompare(b.started_at)));
  const you = createMemo(() => active().filter(needsYou));
  const running = createMemo(() => active().filter((r) => r.state === "running" || r.state === "paused"));
  const queued = createMemo(() => active().filter((r) => r.state === "queued"));
  const positions = createMemo(() => queuePositions(queued()));
  const recent = createMemo(() => all().filter((r) => !ACTIVE_RUN_STATES.includes(r.state))
    .sort((a, b) => (b.finished_at ?? b.updated_at).localeCompare(a.finished_at ?? a.updated_at)).slice(0, 30));
  const projectName = (slug: string) => live.project(slug)?.name ?? slug;
  const nRunning = () => running().filter((r) => r.state === "running").length;
  const any = () => you().length + running().length + queued().length + recent().length > 0;

  return (
    <div class="page runs-page">
      <PageHead title="Runs">
        <div class="runs-counters" aria-label="Run counts">
          <Pill tone="ember" mark="dot">{you().length} need you</Pill>
          <Pill tone="lime" mark="dot">{nRunning()} running</Pill>
          <Pill tone="outline" mark="ring">{queued().length} queued</Pill>
        </div>
      </PageHead>
      <Show when={live.runs()} fallback={<Skeleton lines={5} label="Loading runs" />}>
        <Show when={any()} fallback={<Empty icon="runs" title="Nothing running">Dispatch a task or a goal loop from a project's board.</Empty>}>
          <div class="runs-sections">
            <Show when={you().length}>
              <Section id="you" mark="ping" title="Needs you" sub="Nothing moves until you act">
                <div class="runs-needs">
                  <For each={you()} keyed={(r) => r.id}>{(r) => <NeedsCard run={r()} project={projectName(r().project)} />}</For>
                </div>
              </Section>
            </Show>
            <Show when={running().length}>
              <Section id="running" mark="breathe" title="Running" sub="Agents are working">
                <RunTable label="Running runs" rows={running()} projectName={projectName} />
              </Section>
            </Show>
            <Show when={queued().length}>
              <Section id="queued" mark="ring" title="Queued" sub="Starts when a runner is free" quiet>
                <ul class="runs-queue">
                  <For each={queued()} keyed={(r) => r.id}>
                    {(r) => (
                      <li>
                        <a class="runs-queued" href={runHref(r())}>
                          <span class="runs-pos">#{positions().get(r().id)}</span>
                          <span class="runs-task">
                            <span class="runs-title ellipsis">{r().title}</span>
                            <span class="runs-proj ellipsis">{projectName(r().project)}</span>
                          </span>
                          <span class="runs-wait">{waitingFor(r(), live.now())}</span>
                        </a>
                      </li>
                    )}
                  </For>
                </ul>
              </Section>
            </Show>
            <Show when={recent().length}>
              <Section id="recent" mark="none" title="Recent" sub="Finished, failed or cancelled" quiet>
                <RunTable label="Recent runs" rows={recent()} projectName={projectName} recent />
              </Section>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}

function Section(props: { id: string; mark: "ping" | "breathe" | "ring" | "none"; title: string; sub: string; quiet?: boolean; children: JSX.Element }) {
  return (
    <section class="runs-group" aria-labelledby={`runs-${props.id}`}>
      <h2 id={`runs-${props.id}`} class={["runs-h", { quiet: props.quiet }]}>
        <Show when={props.mark !== "none"}><span class={["runs-mark", props.mark]} aria-hidden="true" /></Show>
        {props.title}
        <span class="runs-sub">{props.sub}</span>
      </h2>
      {props.children}
    </section>
  );
}

/** One run that waits on you: what it waits for, and the one action that unblocks it. */
function NeedsCard(props: { run: RunSummary; project: string }) {
  const live = useLive();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const r = () => props.run;
  const att = () => attention(r());
  async function act(a: "approve" | "resume") {
    setBusy(true);
    try { await api.runAction(r().id, a, {}); toasts.show(a === "approve" ? "Approved" : "Resumed"); }
    catch (e) { toasts.error(`Couldn't ${a}: ${errorText(e)}`); }
    finally { setBusy(false); }
  }
  return (
    <article class="runs-card">
      <div class="runs-card-top"><span class="grow ellipsis">{props.project}</span><span>{waitingFor(r(), live.now())}</span></div>
      <a class="runs-card-title" href={runHref(r())}>{r().title}</a>
      <p class="runs-card-state"><Icon name="alert" size={16} stroke={1.6} /><span>{att()?.headline ?? "Needs you"}{r().pr ? ` · PR ${r().pr!.number}` : ""}</span></p>
      <div class="runs-card-track">
        <Track segs={runTrack(r(), live.steps(r().project))} thick />
        <div class="runs-card-steps" aria-hidden="true">
          <For each={trackLabels(r(), live.steps(r().project))}>{(l) => <span class={l.at}>{l.name}</span>}</For>
        </div>
      </div>
      <div class="runs-card-actions">
        <Show when={att()?.action === "approve"}>
          <button type="button" class="btn approve" disabled={busy()} onClick={() => void act("approve")}>{busy() ? "Approving…" : "Approve"}</button>
        </Show>
        <Show when={att()?.action === "secrets"}>
          <a class="btn approve" href={href("/secrets")}>Grant key</a>
        </Show>
        <Show when={att()?.action === "resume"}>
          <button type="button" class="btn approve" disabled={busy()} onClick={() => void act("resume")}>{busy() ? "Resuming…" : "Resume"}</button>
        </Show>
        <a class="btn text" href={runHref(r())}>Open run</a>
      </div>
    </article>
  );
}

/** Running (and Recent) runs as a table: task, 4-step track, what it is doing, goal loop, est. cost, time. */
function RunTable(props: { label: string; rows: RunSummary[]; projectName: (slug: string) => string; recent?: boolean }) {
  const live = useLive();
  return (
    <div class="runs-table scroll-x" role="table" aria-label={props.label}>
      <div class="runs-tr runs-thead" role="row">
        <span role="columnheader">Task</span>
        <span role="columnheader" class="runs-steps"><span>spec</span><span>build</span><span>review</span><span>approve</span></span>
        <span role="columnheader">{props.recent ? "State" : "Doing now"}</span>
        <span role="columnheader">Loop</span>
        <span role="columnheader" class="runs-th-cost" title="The harness's own estimate, not your subscription bill">Cost</span>
        <span role="columnheader" class="runs-th-time">Time</span>
      </div>
      <For each={props.rows} keyed={(r) => r.id}>
        {(r) => {
          const word = () => trackWord(r());
          const cost = () => runCost(r().cost);
          const time = () => (r().finished_at ? ago(r().finished_at, live.now()) : duration(live.now() - ts(r().started_at)));
          return (
            <a class={["runs-tr", "runs-row", { quiet: props.recent }]} role="row" href={runHref(r())}>
              <span class="runs-task" role="cell">
                <span class="runs-title ellipsis">{r().title}</span>
                <span class="runs-proj ellipsis">{props.projectName(r().project)}</span>
              </span>
              <span role="cell"><Track segs={runTrack(r(), live.steps(r().project))} thick /></span>
              <span role="cell">
                <Show when={!props.recent} fallback={<span class={["runs-word", word().tone === "ash" ? "ash" : `t-${word().tone}`]}>{word().text}</span>}>
                  <Show when={r().state === "running"} fallback={<span class="chip runs-doing">Paused</span>}>
                    <span class="chip lime runs-doing"><span class="dot lime" aria-hidden="true" />{doingVerb(r().step)}</span>
                  </Show>
                </Show>
              </span>
              <span role="cell" class={["runs-loop", r().kind === "goal" ? "t-iris" : "dim"]}>{r().kind === "goal" ? `↻ ${r().iteration}/${r().max_iterations}` : "—"}</span>
              <span role="cell" class={["runs-cost", { dim: !cost().priced }]} title={cost().priced ? "Estimated cost" : cost().text ? "Tokens only: no price for this harness" : undefined}>{cost().text || "—"}</span>
              <span role="cell" class="runs-time">{time()}</span>
            </a>
          );
        }}
      </For>
    </div>
  );
}
