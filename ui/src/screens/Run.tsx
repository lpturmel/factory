// One run: header actions, steps strip, live event stream (GET events?after, then SSE run-event),
// "Done when" checklist with iteration chips, secrets used, and step output files.
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { useParams } from "@solidjs/router";
import type { LaneStatus, RunDetail, RunEvent, RunStepStatus, RunSummary } from "../shared/model.ts";
import { ACTIVE_RUN_STATES } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { ApiError, type RunAction, api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { attention, awaitsApproval, prPanel } from "../data/board.ts";
import { RUN_STATE, clock, duration, sameRunner, shortRunner, tokens, ts, usd } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Clamp, Empty, ErrorNote, KindTag, Markdown, Modal, PageHeader, Ping, Skeleton, StateBadge } from "../components/ui.tsx";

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
  const approve = () => awaitsApproval(r());
  const taskHref = () => href(`/p/${encodeURIComponent(r().project)}`);
  const currentStep = () => r().step?.replace(/^\d+-/, "").replace(/\.md$/, "");
  const pr = () => prPanel(r(), project()?.settings?.merge);
  const prLink = () => { const p = pr(); return "url" in p ? p : null; };
  const prNote = () => { const p = pr(); return "note" in p ? p.note : ""; };
  const att = () => attention(r());
  const usesSecrets = () => props.detail.secrets.length > 0 || !!r().waiting_on?.secrets?.length;

  return (
    <div class="run-page">
      <PageHeader
        crumbs={<><a href={taskHref()}>{project()?.name ?? r().project}</a><span aria-hidden="true">/</span><span class="mono crumb-file" title={`backlog/${r().task}.md`}>backlog/{r().task}.md</span></>}
        title={<span class="title-line run-title-line"><KindTag kind={r().kind} big /><span class="run-title" title={r().title}>{r().title}</span></span>}
        sub={
          <>
            <span class="sub-state" aria-live="polite"><StateBadge state={r().state} /> <strong class={["sub-note", RUN_STATE[r().state].tone]} title={r().note}>{r().note}</strong></span>
            <span><span class="tick">{elapsed()}</span>{active() ? "" : " total"}</span>
            <span>Iteration <strong>{r().iteration}</strong> of {r().max_iterations}</span>
          </>
        }>
        <Show when={r().state === "running" || r().state === "queued"}>
          <button type="button" class="btn" disabled={!!busy()} onClick={() => void act("pause")}><Icon name="pause" size={14} />Pause</button>
        </Show>
        <Show when={r().state === "paused"}>
          <button type="button" class="btn" disabled={!!busy()} onClick={() => void act("resume")}><Icon name="play" size={14} />Resume</button>
        </Show>
        <Show when={active()}>
          <button type="button" class="btn ghost danger" disabled={!!busy()} onClick={() => { if (confirm("Cancel this run? The worktree stays for inspection.")) void act("cancel"); }}><Icon name="stop" size={13} />Cancel</button>
          <Show when={!att()}>
            <button type="button" class="btn primary" disabled={!!busy()} onClick={() => setDialog("message")}><Icon name="message" size={15} />Message agent</button>
          </Show>
        </Show>
        <Show when={!active()}>
          <a class="btn" href={taskHref()}><Icon name="board" size={15} />Back to the board</a>
        </Show>
      </PageHeader>

      <Show when={att()}>
        <AttentionBanner run={r()} steps={props.detail.steps} busy={busy()}
          onApprove={() => void act("approve")} onReject={() => setDialog("reject")} onResume={() => void act("resume")}
          onMessage={() => setDialog("message")} onOpen={setFile} />
      </Show>

      <div class="run-grid">
        <div class="run-main">
          <section class="panel" aria-labelledby="steps-h">
            <h2 id="steps-h">Steps</h2>
            <ol class="steps-strip">
              <For each={props.detail.steps} keyed={(s) => s.file}>{(s) => <StepTile step={s()} current={s().file === r().step} runState={r().state} onOpen={setFile} />}</For>
            </ol>
          </section>

          <LiveLog events={props.events} ready={props.eventsReady} running={r().state === "running"} where={`iteration ${r().iteration}${currentStep() ? ` · ${currentStep()}` : ""}`} />
        </div>

        <aside class="run-side">
          <section class="panel pr-panel" aria-labelledby="pr-h">
            <h2 id="pr-h">Pull request</h2>
            <Show when={prLink()} fallback={<p class="muted small">{prNote()}</p>}>
              <a class="btn pr-btn" href={prLink()!.url} target="_blank" rel="noreferrer" title={`Open pull request #${prLink()!.number} on GitHub`}>
                <Icon name="github" size={15} />PR #{prLink()!.number}<Icon name="external" size={12} />
              </a>
            </Show>
          </section>

          <Show when={props.detail.checklist.length || r().kind === "goal"}>
            <Checklist detail={props.detail} />
          </Show>

          <Show when={usesSecrets()}>
          <section class="panel" aria-labelledby="sec-h">
            <h2 id="sec-h">Secrets</h2>
            <p class="muted small">{r().waiting_on?.secrets?.length ? `Waiting on ${r().waiting_on!.secrets!.join(", ")}.` : "Injected as env vars; redacted from logs."}</p>
            <ul class="plain-list">
              <For each={props.detail.secrets} keyed={(s) => s.name}>
                {(s) => (
                  <li class="secret-used">
                    <Icon name="check" size={14} stroke={2.4} class="ok-text" />
                    <span class="mono grow">{s().name}</span>
                    <span class="muted small">{s().scope}{s().when === "mid-run" ? " · granted mid-run" : ""}</span>
                  </li>
                )}
              </For>
              <For each={r().waiting_on?.secrets ?? []}>
                {(n) => <li class="secret-used"><span class="dot warn" aria-hidden="true" /><span class="mono grow">{n}</span><a class="small" href={href("/secrets")}>Grant</a></li>}
              </For>
            </ul>
          </section>
          </Show>

          <section class="panel" aria-labelledby="files-h">
            <h2 id="files-h">Files</h2>
            <ul class="plain-list files">
              <For each={props.detail.files} fallback={<li class="muted small">No step output yet.</li>} keyed={(f) => f.name}>
                {(f) => (
                  <li><button type="button" class="linkish mono" onClick={() => setFile(f().name)}><Icon name="file" size={14} />{f().name}</button><span class="faint small">{f().size < 1024 ? `${f().size} B` : `${(f().size / 1024).toFixed(1)} kB`}</span></li>
                )}
              </For>
            </ul>
          </section>

          <details class="panel history run-details">
            <summary><h2>Run details</h2><span class="muted small ellipsis">{shortRunner(r().runner)} · {hostLabel()}</span></summary>
            <dl class="facts">
              <dt>Runner</dt><dd><strong>{shortRunner(r().runner)}</strong> <span class="faint">{isDefault() ? "(project default)" : "(override)"}</span></dd>
              <dt>Host</dt><dd>{hostLabel()}</dd>
              <Show when={props.detail.branch}><dt>Branch</dt><dd class="mono wrap-any">{props.detail.branch}</dd></Show>
              <Show when={props.detail.cost.usd != null || props.detail.cost.tokens != null}><dt>Spent</dt><dd>{usd(props.detail.cost.usd)} · {tokens(props.detail.cost.tokens)} tokens</dd></Show>
              <Show when={props.detail.worktree}><dt>Worktree</dt><dd class="mono wrap-any">{props.detail.worktree}</dd></Show>
            </dl>
          </details>

          <Show when={props.detail.log.length}>
            <details class="panel history">
              <summary><h2>History</h2><span class="muted small">run.md</span></summary>
              <ul class="plain-list mono small">
                <For each={props.detail.log}>{(l) => <li>{l.replace(/^- /, "")}</li>}</For>
              </ul>
            </details>
          </Show>
        </aside>
      </div>

      <Show when={dialog()}>
        <TextDialog kind={dialog()!} busy={!!busy()} onClose={() => setDialog(null)}
          onSubmit={(text) => act(dialog() === "reject" ? "reject" : "message", dialog() === "reject" ? { why: text } : { text })} />
      </Show>
      <Show when={file()}>
        <FileDialog runId={r().id} name={file()!} onClose={() => setFile(null)} />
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
  onApprove: () => void; onReject: () => void; onResume: () => void; onMessage: () => void; onOpen: (f: string) => void;
}) {
  const a = () => attention(props.run)!;
  const [more, setMore] = createSignal(false);
  const step = () => stoppingStep(props.run, props.steps);
  const context = () => step()?.summary[0] ?? null;
  return (
    <section class="attn-banner" role="region" aria-label="Needs you">
      <Ping tone="warn" />
      <div class="attn-main">
        <strong class="attn-head">{a().headline}</strong>
        <Show when={context() || step()?.output}>
          <div class="attn-ctx">
            <Show when={context()}><Clamp lines={2} title={context()!}>{context()}</Clamp></Show>
            <Show when={step()?.output}>
              <button type="button" class="linkish small" onClick={() => props.onOpen(step()!.output!)}><Icon name="file" size={13} />{step()!.output}</button>
            </Show>
          </div>
        </Show>
        <Show when={more() && a().detail}><p class="attn-detail">{a().detail}</p></Show>
      </div>
      <div class="attn-actions">
        <Show when={a().detail}>
          <button type="button" class="btn sm ghost" aria-expanded={more() ? "true" : "false"} onClick={() => setMore(!more())}>{more() ? "Hide details" : "Details"}</button>
        </Show>
        <Show when={a().action === "approve"}>
          <button type="button" class="btn ok" disabled={!!props.busy} onClick={() => props.onApprove()}><Icon name="check" size={15} stroke={2.4} />{props.busy === "approve" ? "Approving…" : "Approve"}</button>
          <button type="button" class="btn" disabled={!!props.busy} onClick={() => props.onReject()}>Reject</button>
        </Show>
        <Show when={a().action === "secrets"}>
          <a class="btn warn" href={href("/secrets")}><Icon name="key" size={15} />Grant secrets</a>
        </Show>
        <Show when={a().action === "resume"}>
          <button type="button" class="btn primary" disabled={!!props.busy} onClick={() => props.onResume()}><Icon name="play" size={14} />{props.busy === "resume" ? "Resuming…" : "Resume"}</button>
        </Show>
        <button type="button" class="btn" disabled={!!props.busy} onClick={() => props.onMessage()}><Icon name="message" size={15} />Message agent</button>
      </div>
    </section>
  );
}

