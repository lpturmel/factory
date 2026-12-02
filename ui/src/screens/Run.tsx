// One run: back link, title, state and goal-loop pills and controls; then two columns: the Steps panel
// (a vertical rail with the dashed fail → build bracket and the current step's review lanes nested
// under it) and a side column with "Done when", the activity line over the live event stream
// (GET events?after, then SSE run-event), file chips and the meta row. Steps, lanes and files open
// their output in the inspector sheet.
import "../styles/run.css";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useParams } from "@solidjs/router";
import type { CheckItem, LaneStatus, RunDetail, RunEvent, RunStepStatus, RunSummary, Step } from "../shared/model.ts";
import { ACTIVE_RUN_STATES } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { ApiError, type RunAction, api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { attention, awaitsApproval, prPanel } from "../data/board.ts";
import { RUN_STATE, clock, duration, sameRunner, shortRunner, tokens, ts, usd } from "../data/format.ts";
import { railNode, stepName } from "../data/track.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Clamp, Empty, ErrorNote, Front, IconButton, Markdown, Modal, Ping, Pill, type PillTone, RunnerMeta, Sheet, Skeleton } from "../components/ui.tsx";

const MAX_EVENTS = 1500;

export default function Run() {
  const params = useParams();
  const live = useLive();
  const id = () => params.id ?? "";
  const [detail, setDetail] = createSignal<RunDetail | null>(null);
  const [error, setError] = createSignal<ApiError | Error | null>(null);
  const [events, setEvents] = createSignal<RunEvent[]>([]);
  const [eventsReady, setEventsReady] = createSignal(false);

  createEffect(id, (runId) => {
    if (!runId) return;
    setDetail(null);
    setError(null);
    setEvents([]);
    setEventsReady(false);
    let alive = true;
    let lastSeq = 0;
    let gen = 0;
    const load = () => {
      const mine = ++gen;
      api.run(runId).then((d) => { if (alive && mine === gen) { setDetail(d); setError(null); } }, (e: Error) => { if (alive && mine === gen) setError(e); });
    };
    const append = (list: RunEvent[]) => {
      const fresh = list.filter((e) => e.seq > lastSeq).sort((a, b) => a.seq - b.seq);
      if (!fresh.length) return;
      lastSeq = fresh[fresh.length - 1].seq;
      setEvents((cur) => { const next = cur.concat(fresh); return next.length > MAX_EVENTS ? next.slice(-MAX_EVENTS) : next; });
    };
    const fill = () => api.runEvents(runId, lastSeq).then((l) => { if (alive) { append(l); setEventsReady(true); } }, () => { if (alive) setEventsReady(true); });
    load();
    void fill();
    let refetch: ReturnType<typeof setTimeout> | undefined;
    const off = live.subscribe((ev) => {
      if (ev.type === "run-event" && ev.run === runId) {
        if (ev.event.seq > lastSeq + 1) void fill(); else append([ev.event]);
      } else if (ev.type === "run" && ev.run === runId) {
        clearTimeout(refetch);
        refetch = setTimeout(load, 120);
      }
    });
    const poll = setInterval(() => { load(); void fill(); }, 12_000);
    return () => { alive = false; off(); clearInterval(poll); clearTimeout(refetch); };
  });

  return (
    <Show when={detail()} fallback={
      <Show when={error()} fallback={<div class="page"><Skeleton lines={5} label="Loading the run" /></div>}>
        <div class="page">
          <Show when={(error() as ApiError).status === 404} fallback={<ErrorNote error={`Can't load this run: ${error()!.message}`} />}>
            <Empty icon="runs" title={`No run “${id()}”`}>It may have been cleaned up. <a href={href(params.project ? `/p/${encodeURIComponent(params.project)}` : "/runs")}>Back to the board</a></Empty>
          </Show>
        </div>
      </Show>
    }>
      <RunView detail={detail()!} events={events()} eventsReady={eventsReady()} onChanged={(d) => setDetail(d)} />
    </Show>
  );
}

function RunView(props: { detail: RunDetail; events: RunEvent[]; eventsReady: boolean; onChanged: (d: RunDetail) => void }) {
  const live = useLive();
  const toasts = useToasts();
  const r = () => props.detail.run;
  const project = () => live.project(r().project);
  const active = () => ACTIVE_RUN_STATES.includes(r().state);
  const [busy, setBusy] = createSignal<RunAction | null>(null);
  const [dialog, setDialog] = createSignal<null | "message" | "reject">(null);
  const [file, setFile] = createSignal<string | null>(null);
  const [showLog, setShowLog] = createSignal(false);

  createEffect(() => r().project, (p) => { if (p) void live.loadSteps(p); });

  async function act(a: RunAction, body: { text?: string; why?: string } = {}) {
    setBusy(a);
    try {
      const s = await api.runAction(r().id, a, body);
      props.onChanged({ ...props.detail, run: s });
      const done: Record<RunAction, string> = { pause: "Paused", resume: "Resumed", cancel: "Cancelled", approve: "Approved", reject: "Rejected: back to build", message: "Message sent to the agent" };
      toasts.show(done[a]);
      setDialog(null);
      return true;
    } catch (e) {
      toasts.error(`Couldn't ${a}: ${errorText(e)}`);
      return false;
    } finally {
      setBusy(null);
    }
  }

  const elapsed = () => duration((r().finished_at ? ts(r().finished_at) : live.now()) - ts(r().started_at));
  const isDefault = () => sameRunner(r().runner, project()?.settings?.runner);
  const hostLabel = () => live.state()?.hosts.find((h) => h.name === r().host)?.label ?? r().host;
  const boardHref = () => href(`/p/${encodeURIComponent(r().project)}`);
  const pr = () => prPanel(r(), project()?.settings?.merge);
  const prLink = () => { const p = pr(); return "url" in p ? p : null; };
  const prNote = () => { const p = pr(); return "note" in p ? p.note : ""; };
  const att = () => attention(r());
  const pill = (): { tone?: PillTone; mark?: "dot" | "breathe" | "ping" | "ring" } => {
    switch (r().state) {
      case "running": return { tone: "lime", mark: "breathe" };
      case "needs-you": case "waiting-secrets": return { tone: "ember", mark: "ping" };
      case "failed": return { tone: "rose", mark: "dot" };
      case "paused": case "queued": return { tone: "outline", mark: "ring" };
      default: return {};
    }
  };
  const keys = () => props.detail.secrets.length;

  return (
    <div class={["run-page", { "with-sheet": !!file() }]}>
      <div class="page run-main">
        <header class="page-head run-head">
          <div class="page-title">
            <a class="run-back" href={boardHref()} title={`Back to the ${project()?.name ?? r().project} board · card .factory/backlog/${r().task}.md`}>← {project()?.name ?? r().project}</a>
            <h1 class="run-title">{r().title}</h1>
            <span class="run-pills" aria-live="polite">
              <Pill tone={pill().tone} mark={pill().mark} class="num">{`${RUN_STATE[r().state].label} · ${elapsed()}${active() ? "" : " total"}`}</Pill>
              <Show when={r().kind === "goal"}><Pill tone="iris" title="Goal loop: build → review until every check passes">↻ Loop {r().iteration} of {r().max_iterations}</Pill></Show>
            </span>
          </div>
          <div class="run-actions">
            <Show when={r().state === "running" || r().state === "queued"}>
              <IconButton icon="pause" label="Pause" size="lg" iconSize={14} disabled={!!busy()} onClick={() => void act("pause")} />
            </Show>
            <Show when={r().state === "paused"}>
              <IconButton icon="play" label="Resume" size="lg" iconSize={14} disabled={!!busy()} onClick={() => void act("resume")} />
            </Show>
            <Show when={active()}>
              <IconButton icon="stop" label="Cancel run" size="lg" iconSize={12} disabled={!!busy()} onClick={() => { if (confirm("Cancel this run? The worktree stays for inspection.")) void act("cancel"); }} />
              <button type="button" class="btn lg" disabled={!!busy()} onClick={() => setDialog("message")}><Icon name="message" size={14} />Message</button>
            </Show>
            <Show when={!active()}>
              <a class="btn lg" href={boardHref()}><Icon name="board" size={14} />Board</a>
            </Show>
          </div>
        </header>

        <Show when={att()}>
          <AttentionBanner run={r()} steps={props.detail.steps} busy={busy()}
            onApprove={() => void act("approve")} onReject={() => setDialog("reject")} onResume={() => void act("resume")} onOpen={setFile} />
        </Show>

        <div class="run-body">
          <Steps detail={props.detail} pipeline={live.steps(r().project)} file={file()} onOpen={setFile} />

          <div class="run-side">
          <Show when={props.detail.checklist.length || r().kind === "goal"}>
            <DoneWhen detail={props.detail} />
          </Show>

          <section class="run-activity" aria-label="Activity and files">
            <Activity events={props.events} ready={props.eventsReady} running={r().state === "running"} open={showLog()} onToggle={() => setShowLog(!showLog())} />
            <Show when={props.detail.files.length} fallback={<span class="meta">No step output yet.</span>}>
              <div class="file-chips">
                <For each={props.detail.files} keyed={(f) => f.name}>
                  {(f) => (
                    <button type="button" class={["chip", "outline", "file-chip", { on: file() === f().name }]} onClick={() => setFile(f().name)}
                      title={`${f().size < 1024 ? `${f().size} B` : `${(f().size / 1024).toFixed(1)} kB`}`}>{f().name}</button>
                  )}
                </For>
              </div>
            </Show>
            <div class="meta run-meta">
              <span title={`${isDefault() ? "Project default runner" : "Runner override"}`}><RunnerMeta runner={r().runner} size={12} /></span>
              <span>{hostLabel()}</span>
              <Show when={props.detail.cost.tokens != null}><span>{tokens(props.detail.cost.tokens)} tok</span></Show>
              <Show when={props.detail.cost.usd != null}><span>{usd(props.detail.cost.usd)}</span></Show>
              <Show when={keys()}><span title={props.detail.secrets.map((s) => `${s.name} (${s.scope}${s.when === "mid-run" ? ", granted mid-run" : ""})`).join("\n")}>{keys()} key{keys() === 1 ? "" : "s"}</span></Show>
              <Show when={prLink()}>
                <a class="chip outline" href={prLink()!.url} target="_blank" rel="noreferrer" title={`Open pull request #${prLink()!.number} on GitHub`}><Icon name="github" size={12} />PR #{prLink()!.number} ↗</a>
              </Show>
            </div>
            <Show when={!prLink()}><span class="meta pr-note">{prNote()}</span></Show>
            <Show when={r().waiting_on?.secrets?.length}>
              <div class="row wrap">
                <For each={r().waiting_on!.secrets!}>{(n) => <a class="chip ember" href={href("/secrets")}>+ grant {n}</a>}</For>
              </div>
            </Show>
            <details class="run-details">
              <summary class="meta">details ▾</summary>
              <dl class="front">
                <dt>runner</dt><dd><RunnerMeta runner={r().runner} size={12} /> {isDefault() ? "(default)" : "(override)"}</dd>
                <dt>iteration</dt><dd>{r().iteration} of {r().max_iterations}</dd>
                <dt>card</dt><dd>.factory/backlog/{r().task}.md</dd>
                <Show when={props.detail.branch}><dt>branch</dt><dd>{props.detail.branch}</dd></Show>
                <Show when={props.detail.worktree}><dt>worktree</dt><dd>{props.detail.worktree}</dd></Show>
                <For each={props.detail.secrets} keyed={(s) => s.name}>{(s) => <><dt>key</dt><dd>{s().name} · {s().scope}{s().when === "mid-run" ? " · mid-run" : ""}</dd></>}</For>
              </dl>
              <Show when={props.detail.log.length}>
                <ul class="run-history meta">
                  <For each={props.detail.log}>{(l) => <li>{l.replace(/^- /, "")}</li>}</For>
                </ul>
              </Show>
            </details>
          </section>
          </div>
        </div>

        <Show when={showLog()}>
          <LiveLog events={props.events} ready={props.eventsReady} running={r().state === "running"} where={`iteration ${r().iteration}${r().step ? ` · ${stepName(r().step!)}` : ""}`} />
        </Show>
      </div>

      <Show when={dialog()}>
        <TextDialog kind={dialog()!} busy={!!busy()} onClose={() => setDialog(null)}
          onSubmit={(text) => act(dialog() === "reject" ? "reject" : "message", dialog() === "reject" ? { why: text } : { text })} />
      </Show>
      <Show when={file()}>
        <FileSheet run={r()} steps={props.detail.steps} name={file()!} onClose={() => setFile(null)} />
      </Show>
    </div>
  );
}

/** The step that stopped the run: the current step, or for an approval the last finished agent step before it. */
function stoppingStep(run: RunSummary, steps: RunStepStatus[]): RunStepStatus | null {
  const at = run.step ? steps.findIndex((s) => s.file === run.step) : -1;
  if (awaitsApproval(run)) {
    for (let i = (at < 0 ? steps.length : at) - 1; i >= 0; i--) if (steps[i].kind === "agent" && steps[i].state === "done") return steps[i];
    return null;
  }
  return at >= 0 ? steps[at] : null;
}

function AttentionBanner(props: {
  run: RunSummary; steps: RunStepStatus[]; busy: RunAction | null;
  onApprove: () => void; onReject: () => void; onResume: () => void; onOpen: (f: string) => void;
}) {
  const a = () => attention(props.run)!;
  const [more, setMore] = createSignal(false);
  const step = () => stoppingStep(props.run, props.steps);
  const context = () => step()?.summary[0] ?? null;
  return (
    <section class="run-attn" role="region" aria-label="Needs you">
      <Ping />
      <div class="run-attn-main">
        <strong class="t-ember">{a().headline}</strong>
        <Show when={context()}><Clamp lines={2} class="quiet" title={context()!}>{context()}</Clamp></Show>
        <Show when={step()?.output}>
          <button type="button" class="linkish mono" onClick={() => props.onOpen(step()!.output!)}>{step()!.output}</button>
        </Show>
        <Show when={more() && a().detail}><p class="run-attn-detail">{a().detail}</p></Show>
      </div>
      <div class="run-attn-actions">
        <Show when={a().detail}>
          <button type="button" class="btn text sm" aria-expanded={more() ? "true" : "false"} onClick={() => setMore(!more())}>{more() ? "less ▴" : "details ▾"}</button>
        </Show>
        <Show when={a().action === "approve"}>
          <button type="button" class="btn approve" disabled={!!props.busy} onClick={() => props.onApprove()}>{props.busy === "approve" ? "Approving…" : "Approve"}</button>
          <button type="button" class="btn" disabled={!!props.busy} onClick={() => props.onReject()}>Reject</button>
        </Show>
        <Show when={a().action === "secrets"}>
          <a class="btn approve" href={href("/secrets")}><Icon name="key" size={14} />Grant secrets</a>
        </Show>
        <Show when={a().action === "resume"}>
          <button type="button" class="btn approve" disabled={!!props.busy} onClick={() => props.onResume()}>{props.busy === "resume" ? "Resuming…" : "Resume"}</button>
        </Show>
      </div>
    </section>
  );
}

// ---------- steps ----------

/** The word on the right of a step row: "now", "you", "3 tries", "done", "failed", "skipped", "next". */
function stepWord(x: RunStepStatus, run: RunSummary): string {
  const current = x.file === run.step;
  if (current && (run.state === "needs-you" || run.state === "waiting-secrets")) return "you";
  if (current && x.state === "waiting" && run.state === "paused") return "paused";
  if (x.state === "running" || (current && x.state === "waiting" && ACTIVE_RUN_STATES.includes(run.state))) return "now";
  if (x.state === "done") return x.iterations > 1 ? `${x.iterations} tries` : "done";
  if (x.state === "failed") return x.verdict ? `failed · ${x.verdict.toLowerCase()}` : "failed";
  if (x.state === "skipped") return "skipped";
  return x.kind === "human" ? "you" : "next";
}

function Steps(props: { detail: RunDetail; pipeline: Step[] | undefined; file: string | null; onOpen: (f: string) => void }) {
  const r = () => props.detail.run;
  const steps = () => props.detail.steps;
  const n = () => steps().length;
  /** The dashed iris bracket: from a step with on_fail back to its target, when both are on the rail. */
  const loop = createMemo(() => {
    for (const st of props.pipeline ?? []) {
      if (!st.on_fail) continue;
      const from = steps().findIndex((s) => s.file === st.file);
      const to = steps().findIndex((s) => s.file === st.on_fail);
      if (from > to && to >= 0) return { from, to, label: `on fail, back to ${stepName(st.on_fail)}` };
    }
    return null;
  });
  /** The step whose review lanes nest under it: the current one, else the last step that had lanes. */
  const laneStep = createMemo(() => {
    const list = steps().filter((s) => s.lanes?.length);
    return (list.find((s) => s.file === r().step) ?? list.at(-1))?.file ?? null;
  });
  const reached = (k: number) => { const x = steps()[k]; return !!x && (x.state === "done" || x.state === "skipped" || x.state === "failed" || x.state === "running" || x.file === r().step); };
  return (
    <section class="panel run-steps" aria-label="Steps">
      <ol class="vrail">
        <For each={steps()} keyed={(s) => s.file}>
          {(s, i) => {
            const node = () => railNode(s(), s().file === r().step && ACTIVE_RUN_STATES.includes(r().state));
            const word = () => stepWord(s(), r());
            const current = () => s().file === r().step;
            const needs = () => current() && (r().state === "needs-you" || r().state === "waiting-secrets");
            const open = () => s().output ?? null;
            const inLoop = () => { const l = loop(); return !!l && i() >= l.to && i() <= l.from; };
            return (
              <li class={["vrail-step", node(), {
                "loop-start": inLoop() && i() === loop()!.to, "loop-end": inLoop() && i() === loop()!.from, "loop-mid": inLoop() && i() > loop()!.to && i() < loop()!.from,
              }]} aria-current={current() ? "step" : undefined} title={inLoop() && i() === loop()!.from ? loop()!.label : undefined}>
                <Show when={i() < n() - 1}><span class={["vrail-line", { reached: reached(i() + 1) }]} aria-hidden="true" /></Show>
                <span class={["node", node(), { needs: node() === "now" && needs() }]} aria-hidden="true">
                  <Show when={node() === "done"}><Icon name="check" size={14} stroke={2.2} /></Show>
                  <Show when={node() === "fail"}><Icon name="x" size={12} stroke={2.2} /></Show>
                  <Show when={node() === "now"}><span class="node-core" /></Show>
                </span>
                <div class="vrail-body">
                  <button type="button" class={["vrail-row", { on: !!open() && props.file === open() }]} disabled={!open()} onClick={() => open() && props.onOpen(open()!)}
                    aria-label={`${stepName(s().file)}: ${word()}${open() ? `. Open ${open()}` : ""}`}>
                    <span class="vrail-name">{stepName(s().file)}</span>
                    <span class={["vrail-meta", needs() ? "t-ember" : word() === "now" ? "t-lime" : s().state === "failed" ? "t-rose" : null]}>{word()}</span>
                  </button>
                  <Show when={s().file === laneStep() && s().lanes?.length}>
                    <div class="lanes" aria-label="Review lanes">
                      <For each={s().lanes!} keyed={(l) => l.key}>{(l) => <LaneRow lane={l()} on={props.file === l().output} onOpen={props.onOpen} />}</For>
                    </div>
                  </Show>
                </div>
              </li>
            );
          }}
        </For>
      </ol>
      <Show when={loop()}><p class="sr-only">{loop()!.label}</p></Show>
    </section>
  );
}

/** One review lane: a fresh session per `##` section of verify.md, as a row of pips under its step. */
function LaneRow(props: { lane: LaneStatus; on: boolean; onOpen: (f: string) => void }) {
  const l = () => props.lane;
  const pips = createMemo(() => {
    const x = l();
    const total = Math.max(1, x.total);
    return Array.from({ length: total }, (_, i) => {
      if (i < x.passed) return "pass";
      if (x.state === "running") return i === x.passed ? "live" : "wait";
      if (x.state === "failed" || x.state === "invalid") return "fail";
      if (x.state === "done") return x.total ? "fail" : "pass";
      if (x.state === "skipped") return "done";
      return "wait";
    });
  });
  const count = () => {
    const x = l();
    if (x.state === "skipped") return "n/a";
    if (x.state === "invalid") return "no verdict";
    if (x.state === "waiting") return x.total ? `0/${x.total}` : "—";
    return `${x.passed}/${x.total}`;
  };
  const tone = () => {
    const x = l();
    if (x.state === "failed" || x.state === "invalid" || (x.state === "done" && x.passed < x.total)) return "t-rose";
    if (x.state === "done") return "t-lime";
    if (x.state === "running") return "bone";
    return "ash";
  };
  return (
    <button type="button" class={["lane-row", { on: props.on }]} disabled={!l().output} onClick={() => l().output && props.onOpen(l().output!)}
      title={[l().note, l().runner ? shortRunner(l().runner!) : null].filter(Boolean).join(" · ") || undefined}>
      <span class="lane-name ellipsis">{l().title.toLowerCase()}</span>
      <span class="pips" role="img" aria-label={`${l().title}: ${l().state}, ${count()}`}>
        <For each={pips()} keyed={false}>{(p) => <span class={["pip", p() === "wait" ? null : p(), "landed"]} />}</For>
      </span>
      <span class={["lane-n", tone()]}>{count()}</span>
    </button>
  );
}

// ---------- done when ----------

function DoneWhen(props: { detail: RunDetail }) {
  const items = () => props.detail.checklist;
  const passed = () => props.detail.run.checks?.passed ?? items().filter((c) => c.state === "pass").length;
  const total = () => props.detail.run.checks?.total ?? items().length;
  const open = () => items().filter((c) => c.state !== "pass");
  const passing = () => items().filter((c) => c.state === "pass");
  const [showPassing, setShowPassing] = createSignal(false);
  const iters = () => props.detail.iterations.slice(-8);
  const glyph = (c: CheckItem) => (c.state === "running" ? "●" : c.state === "fail" ? "✕" : c.state === "pass" ? "✓" : "○");
  const tone = (c: CheckItem) => (c.state === "running" ? "t-lime" : c.state === "fail" ? "t-rose" : "ash");
  return (
    <section class="panel done-when" aria-labelledby="dw-h">
      <div class="dw-top">
        <h2 id="dw-h" class="dw-title">Done when</h2>
        <span class="grow" />
        <Show when={iters().length > 1}>
          <span class="dw-bars" role="img" aria-label={`Passing per iteration: ${iters().map((i) => i.passed).join(", ")}`}>
            <For each={iters()} keyed={(i) => i.n}>
              {(i, k) => <span class={["dw-bar", k() === iters().length - 1 ? "last" : k() === iters().length - 2 ? "prev" : null]} style={{ height: `${i().total ? Math.max(8, (i().passed / i().total) * 100) : 8}%` }} title={`#${i().n}: ${i().passed}/${i().total}`} />}
            </For>
          </span>
        </Show>
        <span class="dw-count" aria-label={`${passed()} of ${total()} checks pass`}>{passed()}<span>/{total()}</span></span>
      </div>
      <Show when={items().length}>
        <span class="dw-pips" style={{ "grid-template-columns": `repeat(${items().length}, minmax(0, 1fr))` }} aria-hidden="true">
          <For each={items()} keyed={false}>{(c) => <span class={["pip", c().state === "pass" ? "done" : c().state === "running" ? "live" : c().state === "fail" ? "fail" : null]} />}</For>
        </span>
      </Show>
      <ul class="dw-list">
        <For each={open()} fallback={<Show when={!items().length}><li class="meta">No verification yet.</li></Show>} keyed={(c) => c.text}>
          {(c) => <CheckRow item={c()} glyph={glyph(c())} tone={tone(c())} />}
        </For>
        <Show when={showPassing()}>
          <For each={passing()} keyed={(c) => c.text}>{(c) => <CheckRow item={c()} glyph="✓" tone="ash" quiet />}</For>
        </Show>
      </ul>
      <Show when={passing().length}>
        <button type="button" class="linkish small" aria-expanded={showPassing() ? "true" : "false"} onClick={() => setShowPassing(!showPassing())}>
          {passing().length} passing {showPassing() ? "▴" : "▾"}
        </button>
      </Show>
    </section>
  );
}

function CheckRow(props: { item: CheckItem; glyph: string; tone: string; quiet?: boolean }) {
  return (
    <li class={["dw-item", { quiet: props.quiet }]}>
      <span class={["dw-glyph", props.tone]} role="img" aria-label={props.item.state}>{props.glyph}</span>
      <span class="grow">
        <span>{props.item.text}</span>
        <Show when={props.item.note && props.item.state !== "running"}><Clamp lines={2} class="dw-note" title={props.item.note ?? undefined}>{props.item.note}</Clamp></Show>
      </span>
    </li>
  );
}

// ---------- activity + log ----------

const EVENT_TONE: Record<RunEvent["kind"], string> = {
  text: "text", tool: "tool", "tool-result": "res", status: "status", error: "err", usage: "dim", step: "dim", verdict: "verdict", secret: "secret",
};

function Activity(props: { events: RunEvent[]; ready: boolean; running: boolean; open: boolean; onToggle: () => void }) {
  const latest = createMemo(() => {
    for (let i = props.events.length - 1; i >= 0; i--) { const e = props.events[i]; if (e.kind !== "usage" && e.text.trim()) return e; }
    return null;
  });
  return (
    <button type="button" class="activity" aria-expanded={props.open ? "true" : "false"} onClick={() => props.onToggle()} title={props.open ? "Hide the live log" : "Show the live log"}>
      <span class="t-lime" aria-hidden="true">›</span>
      <span class="grow ellipsis">{latest()?.text.split("\n")[0] ?? (props.ready ? "no events yet" : "loading events…")}</span>
      <Show when={props.running} fallback={<span class="ash" aria-hidden="true">{props.open ? "▴" : "▾"}</span>}><span class="qm-caret" aria-hidden="true" /></Show>
    </button>
  );
}

/** Log lines past ~3 lines get clamped with a per-line toggle; no per-line DOM measuring over 1500 events. */
const isLong = (t: string): boolean => t.length > 320 || t.split("\n", 5).length > 3;

function LiveLog(props: { events: RunEvent[]; ready: boolean; running: boolean; where: string }) {
  let box!: HTMLDivElement;
  const [follow, setFollow] = createSignal(true);
  const [open, setOpen] = createSignal<ReadonlySet<number>>(new Set());
  const toggle = (seq: number) => setOpen((cur) => { const n = new Set(cur); if (n.has(seq)) n.delete(seq); else n.add(seq); return n; });
  const last = createMemo(() => props.events.at(-1)?.seq ?? 0);
  createEffect(() => [last(), follow()] as const, ([, f]) => { if (f && box) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; }); });
  const onScroll = () => {
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    if (atEnd !== follow()) setFollow(atEnd);
  };
  return (
    <section class="log-panel" aria-labelledby="log-h">
      <div class="log-head">
        <h2 id="log-h" class="label">Live log</h2>
        <span class="meta grow">{props.where}</span>
        <button type="button" class="btn text sm" aria-pressed={follow() ? "true" : "false"} onClick={() => setFollow(!follow())}>auto-scroll {follow() ? "on" : "off"}</button>
      </div>
      <div class="log" role="log" aria-live="polite" aria-relevant="additions" ref={box} onScroll={onScroll} tabindex="0">
        <Show when={props.ready} fallback={<Skeleton lines={4} label="Loading events" />}>
          <For each={props.events} fallback={<p class="meta">No events yet.</p>}>
            {(e) => (
              <div class={["log-line", EVENT_TONE[e.kind]]}>
                <time class="log-t" datetime={e.at}>{clock(e.at)}</time>
                <span class="log-body">
                  <span class={["log-x", { cl: isLong(e.text) && !open().has(e.seq) }]}>{e.text}</span>
                  <Show when={isLong(e.text)}>
                    <button type="button" class="linkish log-more" aria-expanded={open().has(e.seq) ? "true" : "false"} onClick={() => toggle(e.seq)}>{open().has(e.seq) ? "less" : "more"}</button>
                  </Show>
                </span>
              </div>
            )}
          </For>
          <Show when={props.running}><div class="log-line"><span class="log-t" /><span class="qm-caret" aria-hidden="true" /></div></Show>
        </Show>
      </div>
    </section>
  );
}

