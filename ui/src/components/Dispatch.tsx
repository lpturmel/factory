// Dispatch dialog over the board: kind (task / goal loop), what to do (creates the card if new),
// runner override against the project default, host, iterations, budget, and a secret preflight
// with inline "Add and grant". POST preflight, then POST dispatch.
import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js";
import type { DispatchRequest, Effort, HarnessId, PreflightResult, Project, RunSummary, Runner, SecretMeta, TaskKind, TaskStatus } from "../shared/model.ts";
import { EFFORTS, HARNESS_LABELS } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { COLUMNS } from "../data/board.ts";
import { sameRunner, shortRunner, splitWhat } from "../data/format.ts";
import { useToasts } from "./toast.tsx";
import { Icon } from "./icons.tsx";
import { Modal } from "./ui.tsx";

export interface DispatchOpen {
  kind: TaskKind;
  /** Existing card to dispatch; absent for a new one. */
  task?: string;
  /** Column a new card goes to when saved without dispatching. */
  status?: TaskStatus;
}

export function DispatchDialog(props: { project: Project; open: DispatchOpen; onClose: () => void; onDispatched: (run: RunSummary) => void }) {
  const live = useLive();
  const toasts = useToasts();
  const p = () => props.project.slug;
  const settings = () => props.project.settings;
  const [createdSlug, setCreatedSlug] = createSignal<string | null>(null);
  const taskSlug = () => props.open.task ?? createdSlug();
  const task = createMemo(() => (taskSlug() ? live.tasks(p())?.find((t) => t.slug === taskSlug()) : undefined));
  const isNew = () => !props.open.task;

  const [kind, setKind] = createSignal<TaskKind>(untrack(() => props.open.kind));
  const [what, setWhat] = createSignal("");
  const [doneWhen, setDoneWhen] = createSignal("");
  const projectRunner = (): Runner => settings()?.runner ?? { harness: "claude-code", model: "default", effort: "high" };
  const initial = (): Runner => {
    const t = props.open.task ? live.tasks(props.project.slug)?.find((x) => x.slug === props.open.task) : undefined;
    return t?.runner ?? projectRunner();
  };
  // One-time seeds: the dialog starts from these and then belongs to the user (refetches must not reset it).
  const seed = untrack(() => ({ kind: props.open.kind, host: props.project.host, runner: initial() }));
  const [harness, setHarness] = createSignal<HarnessId>(seed.runner.harness);
  const [model, setModel] = createSignal(seed.runner.model);
  const [effort, setEffort] = createSignal<Effort>(seed.runner.effort);
  const [host, setHost] = createSignal(seed.host);
  const [iterTouched, setIterTouched] = createSignal(false);
  const [iters, setIters] = createSignal(0);
  const [budget, setBudget] = createSignal("");
  const [pre, setPre] = createSignal<PreflightResult | null>(null);
  const [preBusy, setPreBusy] = createSignal(false);
  const [preErr, setPreErr] = createSignal<string | null>(null);
  const [vault, setVault] = createSignal<SecretMeta[]>([]);
  const [busy, setBusy] = createSignal<null | "save" | "go">(null);
  const [err, setErr] = createSignal<string | null>(null);

  const harnesses = () => live.state()?.harnesses ?? [];
  const hinfo = () => harnesses().find((h) => h.id === harness());
  const models = () => (hinfo()?.models.length ? hinfo()!.models : ["default"]);
  const efforts = () => (hinfo()?.efforts.length ? hinfo()!.efforts : EFFORTS);
  const runner = (): Runner => ({ harness: harness(), model: model(), effort: effort() });
  const overridden = () => !sameRunner(runner(), projectRunner());
  const defaultIters = () => (kind() === "goal" ? settings()?.goal_max_iterations ?? 8 : settings()?.max_iterations ?? 4);
  const maxIters = () => (iterTouched() ? iters() : defaultIters());

  const pickHarness = (h: HarnessId) => {
    setHarness(h);
    const info = harnesses().find((x) => x.id === h);
    if (info && !info.models.includes(model())) setModel(info.models[0] ?? "default");
    if (info && !info.efforts.includes(effort())) setEffort(info.efforts.includes("high") ? "high" : info.efforts[info.efforts.length - 1] ?? "high");
  };

  onSettled(() => {
    api.secrets().then(setVault, () => { /* grants fall back to adding the project */ });
  });

  // Existing card: preflight on open and whenever kind or runner changes.
  let preSeq = 0;
  async function preflight(slug: string) {
    const mine = ++preSeq;
    setPreBusy(true);
    setPreErr(null);
    try {
      const r = await api.preflight(p(), { task: slug, kind: kind(), runner: runner(), host: host() });
      if (mine === preSeq) setPre(r);
    } catch (e) {
      if (mine === preSeq) setPreErr(errorText(e));
    } finally {
      if (mine === preSeq) setPreBusy(false);
    }
  }
  createEffect(() => [taskSlug(), kind(), harness(), model(), effort(), host()] as const, ([slug]) => {
    if (!slug) return;
    const t = setTimeout(() => void preflight(slug), 250);
    return () => clearTimeout(t);
  });

  /** Creates the card for a new task (once). */
  async function ensureTask(status: TaskStatus): Promise<string | null> {
    if (taskSlug()) return taskSlug();
    const { title, body } = splitWhat(what());
    if (!title) { setErr("Say what to do first."); return null; }
    const checks = doneWhen().split(/\r?\n/).map((l) => l.replace(/^[-*]\s*(\[[ x]\]\s*)?/, "").trim()).filter(Boolean);
    const fullBody = kind() === "goal" && checks.length ? `${body}${body ? "\n\n" : ""}## Done when\n\n${checks.map((c) => `- [ ] ${c}`).join("\n")}\n` : body;
    const end = live.beginWrite(p());
    try {
      const t = await api.createTask(p(), { title, body: fullBody, kind: kind(), status });
      setCreatedSlug(t.slug);
      live.setTasks(p(), [...(live.tasks(p()) ?? []).filter((x) => x.slug !== t.slug), t]);
      return t.slug;
    } finally {
      end();
    }
  }

  async function checkSecrets() {
    setErr(null);
    try { const s = await ensureTask(props.open.status ?? "backlog"); if (s) await preflight(s); } catch (e) { setErr(errorText(e)); }
  }

  async function save() {
    setBusy("save");
    setErr(null);
    try {
      const s = await ensureTask(props.open.status ?? "backlog");
      if (s) { toasts.show(`Added to ${COLUMNS.find((c) => c.key === (props.open.status ?? "backlog"))?.label}`); props.onClose(); }
    } catch (e) { setErr(errorText(e)); } finally { setBusy(null); }
  }

  async function go() {
    setBusy("go");
    setErr(null);
    try {
      const s = await ensureTask(props.open.status === "ideas" ? "backlog" : props.open.status ?? "backlog");
      if (!s) return;
      const b = Number(budget().replace(/[$,\s]/g, ""));
      const req: DispatchRequest = {
        task: s, kind: kind(),
        runner: overridden() || task()?.runner ? runner() : undefined,
        host: host() !== props.project.host ? host() : undefined,
        maxIterations: maxIters(),
        budgetUsd: budget().trim() && Number.isFinite(b) && b > 0 ? b : null,
      };
      const end = live.beginWrite(p());
      let run: RunSummary;
      try { run = await api.dispatch(p(), req); } finally { end(); }
      toasts.show(run.state === "waiting-secrets" ? "Queued: the run starts once the secrets are granted" : kind() === "goal" ? "Goal loop started" : "Task dispatched");
      live.refreshRuns();
      props.onClose();
      props.onDispatched(run);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const missing = () => pre()?.secrets.filter((s) => s.status !== "granted") ?? [];
  const goLabel = () => (missing().length ? "Queue until granted" : kind() === "goal" ? "Start goal loop" : "Dispatch task");
  const footNote = () => {
    if (!taskSlug()) return isNew() ? "Secrets are checked once the card exists." : "";
    if (preBusy()) return "Checking secrets…";
    if (preErr()) return "Secret check failed. You can still dispatch.";
    const n = missing().length;
    if (n) return `Dispatch waits for ${n} missing secret${n === 1 ? "" : "s"} so the run never stops midway.`;
    const total = pre()?.secrets.length ?? 0;
    return total ? `All ${total} secret${total === 1 ? "" : "s"} granted. Ready.` : "No secrets needed. Ready.";
  };

  const hostOptions = () => live.state()?.hosts ?? [];

  return (
    <Modal wide class="dispatch" onClose={props.onClose} title={<>{isNew() ? "New work in " : "Dispatch in "}<span class="accent">{props.project.name}</span></>}
      footer={
        <>
          <span class="foot-note" aria-live="polite">{footNote()}</span>
          <span class="grow" />
          <button type="button" class="btn ghost" onClick={() => props.onClose()}>Cancel</button>
          <Show when={isNew() && !createdSlug()}>
            <button type="button" class="btn" disabled={!!busy()} onClick={() => void save()}>{busy() === "save" ? "Saving…" : `Save to ${COLUMNS.find((c) => c.key === (props.open.status ?? "backlog"))?.label}`}</button>
          </Show>
          <button type="button" class={["btn", missing().length ? "" : "primary"]} disabled={!!busy() || (isNew() && !createdSlug() && !what().trim())} onClick={() => void go()}>
            {busy() === "go" ? "Starting…" : goLabel()}
          </button>
        </>
      }>
      <form class="dispatch-form" onSubmit={(e) => e.preventDefault()}>
        <div class="kind-pick" role="radiogroup" aria-label="Kind">
          <For each={[{ key: "task" as const, label: "Task", desc: "One pass through the steps, then review." }, { key: "goal" as const, label: "Goal loop", desc: "Iterate until every verification check passes." }]}>
            {(k) => (
              <button type="button" role="radio" aria-checked={kind() === k.key ? "true" : "false"} class={["kind-opt", { on: kind() === k.key }]} onClick={() => setKind(k.key)}>
                <span class="kind-opt-t"><Icon name={k.key === "goal" ? "loop" : "play"} size={14} />{k.label}</span>
                <span class="kind-opt-d">{k.desc}</span>
              </button>
            )}
          </For>
        </div>

        <Show when={isNew() && !createdSlug()} fallback={
          <div class="field">
            <span class="field-label">What to do</span>
            <div class="task-box">
              <strong>{task()?.title ?? taskSlug()}</strong>
              <Show when={task()?.body}><p class="muted clamp">{task()!.body}</p></Show>
            </div>
            <span class="hint">From <span class="mono">{task()?.file ?? `.factory/backlog/${taskSlug()}.md`}</span> · the card moves to Doing on dispatch</span>
          </div>
        }>
          <label class="field">
            <span class="field-label">What to do</span>
            <textarea rows="3" value={what()} onInput={(e) => setWhat(e.currentTarget.value)} placeholder="Remote runner over SSH: run jobs on the devbox, stream logs back…" autofocus />
            <span class="hint">The first line is the card title. Saved as <span class="mono">.factory/backlog/&lt;slug&gt;.md</span>.</span>
          </label>
        </Show>

        <fieldset class="box">
          <legend>Runner</legend>
          <div class="grid2">
            <label class="field">
              <span class="field-label">Harness</span>
              <select value={harness()} onChange={(e) => pickHarness(e.currentTarget.value as HarnessId)}>
                <For each={harnesses()}>{(h) => <option value={h.id} selected={harness() === h.id} disabled={!h.installed}>{h.label}{h.id === projectRunner().harness ? " (default)" : ""}{h.installed ? "" : " · not installed"}</option>}</For>
                <Show when={!harnesses().length}><For each={Object.entries(HARNESS_LABELS)}>{([id, label]) => <option value={id}>{label}</option>}</For></Show>
              </select>
            </label>
            <label class="field">
              <span class="field-label">Model</span>
              <select value={model()} onChange={(e) => setModel(e.currentTarget.value)}>
                <For each={models()}>{(m) => <option value={m} selected={model() === m}>{m === "default" ? "default model" : m}{harness() === projectRunner().harness && m === projectRunner().model ? " (default)" : ""}</option>}</For>
              </select>
            </label>
          </div>
          <div class="field">
            <span class="field-label" id="eff-l">Reasoning</span>
            <div class="seg wide" role="radiogroup" aria-labelledby="eff-l">
              <For each={efforts()}>{(e) => <button type="button" role="radio" aria-checked={effort() === e ? "true" : "false"} aria-pressed={effort() === e ? "true" : "false"} onClick={() => setEffort(e)}>{e}</button>}</For>
            </div>
          </div>
          <div class="override-note">
            <Show when={overridden()} fallback={<span class="muted">Using the project default.</span>}>
              <span class="tag warn">Override</span>
              <span class="muted">Project default is {shortRunner(projectRunner())}. Only this dispatch changes.</span>
            </Show>
          </div>
          <label class="field inline">
            <span class="field-label">Run on</span>
            <select value={host()} onChange={(e) => setHost(e.currentTarget.value)}>
              <For each={hostOptions()}>{(h) => <option value={h.name} selected={host() === h.name}>{h.label ?? h.name}{h.kind === "ssh" ? " · ssh" : ""}{h.name === props.project.host ? " (project host)" : ""}</option>}</For>
            </select>
          </label>
        </fieldset>

        <fieldset class={["box", { goal: kind() === "goal" }]}>
          <legend>{kind() === "goal" ? "Done when · factory-verification" : "Limits"}</legend>
          <Show when={kind() === "goal"}>
            <span class="muted small">The loop builds, then verifies against <span class="mono">.factory/verify.md</span> plus these goal checks, until all pass.</span>
            <Show when={!isNew() || createdSlug()} fallback={
              <label class="field">
                <span class="field-label">Goal checks, one per line</span>
                <textarea rows="3" value={doneWhen()} onInput={(e) => setDoneWhen(e.currentTarget.value)} placeholder={"Jobs run on the devbox through ssh\nLogs stream back within 1 s"} />
              </label>
            }>
              <ul class="checks-preview">
                <For each={task()?.doneWhen ?? []} fallback={<li class="muted">No “## Done when” section on this card: only verify.md is checked.</li>}>
                  {(c) => <li><span aria-hidden="true">☐</span>{c}</li>}
                </For>
              </ul>
            </Show>
          </Show>
          <div class="row wrap">
            <label class="field inline">
              <span class="field-label">Max iterations</span>
              <input type="number" min="1" max="50" class="num-input" value={maxIters()} onInput={(e) => { setIterTouched(true); setIters(Math.max(1, Number(e.currentTarget.value) || 1)); }} />
            </label>
            <label class="field inline">
              <span class="field-label">Stop at</span>
              <input type="text" inputmode="decimal" class="num-input" placeholder="$ none" value={budget()} onInput={(e) => setBudget(e.currentTarget.value)} />
            </label>
          </div>
        </fieldset>

        <section class="box preflight" aria-labelledby="pre-h">
          <div class="row">
            <h3 id="pre-h">Secret preflight</h3>
            <span class="muted small">read from the task, steps and project{settings()?.preflight === "agent" ? ", plus a read-only agent pass" : ""}</span>
            <span class="grow" />
            <Show when={taskSlug()} fallback={<button type="button" class="btn sm" disabled={!what().trim()} onClick={() => void checkSecrets()}>Check secrets</button>}>
              <button type="button" class="icon-btn sm" aria-label="Check again" title="Check again" disabled={preBusy()} onClick={() => void preflight(taskSlug()!)}><Icon name="refresh" class={preBusy() ? "spin" : ""} /></button>
            </Show>
          </div>
          <Show when={preErr()}><p class="attn-text small">{preErr()}</p></Show>
          <Show when={pre()} fallback={<Show when={taskSlug() && preBusy()}><span class="skel" style={{ width: "60%" }} /></Show>}>
            <For each={pre()!.secrets} fallback={<p class="muted small">No secrets declared.</p>} keyed={(s) => s.name}>
              {(s) => <SecretRow project={props.project} name={s().name} why={s().why} status={s().status} vault={vault()} onGranted={() => { void api.secrets().then(setVault, () => {}); if (taskSlug()) void preflight(taskSlug()!); }} />}
            </For>
            <Show when={pre()!.note}><p class="muted small">{pre()!.note}</p></Show>
          </Show>
        </section>

        <Show when={err()}><p class="attn-text" role="alert">{err()}</p></Show>
      </form>
    </Modal>
  );
}

function SecretRow(props: { project: Project; name: string; why: string; status: "granted" | "missing" | "ungranted"; vault: SecretMeta[]; onGranted: () => void }) {
  const toasts = useToasts();
  const [openRow, setOpenRow] = createSignal(false);
  const [value, setValue] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const meta = () => props.vault.find((v) => v.name === props.name);
  const scope = () => { const g = meta()?.grants ?? []; return g.includes("*") ? "all projects" : g.join(", "); };

  async function grant() {
    setBusy(true);
    try {
      const m = meta();
      const grants = [...new Set([...(m?.grants ?? []), props.project.slug])];
      if (m) await api.patchSecret(props.name, { grants, ...(value() ? { value: value() } : {}) });
      else await api.addSecret({ name: props.name, value: value(), grants });
      setValue("");
      setOpenRow(false);
      toasts.show(`${props.name} granted to ${props.project.name}`);
      props.onGranted();
    } catch (e) {
      toasts.error(`Couldn't grant ${props.name}: ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const needsValue = () => props.status === "missing" && !meta()?.hasValue;
  return (
    <div class="secret-row">
      <div class="row">
        <span class={["dot", props.status === "granted" ? "ok" : "warn"]} aria-hidden="true" />
        <span class="mono">{props.name}</span>
        <span class="muted small ellipsis">{props.why}</span>
        <span class="grow" />
        <Show when={props.status === "granted"} fallback={
          <button type="button" class="btn sm warn" aria-expanded={openRow() ? "true" : "false"} onClick={() => setOpenRow(!openRow())}>
            {props.status === "ungranted" ? "Grant" : "Add and grant"}
          </button>
        }>
          <span class="ok-text small">{scope() || "granted"}</span>
        </Show>
      </div>
      <Show when={openRow()}>
        <div class="row grant-inline" role="group" aria-label={`Grant ${props.name}`}>
          <Show when={needsValue() || props.status === "missing"}>
            <label class="grow">
              <span class="sr-only">Value for {props.name}</span>
              <input type="password" autocomplete="off" spellcheck={false} placeholder={meta()?.hasValue ? "Keep the stored value" : "Paste the value"} value={value()}
                onInput={(e) => setValue(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (!needsValue() || value()) void grant(); } }} />
            </label>
          </Show>
          <Show when={props.status === "ungranted"}><span class="muted small grow">Stored already, not granted to {props.project.name}.</span></Show>
          <button type="button" class="btn sm warn" disabled={busy() || (needsValue() && !value())} onClick={() => void grant()}>{busy() ? "Granting…" : `Grant to ${props.project.name}`}</button>
        </div>
      </Show>
    </div>
  );
}