function StepTile(props: { step: RunStepStatus; current: boolean; runState: string; onOpen: (f: string) => void }) {
  const label = () => {
    const s = props.step;
    if (s.state === "running") return `running${s.iterations > 1 ? ` · iteration ${s.iterations}` : ""}`;
    if (s.state === "done") return `${s.verdict ? s.verdict.toLowerCase() : "done"}${s.iterations > 1 ? ` · ×${s.iterations}` : ""}`;
    if (s.state === "failed") return s.verdict ? `failed · ${s.verdict}` : "failed";
    if (s.state === "skipped") return "skipped";
    if (props.current && s.kind === "human" && props.runState === "needs-you") return "waiting on you";
    if (props.current) return "waiting";
    return s.kind === "human" ? "you approve" : "after previous";
  };
  const tone = () => (props.step.state === "done" ? (props.step.verdict && /fail|changes/i.test(props.step.verdict) ? "warn" : "ok") : props.step.state === "running" ? "run" : props.step.state === "failed" ? "attn" : props.current ? "warn" : "todo");
  return (
    <li class={["step-tile", tone(), { current: props.current, "has-lanes": !!props.step.lanes?.length }]} aria-current={props.current ? "step" : undefined}>
      <span class={["step-bar", tone()]} />
      <span class="mono step-file">{props.step.file}</span>
      <span class={["step-state", tone()]}>{label()}</span>
      <Show when={props.step.output}>
        <button type="button" class="linkish small" onClick={() => props.onOpen(props.step.output!)}>{props.step.output}</button>
      </Show>
      <Show when={props.step.lanes?.length} fallback={
        <Show when={props.step.summary.length}>
          <ul class="step-sum">{<For each={props.step.summary.slice(0, 2)}>{(l) => <li><Clamp lines={2} title={l}>{l}</Clamp></li>}</For>}</ul>
        </Show>
      }>
        <ul class="lanes" aria-label="Review lanes">
          <For each={props.step.lanes!} keyed={(l) => l.key}>{(l) => <LaneRow lane={l()} onOpen={props.onOpen} />}</For>
        </ul>
      </Show>
    </li>
  );
}