function TextDialog(props: { kind: "message" | "reject"; busy: boolean; onClose: () => void; onSubmit: (text: string) => Promise<boolean> }) {
  const [text, setText] = createSignal("");
  const reject = () => props.kind === "reject";
  return (
    <Modal title={reject() ? "Reject and send back" : "Message the agent"} onClose={props.onClose}
      footer={<>
        <span class="grow" />
        <button type="button" class="btn text" onClick={() => props.onClose()}>Cancel</button>
        <button type="submit" form="text-dlg" class={["btn", reject() ? null : "primary"]} disabled={props.busy || !text().trim()}>{props.busy ? "Sending…" : reject() ? "Reject" : "Send"}</button>
      </>}>
      <form id="text-dlg" class="stack" onSubmit={(e) => { e.preventDefault(); void props.onSubmit(text()); }}>
        <label class="field">
          <span class="field-label">{reject() ? "Why? The builder reads this as feedback." : "Your words go to the current step as feedback, and the run resumes."}</span>
          <textarea rows="5" value={text()} onInput={(e) => setText(e.currentTarget.value)} autofocus
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void props.onSubmit(text()); } }} />
          <span class="hint">⌘/Ctrl + Enter to send</span>
        </label>
      </form>
    </Modal>
  );
}

/** A step output file in the inspector sheet: what wrote it, then the file as muted markdown. */
function FileSheet(props: { run: RunSummary; steps: RunStepStatus[]; name: string; onClose: () => void }) {
  const [text, setText] = createSignal<string | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  createEffect(() => props.name, (name) => {
    const ctl = new AbortController();
    setText(null);
    setErr(null);
    api.runFile(props.run.id, name, ctl.signal).then(setText, (e: Error) => { if (e.name !== "AbortError") setErr(e.message); });
    return () => ctl.abort();
  });
  const rows = createMemo(() => {
    const out: { k: string; v: JSX.Element; tone?: "lime" | "rose" | "iris" | "ember" }[] = [];
    const step = props.steps.find((s) => s.output === props.name);
    const lane = props.steps.flatMap((s) => s.lanes ?? []).find((l) => l.output === props.name);
    const verdictTone = (v: string | null) => (!v ? undefined : /fail|changes|blocked/i.test(v) ? "rose" as const : /pass|ready|approve/i.test(v) ? "lime" as const : undefined);
    if (lane) {
      out.push({ k: "lane", v: lane.title.toLowerCase() });
      if (lane.verdict) out.push({ k: "verdict", v: lane.verdict, tone: verdictTone(lane.verdict) });
      out.push({ k: "passed", v: `${lane.passed} / ${lane.total}` });
      out.push({ k: "runner", v: lane.runner ? <RunnerMeta runner={lane.runner} size={12} /> : "inherit" });
    } else if (step) {
      out.push({ k: "step", v: step.file });
      if (step.verdict) out.push({ k: "verdict", v: step.verdict, tone: verdictTone(step.verdict) });
      if (step.iterations > 1) out.push({ k: "runs", v: `×${step.iterations}` });
    }
    return out;
  });
  return (
    <Sheet label={`File ${props.name}`} path={`.factory/runs/${props.run.id}/${props.name}`} onClose={props.onClose}>
      <Front rows={rows()} />
      <Show when={!err()} fallback={<ErrorNote error={err()!} />}>
        <Show when={text() != null} fallback={<Skeleton lines={4} />}>
          <Show when={props.name.endsWith(".md")} fallback={<pre class="pre">{text()}</pre>}>
            <Markdown text={text()!} />
          </Show>
        </Show>
      </Show>
    </Sheet>
  );
}
