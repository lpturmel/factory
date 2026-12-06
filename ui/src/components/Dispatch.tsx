// Dispatch dialog over the board: task or goal loop, what to do (creates the card if new), runner
// tiles against the project default, model, effort bars, host, iterations, budget, and a secret
// preflight with inline grants. POST preflight, then POST dispatch. A new card can instead be saved as
// Recurring: it gets a schedule and the scheduler dispatches it when it falls due.
import "../styles/dispatch.css";
import { For, Show, createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js";
import type { DispatchRequest, Effort, HarnessId, HarnessInfo, PreflightResult, Project, RunSummary, Runner, SecretMeta, TaskKind, TaskStatus } from "../shared/model.ts";
import { EFFORTS, HARNESS_IDS, HARNESS_LABELS } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { COLUMNS } from "../data/board.ts";
import { resetLabel, sameRunner, shortRunner, splitWhat } from "../data/format.ts";
import { meterTone, tightestWindow } from "../data/track.ts";
import { useToasts } from "./toast.tsx";
import { HarnessLogo, Icon } from "./icons.tsx";
import { Clamp, Modal, RunnerMeta, Segmented } from "./ui.tsx";
import { SchedulePickerFields, createSchedulePicker } from "./SchedulePicker.tsx";
import { DictateButton } from "./Dictate.tsx";
import { describeCron } from "../shared/cron.ts";

export interface DispatchOpen {
  kind: TaskKind;
  /** Existing card to dispatch; absent for a new one. */
  task?: string;
  /** Column a new card goes to when saved without dispatching. */
  status?: TaskStatus;
  /** Start a new card in Recurring mode (saved with a schedule instead of dispatched). */
  recurring?: boolean;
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
  let whatEl: HTMLTextAreaElement | undefined;
  let doneEl: HTMLTextAreaElement | undefined;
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
  /** The selected harness's tightest plan limit ("Weekly 81% used · resets Thu 09:00"); null when its usage is unavailable. */
  const limit = createMemo(() => {
    const u = live.usage()?.harnesses.find((h) => h.harness === harness());
    const w = u?.available ? tightestWindow(u.windows) : null;
    if (!w) return null;
    const reset = resetLabel(w.resetsAt, live.now()) || w.detail || "";
    return { text: `${w.label} ${Math.round(w.usedPercent!)}% used${reset ? ` · ${reset}` : ""}`, hot: meterTone(w.usedPercent) === "ember" };
  });
  const [host, setHost] = createSignal(seed.host);
  const [iterTouched, setIterTouched] = createSignal(false);
  const [iters, setIters] = createSignal(0);
  const [budget, setBudget] = createSignal("");
  const [pre, setPre] = createSignal<PreflightResult | null>(null);
  const [preBusy, setPreBusy] = createSignal(false);
  const [preErr, setPreErr] = createSignal<string | null>(null);
  const [vault, setVault] = createSignal<SecretMeta[]>([]);
  const [granting, setGranting] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<null | "save" | "go" | "schedule">(null);
  const [repeat, setRepeat] = createSignal<"once" | "recurring">(untrack(() => (props.open.recurring ? "recurring" : "once")));
  const picker = createSchedulePicker();
  const [err, setErr] = createSignal<string | null>(null);

  const harnesses = (): HarnessInfo[] => {
    const list = live.state()?.harnesses ?? [];
    return list.length ? list : HARNESS_IDS.map((id) => ({ id, label: HARNESS_LABELS[id], models: ["default"], efforts: EFFORTS, installed: true }));
  };
  const hinfo = () => harnesses().find((h) => h.id === harness());
  const models = () => (hinfo()?.models.length ? hinfo()!.models : ["default"]);
  const efforts = () => (hinfo()?.efforts.length ? hinfo()!.efforts : EFFORTS);
  const runner = (): Runner => ({ harness: harness(), model: model(), effort: effort() });
  const overridden = () => !sameRunner(runner(), projectRunner());
  const defaultIters = () => (kind() === "goal" ? settings()?.goal_max_iterations ?? 8 : settings()?.max_iterations ?? 4);
  const maxIters = () => (iterTouched() ? iters() : defaultIters());
  const colLabel = (s: TaskStatus) => COLUMNS.find((c) => c.key === s)?.label ?? s;
  const creating = () => isNew() && !createdSlug();
  /** Recurring applies to a new card only; an existing card's sheet edits its schedule. */
  const recurring = () => isNew() && repeat() === "recurring";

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
      if (s) { toasts.show(`Added to ${colLabel(props.open.status ?? "backlog")}`); props.onClose(); }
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

  /** Creates the card, then gives it a schedule (switched on). The scheduler dispatches it when due. */
  async function schedule() {
    setBusy("schedule");
    setErr(null);
    try {
      const s = await ensureTask(props.open.status ?? "backlog");
      if (!s) return;
      const cron = picker.cron();
      const end = live.beginWrite(p());
      try {
        await api.patchTask(p(), s, { schedule: { cron, enabled: true }, ...(overridden() ? { runner: runner() } : {}) });
      } finally { end(); }
      toasts.show(`Scheduled: ${describeCron(cron)}`);
      props.onClose();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const missing = () => pre()?.secrets.filter((s) => s.status !== "granted") ?? [];
  const grantItem = () => (granting() ? missing().find((s) => s.name === granting()) : undefined);
  const goLabel = () => (missing().length ? "Queue until granted" : "Dispatch");
  const checksCount = () => (task()?.doneWhen.length ?? doneWhen().split(/\r?\n/).filter((l) => l.trim()).length);
  const preNote = () => {
    if (!taskSlug()) return isNew() ? "checked once the card exists" : "";
    if (preBusy()) return "checking…";
    if (preErr()) return "check failed · you can still dispatch";
    const n = missing().length;
    if (n) return `waits for ${n} key${n === 1 ? "" : "s"} so the run never stops midway`;
    return pre()?.secrets.length ? "all granted" : "no keys needed";
  };
  const summary = () => (recurring() ? [
    kind(),
    picker.cron() ? describeCron(picker.cron()) : "no schedule yet",
    shortRunner(runner()),
  ] : [
    kind() === "goal" ? `goal · max ${maxIters()} loops` : `task · max ${maxIters()} iterations`,
    shortRunner(runner()),
    host() !== props.project.host ? (live.state()?.hosts.find((h) => h.name === host())?.label ?? host()) : null,
    budget().trim() ? `stop at ${budget().trim().startsWith("$") ? budget().trim() : `$${budget().trim()}`}` : null,
  ]).filter(Boolean).join(" · ");
  const hostOptions = () => live.state()?.hosts ?? [];
  const path = () => (taskSlug() ? task()?.file ?? `.factory/backlog/${taskSlug()}.md` : ".factory/backlog/ · new card");
  const refreshVault = () => { void api.secrets().then(setVault, () => {}); if (taskSlug()) void preflight(taskSlug()!); };

  return (
    <Modal class="dp" onClose={props.onClose} sub={path()}
      title={task()?.title ?? (isNew() ? `New work in ${props.project.name}` : taskSlug() ?? "")}
      footer={
        <>
          <span class="dp-summary" aria-live="polite">{summary()}</span>
          <button type="button" class="btn text" onClick={() => props.onClose()}>Cancel</button>
          <Show when={recurring()} fallback={
            <>
              <Show when={creating()}>
                <button type="button" class="btn" disabled={!!busy()} onClick={() => void save()}>{busy() === "save" ? "Saving…" : `Save to ${colLabel(props.open.status ?? "backlog")}`}</button>
              </Show>
              <button type="button" class="btn primary" disabled={!!busy() || (creating() && !what().trim())} onClick={() => void go()}>
                {busy() === "go" ? "Starting…" : goLabel()}<Icon name="arrow" size={14} stroke={1.8} />
              </button>
            </>
          }>
            <button type="button" class="btn primary" disabled={!!busy() || !picker.cron() || (creating() && !what().trim())} onClick={() => void schedule()}>
              <Icon name="clock" size={14} />{busy() === "schedule" ? "Scheduling…" : "Schedule"}
            </button>
          </Show>
        </>
      }>
      <form class="dp-form" onSubmit={(e) => e.preventDefault()}>
        <div class="dp-modes" role="group" aria-label="Mode">
          <button type="button" class={["dp-mode", "task", { on: kind() === "task" }]} aria-pressed={kind() === "task" ? "true" : "false"} onClick={() => setKind("task")}>
            <svg class="dp-diag" width="120" height="28" viewBox="0 0 120 28" aria-hidden="true">
              <line class="ln" x1="10" y1="14" x2="110" y2="14" stroke-width="2" />
              <circle class="nd" cx="10" cy="14" r="5" /><circle class="nd" cx="43" cy="14" r="5" /><circle class="nd" cx="77" cy="14" r="5" /><circle class="nd" cx="110" cy="14" r="5" />
            </svg>
            <span class="dp-mode-t"><span>Task</span><span class="meta">one pass</span></span>
          </button>
          <button type="button" class={["dp-mode", "goal", { on: kind() === "goal" }]} aria-pressed={kind() === "goal" ? "true" : "false"} onClick={() => setKind("goal")}>
            <svg class="dp-diag" width="120" height="28" viewBox="0 0 120 28" aria-hidden="true">
              <path class="arc" d="M77 14 C 70 0, 50 0, 43 14" fill="none" stroke-width="1.5" stroke-dasharray="3 3" />
              <line class="ln" x1="10" y1="18" x2="110" y2="18" stroke-width="2" />
              <circle class="nd" cx="10" cy="18" r="5" /><circle class="nd iris" cx="43" cy="18" r="5" /><circle class="nd iris" cx="77" cy="18" r="5" /><circle class="nd" cx="110" cy="18" r="5" />
            </svg>
            <span class="dp-mode-t"><span>Goal loop</span><span class="meta">{checksCount() ? `until ${checksCount()} check${checksCount() === 1 ? "" : "s"} pass` : "until verify.md passes"}</span></span>
          </button>
        </div>

        <Show when={isNew() && !createdSlug()} fallback={
          <Show when={task()?.body}>
            <Clamp lines={3} class="dp-body">{task()!.body}</Clamp>
          </Show>
        }>
          <div class="field">
            <div class="field-head">
              <label class="field-label" for="dp-what">What to do</label>
              <DictateButton target={() => whatEl} what="what to do" />
            </div>
            <textarea id="dp-what" ref={whatEl} rows="3" value={what()} onInput={(e) => setWhat(e.currentTarget.value)} placeholder="Remote runner over SSH: run jobs on the devbox, stream logs back…" autofocus />
            <span class="hint">The first line is the card title. Saved as <span class="mono">.factory/backlog/&lt;slug&gt;.md</span>.</span>
          </div>
        </Show>

        {/* New cards only. Stays up after "Check keys" creates the card, so the picked schedule is not lost. */}
        <Show when={isNew()}>
          <section class="dp-sec" aria-labelledby="dp-repeat">
            <div class="row wrap">
              <span class="label grow" id="dp-repeat">Repeat</span>
              <Segmented label="Run once or on a schedule" value={repeat()} options={[{ key: "once", label: "Once" }, { key: "recurring", label: "Recurring" }]}
                onChange={setRepeat} />
            </div>
            <Show when={repeat() === "recurring"} fallback={<p class="meta">Runs when you dispatch it, or waits in {colLabel(props.open.status ?? "backlog")}.</p>}>
              <SchedulePickerFields picker={picker} />
            </Show>
          </section>
        </Show>

        <Show when={kind() === "goal"}>
          <div class="dp-sec">
            <div class="field-head">
              <span class="label">Done when · factory-verification</span>
              <Show when={isNew() && !createdSlug()}><DictateButton target={() => doneEl} what="goal checks" /></Show>
            </div>
            <Show when={!isNew() || createdSlug()} fallback={
              <label class="field">
                <span class="sr-only">Goal checks, one per line</span>
                <textarea ref={doneEl} rows="3" value={doneWhen()} onInput={(e) => setDoneWhen(e.currentTarget.value)} placeholder={"Goal checks, one per line\nJobs run on the devbox through ssh"} />
              </label>
            }>
              <ul class="dp-checks">
                <For each={task()?.doneWhen ?? []} fallback={<li class="ash">No “## Done when” on this card: only verify.md is checked.</li>}>
                  {(c) => <li><span class="dp-pip" aria-hidden="true" />{c}</li>}
                </For>
              </ul>
            </Show>
          </div>
        </Show>

        <div class="dp-sec">
          <span class="label" id="dp-runner">Runner</span>
          <div class="dp-harness" role="group" aria-labelledby="dp-runner">
            <For each={harnesses()} keyed={(h) => h.id}>
              {(h) => (
                <button type="button" class={["dp-h", { on: harness() === h().id }]} aria-pressed={harness() === h().id ? "true" : "false"} disabled={!h().installed}
                  title={h().installed ? undefined : `${h().label} is not installed`} onClick={() => pickHarness(h().id)}>
                  <span class="dp-h-k"><HarnessLogo harness={h().id} size={20} label={false} /></span>
                  <span class="dp-h-t">
                    <span class="ellipsis">{h().label}</span>
                    <span class="meta ellipsis">{!h().installed ? "not installed" : harness() === h().id ? model() : h().id === projectRunner().harness ? projectRunner().model : h().models[0] ?? "default"}</span>
                  </span>
                </button>
              )}
            </For>
          </div>
          <Show when={limit()}>
            <p class={["meta", "dp-limit", { "t-ember": limit()!.hot }]} title="The selected harness's most-used plan limit">{limit()!.text}</p>
          </Show>
          <div class={recurring() ? undefined : "dp-grid"}>
            <label class="field">
              <span class="field-label">Model</span>
              <select value={model()} onChange={(e) => setModel(e.currentTarget.value)}>
                <For each={models()}>{(m) => <option value={m} selected={model() === m}>{m === "default" ? "default model" : m}{harness() === projectRunner().harness && m === projectRunner().model ? " (default)" : ""}</option>}</For>
              </select>
            </label>
            <Show when={!recurring()}>
              <label class="field">
                <span class="field-label">Run on</span>
                <select value={host()} onChange={(e) => setHost(e.currentTarget.value)}>
                  <For each={hostOptions()}>{(h) => <option value={h.name} selected={host() === h.name}>{h.label ?? h.name}{h.kind === "ssh" ? " · ssh" : ""}{h.name === props.project.host ? " (project host)" : ""}</option>}</For>
                </select>
              </label>
            </Show>
          </div>
          <div class="dp-effort-row">
            <span class="meta dp-effort-l" id="dp-eff">effort</span>
            <div class="dp-effort" role="group" aria-labelledby="dp-eff">
              <For each={efforts()}>
                {(e, i) => (
                  <button type="button" aria-label={e} aria-pressed={effort() === e ? "true" : "false"} onClick={() => setEffort(e)}
                    class={{ on: effort() === e }}>
                    <span class={["dp-bar", { lit: i() <= efforts().indexOf(effort()) }]} style={{ height: `${6 + i() * 3}px` }} />
                    <span class="dp-eff-n">{e}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
          <p class="meta">
            <Show when={overridden()} fallback={<>project default · <RunnerMeta runner={projectRunner()} size={12} /></>}>
              override · project default is {shortRunner(projectRunner())}; {recurring() ? "saved on the card for every scheduled run" : "only this dispatch changes"}
            </Show>
          </p>
          <Show when={!recurring()} fallback={<p class="hint">Scheduled runs use the project's host, iteration and budget defaults.</p>}>
          <div class="dp-grid">
            <label class="field">
              <span class="field-label">Max iterations</span>
              <input type="number" min="1" max="50" class="mono" value={maxIters()} onInput={(e) => { setIterTouched(true); setIters(Math.max(1, Number(e.currentTarget.value) || 1)); }} />
            </label>
            <label class="field">
              <span class="field-label">Stop at</span>
              <input type="text" inputmode="decimal" class="mono" placeholder="$ none" value={budget()} onInput={(e) => setBudget(e.currentTarget.value)} />
            </label>
          </div>
          </Show>
        </div>

        <section class="dp-sec" aria-labelledby="dp-keys">
          <div class="row">
            <span class="label grow" id="dp-keys">Keys · preflight</span>
            <Show when={taskSlug()} fallback={<button type="button" class="btn sm" disabled={!what().trim()} onClick={() => void checkSecrets()}>Check keys</button>}>
              <button type="button" class="icon-btn xs" aria-label="Check keys again" title="Check keys again" disabled={preBusy()} onClick={() => void preflight(taskSlug()!)}><Icon name="sync" size={14} /></button>
            </Show>
          </div>
          <Show when={pre()?.secrets.length}>
            <div class="dp-chips">
              <For each={pre()!.secrets} keyed={(s) => s.name}>
                {(s) => (
                  <Show when={s().status !== "granted"} fallback={
                    <span class="chip dp-chip" title={s().why}><span class="t-lime" aria-hidden="true">✓</span>{s().name}</span>
                  }>
                    <button type="button" class="chip ember dp-chip" title={s().why} aria-expanded={granting() === s().name ? "true" : "false"}
                      onClick={() => setGranting(granting() === s().name ? null : s().name)}>+ grant {s().name}</button>
                  </Show>
                )}
              </For>
            </div>
          </Show>
          <Show when={grantItem()}>
            <GrantRow project={props.project} name={grantItem()!.name} why={grantItem()!.why} status={grantItem()!.status as "missing" | "ungranted"} vault={vault()}
              onGranted={() => { setGranting(null); refreshVault(); }} />
          </Show>
          <p class="meta" aria-live="polite">{preNote()}<Show when={pre()?.note}> · {pre()!.note}</Show>{settings()?.preflight === "agent" ? " · plus a read-only agent pass" : ""}</p>
          <Show when={preErr()}><p class="small t-rose">{preErr()}</p></Show>
        </section>

        <Show when={err()}><p class="small t-rose" role="alert">{err()}</p></Show>
      </form>
    </Modal>
  );
}

function GrantRow(props: { project: Project; name: string; why: string; status: "missing" | "ungranted"; vault: SecretMeta[]; onGranted: () => void }) {
  const toasts = useToasts();
  const [value, setValue] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const meta = () => props.vault.find((v) => v.name === props.name);

  async function grant() {
    setBusy(true);
    try {
      const m = meta();
      const grants = [...new Set([...(m?.grants ?? []), props.project.slug])];
      if (m) await api.patchSecret(props.name, { grants, ...(value() ? { value: value() } : {}) });
      else await api.addSecret({ name: props.name, value: value(), grants });
      setValue("");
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
    <div class="dp-grant" role="group" aria-label={`Grant ${props.name}`}>
      <span class="meta">{props.why}</span>
      <div class="row wrap">
        <Show when={props.status === "missing"} fallback={<span class="small quiet grow">Stored already, not granted to {props.project.name}.</span>}>
          <label class="grow dp-grant-in">
            <span class="sr-only">Value for {props.name}</span>
            <input type="password" class="input mono" autocomplete="off" spellcheck={false} placeholder={meta()?.hasValue ? "Keep the stored value" : "Paste the value"} value={value()}
              onInput={(e) => setValue(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (!needsValue() || value()) void grant(); } }} />
          </label>
        </Show>
        <button type="button" class="btn approve" disabled={busy() || (needsValue() && !value())} onClick={() => void grant()}>{busy() ? "Granting…" : `Grant · ${props.project.name}`}</button>
      </div>
    </div>
  );
}