/** One review lane of a review step: a fresh session per `##` section of verify.md. */
function LaneRow(props: { lane: LaneStatus; onOpen: (f: string) => void }) {
  const l = () => props.lane;
  const tone = () => ({ done: "ok", skipped: "ok", running: "run", failed: "warn", invalid: "attn", waiting: "" } as const)[l().state];
  const label = () => {
    const x = l();
    if (x.state === "running") return "reviewing";
    if (x.state === "waiting") return "waiting";
    if (x.state === "skipped") return "n/a";
    if (x.state === "invalid") return "no verdict";
    return `${(x.verdict ?? x.state).toLowerCase()} ${x.passed}/${x.total}`;
  };
  return (
    <li class="lane" title={[l().note, l().runner ? shortRunner(l().runner!) : null].filter(Boolean).join(" · ") || undefined}>
      <span class={["dot", tone()]} aria-hidden="true" />
      <Show when={l().output} fallback={<span class="lane-name">{l().title}</span>}>
        <button type="button" class="linkish lane-name" onClick={() => props.onOpen(l().output!)}>{l().title}</button>
      </Show>
      <span class={["lane-state", tone()]}>{label()}</span>
    </li>
  );
}

const EVENT_TONE: Record<RunEvent["kind"], string> = {
  text: "text", tool: "tool", "tool-result": "ok", status: "run", error: "attn", usage: "dim", step: "dim", verdict: "ok", secret: "warn",
};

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
    <section class="panel log-panel" aria-labelledby="log-h">
      <div class="panel-head bar">
        <h2 id="log-h">Live</h2>
        <Show when={props.running}><Ping /></Show>
        <span class="muted small">{props.where}</span>
        <span class="grow" />
        <button type="button" class="btn sm ghost" aria-pressed={follow() ? "true" : "false"} onClick={() => setFollow(!follow())}>
          auto-scroll {follow() ? "on" : "off"}
        </button>
      </div>
      <div class="log" role="log" aria-live="polite" aria-relevant="additions" ref={box} onScroll={onScroll} tabindex="0">
        <Show when={props.ready} fallback={<Skeleton lines={4} label="Loading events" />}>
          <For each={props.events} fallback={<p class="muted">No events yet.</p>}>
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
          <Show when={props.running}><div class="log-line"><span class="log-t" /><span class="caret" aria-hidden="true" /></div></Show>
        </Show>
      </div>
    </section>
  );
}

function Checklist(props: { detail: RunDetail }) {
  const items = () => props.detail.checklist;
  const passed = () => props.detail.run.checks?.passed ?? items().filter((c) => c.state === "pass").length;
  const total = () => props.detail.run.checks?.total ?? items().length;
  const latest = () => props.detail.iterations.at(-1)?.n;
  return (
    <section class="panel" aria-labelledby="ver-h">
      <div class="panel-head">
        <h2 id="ver-h">Done when</h2>
        <span class="grow" />
        <span class={["score", passed() === total() && total() ? "ok" : passed() ? "run" : "mute"]}>{passed()}/{total()}</span>
      </div>
      <Show when={props.detail.iterations.length}>
        <div class="iter-chips">
          <For each={props.detail.iterations} keyed={(i) => i.n}>{(i) => <span class={["iter-chip", { on: i().n === latest() }]}>#{i().n} · {i().passed}/{i().total}</span>}</For>
        </div>
      </Show>
      <ul class="checklist">
        <For each={items()} fallback={<li class="muted small">No verification yet.</li>} keyed={(c) => c.text}>
          {(c) => (
            <li class={["check", c().state]}>
              <span class={["check-ic", c().state]} role="img" aria-label={c().state}>{c().state === "pass" ? "✓" : c().state === "fail" ? "–" : ""}</span>
              <span class="check-text">
                <span>{c().text}</span>
                <Show when={c().note && c().state !== "running"}><Clamp lines={2} class="check-note" title={c().note ?? undefined}>{c().note}</Clamp></Show>
              </span>
            </li>
          )}
        </For>
      </ul>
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
        <button type="button" class="btn ghost" onClick={() => props.onClose()}>Cancel</button>
        <button type="submit" form="text-dlg" class={["btn", reject() ? "warn" : "primary"]} disabled={props.busy || !text().trim()}>{props.busy ? "Sending…" : reject() ? "Reject" : "Send"}</button>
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

function FileDialog(props: { runId: string; name: string; onClose: () => void }) {
  const [text, setText] = createSignal<string | null>(null);
  const [err, setErr] = createSignal<string | null>(null);
  createEffect(() => props.name, (name) => {
    const ctl = new AbortController();
    setText(null);
    setErr(null);
    api.runFile(props.runId, name, ctl.signal).then(setText, (e: Error) => { if (e.name !== "AbortError") setErr(e.message); });
    return () => ctl.abort();
  });
  return (
    <Modal wide title={<span class="mono">{props.name}</span>} onClose={props.onClose}>
      <Show when={!err()} fallback={<ErrorNote error={err()!} />}>
        <Show when={text() != null} fallback={<Skeleton lines={4} />}>
          <Show when={props.name.endsWith(".md")} fallback={<pre class="pre">{text()}</pre>}>
            <Markdown text={text()!} />
          </Show>
        </Show>
      </Show>
    </Modal>
  );
}
