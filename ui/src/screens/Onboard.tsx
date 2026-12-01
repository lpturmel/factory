// Add a project: host + folder, what inspection found, merge and default runner, and the files
// onboarding writes into the repo (only a .factory/ folder of markdown).
import { For, Show, createMemo, createSignal } from "solid-js";
import { useNavigate } from "@solidjs/router";
import type { BacklogSource, Effort, HarnessId, InspectResult, ProjectSettings } from "../shared/model.ts";
import { DEFAULT_BACKLOG_LABEL, EFFORTS, HARNESS_IDS, HARNESS_LABELS } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { canSubmit, isCurrent, type Inspected } from "../data/onboard.ts";
import { href } from "../data/mode.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { PageHeader } from "../components/ui.tsx";

const DEFAULT_WRITES = [".factory/project.md", ".factory/verify.md", ".factory/checks.md", ".factory/steps/", ".factory/backlog/"];
const NOTES: Record<string, string> = {
  "project.md": "runner, merge, iterations", "verify.md": "done-when checklist", "checks.md": "commands to run", "backlog/": "your tasks as .md",
  ".gitignore": "ignores worktrees/ and run/", "04-review.md": "fresh review against verify.md",
};

/** ".factory/steps/01-intake.md" list → indented tree rows, in first-seen order. */
export function fileTree(paths: string[]): { name: string; depth: number; dir: boolean; note: string }[] {
  const rows = new Map<string, { name: string; depth: number; dir: boolean; note: string }>();
  for (const raw of paths) {
    const parts = raw.replace(/\/$/, "").split("/");
    const isDir = raw.endsWith("/");
    parts.forEach((part, i) => {
      const key = parts.slice(0, i + 1).join("/");
      const dir = i < parts.length - 1 || isDir;
      if (!rows.has(key)) rows.set(key, { name: dir ? `${part}/` : part, depth: i, dir, note: NOTES[dir ? `${part}/` : part] ?? (key.includes("steps/") && !dir ? "from template" : "") });
    });
  }
  return [...rows.values()];
}

export default function Onboard() {
  const live = useLive();
  const toasts = useToasts();
  const navigate = useNavigate();
  const hosts = () => live.state()?.hosts ?? [];
  const harnesses = () => live.state()?.harnesses ?? [];
  const [host, setHost] = createSignal("local");
  const [path, setPath] = createSignal("");
  const [name, setName] = createSignal("");
  const [inspected, setInspected] = createSignal<Inspected | null>(null);
  const ins = (): InspectResult | null => inspected()?.result ?? null;
  const [inspecting, setInspecting] = createSignal(false);
  const [inspectErr, setInspectErr] = createSignal<string | null>(null);
  const [merge, setMerge] = createSignal<ProjectSettings["merge"]>("pr");
  const [base, setBase] = createSignal("");
  const [h, setH] = createSignal<HarnessId>("claude-code");
  const [model, setModel] = createSignal("");
  const [effort, setEffort] = createSignal<Effort>("high");
  const [checks, setChecks] = createSignal<string | null>(null);
  const [backlog, setBacklog] = createSignal<BacklogSource>("local");
  const [label, setLabel] = createSignal(DEFAULT_BACKLOG_LABEL);
  /** GitHub issues need a GitHub remote; before inspection we don't know yet, so allow the choice. */
  const canGithub = () => !ins() || !!ins()!.repo;
  const chosenBacklog = (): BacklogSource => (backlog() === "github" && canGithub() ? "github" : "local");
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const [addingHost, setAddingHost] = createSignal(false);

  const models = () => harnesses().find((x) => x.id === h())?.models ?? ["default"];
  const efforts = () => harnesses().find((x) => x.id === h())?.efforts ?? EFFORTS;
  const chosenModel = () => (models().includes(model()) ? model() : models()[0] ?? "default");
  const tree = createMemo(() => fileTree(ins()?.willWrite.length ? ins()!.willWrite : DEFAULT_WRITES));
  const ready = () => canSubmit(inspected(), host(), path());

  let seq = 0;
  async function inspect(raw?: string) {
    const p = (raw ?? path()).trim();
    if (!p) return;
    const hostName = host();
    const mine = ++seq;
    setInspecting(true);
    setInspectErr(null);
    try {
      const r = await api.inspect(hostName, p);
      if (mine !== seq) return;
      setInspected({ host: hostName, path: p, result: r });
      if (!name().trim()) setName(r.suggestedName);
      if (!base().trim() && r.defaultBranch) setBase(r.defaultBranch);
      if (checks() == null) setChecks(r.suggestedChecks.join("\n"));
    } catch (e) {
      if (mine === seq) setInspectErr(errorText(e));
    } finally {
      if (mine === seq) setInspecting(false);
    }
  }

  async function submit(e: Event) {
    e.preventDefault();
    if (!ready()) { await inspect(); if (!ready()) return; }
    setBusy(true);
    setErr(null);
    try {
      const proj = await api.onboard({
        host: host(), path: path().trim(), name: name().trim() || undefined,
        settings: {
          merge: merge(), base_branch: base().trim() || ins()?.defaultBranch || "main", runner: { harness: h(), model: chosenModel(), effort: effort() },
          backlog: chosenBacklog(), ...(chosenBacklog() === "github" ? { backlog_label: label().trim() || DEFAULT_BACKLOG_LABEL } : {}),
        },
        checks: (checks() ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
      });
      live.refreshState();
      toasts.show(chosenBacklog() === "github" ? `Added ${proj.name}. Its “${label().trim() || DEFAULT_BACKLOG_LABEL}” issues are syncing to the board.` : `Added ${proj.name}. Review its steps.`);
      navigate(href(`/p/${encodeURIComponent(proj.slug)}/pipeline`));
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  }

  const found = () => {
    const r = ins();
    if (!r) return [];
    const out: { ok: boolean; text: string }[] = [];
    out.push(r.exists ? { ok: true, text: `folder found on ${hosts().find((x) => x.name === r.host)?.label ?? r.host}` } : { ok: false, text: "folder not found" });
    if (r.exists) out.push(r.isGitRepo ? { ok: true, text: `git repo${r.defaultBranch ? `, default branch ${r.defaultBranch}` : ""}${r.repo ? `, remote github.com/${r.repo}` : ", no GitHub remote"}` } : { ok: false, text: "not a git repo" });
    if (r.suggestedChecks.length) out.push({ ok: true, text: `found check commands: ${r.suggestedChecks.join(", ")}` });
    const hs = HARNESS_IDS.filter((x) => r.harnesses[x] !== undefined);
    if (hs.length) {
      const yes = hs.filter((x) => r.harnesses[x]).map((x) => HARNESS_LABELS[x]);
      const no = hs.filter((x) => !r.harnesses[x]).map((x) => HARNESS_LABELS[x]);
      out.push({ ok: yes.length > 0, text: `${yes.length ? `${yes.join(", ")} on PATH` : "no harness found"}${no.length ? ` · ${no.join(", ")} not found on this host` : ""}` });
    }
    if (r.hasFactoryFolder) out.push({ ok: true, text: "already has a .factory/ folder: existing files are kept" });
    return out;
  };

  return (
    <div class="page">
      <PageHeader title="Add a project" sub={<span>The factory's skills and agents stay in the factory. The project only gets a <span class="mono">.factory/</span> folder of markdown.</span>} />
      <div class="onboard-grid">
        <form class="stack" onSubmit={submit}>
          <fieldset class="box card-box">
            <legend>1 · Where it lives</legend>
            <div class="host-pick" role="radiogroup" aria-label="Host">
              <For each={hosts()}>
                {(x) => (
                  <button type="button" role="radio" aria-checked={host() === x.name ? "true" : "false"} class={["kind-opt", { on: host() === x.name }]} onClick={() => { setHost(x.name); setInspected(null); }}>
                    <span class="kind-opt-t"><span class={["dot", x.status === "ok" ? "ok" : x.status === "unreachable" ? "attn" : "mute"]} aria-hidden="true" />{x.kind === "local" ? (x.label ?? "This Mac") : `${x.label ?? x.name} · ssh`}</span>
                    <span class="kind-opt-d">{x.kind === "local" ? "a local folder" : "harnesses run there"}</span>
                  </button>
                )}
              </For>
              <button type="button" class="kind-opt dashed" aria-expanded={addingHost() ? "true" : "false"} onClick={() => setAddingHost(!addingHost())}>
                <span class="kind-opt-t"><Icon name="plus" size={14} />Add a host</span>
                <span class="kind-opt-d">ssh target + runner check</span>
              </button>
            </div>
            <Show when={addingHost()}><AddHost onAdded={(n) => { setHost(n); setAddingHost(false); setInspected(null); }} /></Show>
            <label class="field">
              <span class="field-label">Folder</span>
              <span class="row">
                <input type="text" class="mono grow" placeholder="~/dev/api-server" value={path()} spellcheck={false} autocomplete="off"
                  onInput={(e) => setPath(e.currentTarget.value)} onChange={(e) => void inspect(e.currentTarget.value)} />
                <button type="button" class="btn" disabled={!path().trim() || inspecting()} onClick={() => void inspect()}>{inspecting() ? "Inspecting…" : "Inspect"}</button>
              </span>
            </label>
            <Show when={inspectErr()}><p class="attn-text small" role="alert">{inspectErr()}</p></Show>
            <Show when={ins()}>
              <ul class="found" aria-live="polite">
                <For each={found()}>{(f) => <li><span class={f.ok ? "ok-text" : "attn-text"} aria-hidden="true">{f.ok ? "✓" : "✕"}</span>{f.text}</li>}</For>
                <For each={ins()!.problems}>{(pr) => <li class="attn-text"><Icon name="alert" size={14} />{pr}</li>}</For>
              </ul>
            </Show>
            <label class="field">
              <span class="field-label">Name</span>
              <input type="text" value={name()} placeholder={ins()?.suggestedName ?? "api-server"} onInput={(e) => setName(e.currentTarget.value)} />
            </label>
          </fieldset>

          <fieldset class="box card-box">
            <legend>2 · Backlog and merge</legend>
            <div class="grid2">
              <label class="field">
                <span class="field-label">Merge</span>
                <select value={merge()} onChange={(e) => setMerge(e.currentTarget.value as ProjectSettings["merge"])}>
                  <option value="pr">Pull request, I approve</option>
                  <option value="pr-auto">Pull request, auto-merge when green</option>
                  <option value="pr-merge">Pull request, merged by the factory when the run passes</option>
                  <option value="local">Local fast-forward</option>
                </select>
              </label>
              <label class="field">
                <span class="field-label">Base branch</span>
                <input type="text" class="mono" value={base()} placeholder={ins()?.defaultBranch ?? "main"} onInput={(e) => setBase(e.currentTarget.value)} />
              </label>
            </div>
            <div class="field">
              <span class="field-label" id="backlog-h">Backlog</span>
              <div class="host-pick" role="radiogroup" aria-labelledby="backlog-h">
                <button type="button" role="radio" aria-checked={chosenBacklog() === "local" ? "true" : "false"} class={["kind-opt", { on: chosenBacklog() === "local" }]} onClick={() => setBacklog("local")}>
                  <span class="kind-opt-t"><Icon name="file" size={14} />Local files</span>
                  <span class="kind-opt-d">one markdown file per card</span>
                </button>
                <button type="button" role="radio" aria-checked={chosenBacklog() === "github" ? "true" : "false"} class={["kind-opt", { on: chosenBacklog() === "github" }]}
                  disabled={!canGithub()} title={canGithub() ? undefined : "This repo has no GitHub remote"} onClick={() => setBacklog("github")}>
                  <span class="kind-opt-t"><Icon name="github" size={14} />GitHub issues</span>
                  <span class="kind-opt-d">{canGithub() ? (ins()?.repo ? `issues of ${ins()!.repo}, synced every minute` : "synced every minute") : "needs a GitHub remote"}</span>
                </button>
              </div>
            </div>
            <Show when={chosenBacklog() === "github"} fallback={
              <p class="muted small">Cards live in <span class="mono">.factory/backlog/</span>. GitHub issues can still come in through the Inbox (“Make a task”).</p>
            }>
              <label class="field">
                <span class="field-label">Issue label</span>
                <input type="text" class="mono" value={label()} placeholder={DEFAULT_BACKLOG_LABEL} maxlength={50} spellcheck={false} onInput={(e) => setLabel(e.currentTarget.value)} />
              </label>
              <p class="muted small">Open issues with this label become cards in Backlog. Cards you add here open an issue with the label. Closing an issue moves its card to Done, and a card that finishes closes its issue. The label is created if the repo doesn't have it.</p>
            </Show>
            <label class="field">
              <span class="field-label">Check commands, one per line (written to checks.md)</span>
              <textarea rows="3" class="mono" value={checks() ?? ""} placeholder="npm test" onInput={(e) => setChecks(e.currentTarget.value)} />
            </label>
          </fieldset>

          <fieldset class="box card-box">
            <legend>3 · Default runner</legend>
            <div class="grid3">
              <label class="field">
                <span class="field-label">Harness</span>
                <select value={h()} onChange={(e) => setH(e.currentTarget.value as HarnessId)}>
                  <For each={harnesses()}>{(x) => <option value={x.id} selected={h() === x.id}>{x.label}{ins() && ins()!.harnesses[x.id] === false ? " · not on this host" : ""}</option>}</For>
                </select>
              </label>
              <label class="field">
                <span class="field-label">Model</span>
                <select value={chosenModel()} onChange={(e) => setModel(e.currentTarget.value)}>
                  <For each={models()}>{(m) => <option value={m} selected={chosenModel() === m}>{m === "default" ? "default model" : m}</option>}</For>
                </select>
              </label>
              <label class="field">
                <span class="field-label">Reasoning</span>
                <select value={efforts().includes(effort()) ? effort() : "high"} onChange={(e) => setEffort(e.currentTarget.value as Effort)}>
                  <For each={efforts()}>{(x) => <option value={x} selected={effort() === x}>{x}</option>}</For>
                </select>
              </label>
            </div>
            <p class="muted small">Every dispatch can override this. Steps can pin their own runner in front matter.</p>
          </fieldset>

          <Show when={err()}><p class="attn-text" role="alert">{err()}</p></Show>
          <div class="row end">
            <a class="btn ghost" href={href("/")}>Cancel</a>
            <button type="submit" class="btn primary" disabled={busy() || !path().trim() || (isCurrent(inspected(), host(), path()) && inspected()!.result.problems.length > 0)}>
              {busy() ? "Adding…" : "Add project and review steps"}
            </button>
          </div>
        </form>

        <aside class="box tree-box" aria-labelledby="tree-h">
          <h2 id="tree-h">Writes into the repo</h2>
          <ul class="tree">
            <For each={tree()}>
              {(t) => <li style={{ "padding-left": `${t.depth * 16}px` }} class={{ root: t.depth === 0 }}><span class="mono">{t.name}</span><span class="grow" /><span class="faint small">{t.note}</span></li>}
            </For>
          </ul>
          <p class="faint small">Updating the factory never touches these files. Run state lives in the factory's own data folder, not in the repo.</p>
        </aside>
      </div>
    </div>
  );
}

function AddHost(props: { onAdded: (name: string) => void }) {
  const live = useLive();
  const toasts = useToasts();
  const [name, setName] = createSignal("");
  const [ssh, setSsh] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  async function add() {
    setBusy(true);
    try {
      const h = await api.addHost({ name: name().trim(), kind: "ssh", ssh: ssh().trim(), label: name().trim() });
      try { await api.checkHost(h.name); } catch { /* the host shows as unknown until checked */ }
      live.refreshState();
      toasts.show(`Added host ${h.name}`);
      props.onAdded(h.name);
    } catch (e2) {
      toasts.error(`Couldn't add the host: ${errorText(e2)}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class="row wrap add-host" role="group" aria-label="New host">
      <label class="field"><span class="field-label">Name</span><input type="text" value={name()} placeholder="devbox" onInput={(e) => setName(e.currentTarget.value)} /></label>
      <label class="field grow"><span class="field-label">SSH target</span><input type="text" class="mono" value={ssh()} placeholder="me@devbox" onInput={(e) => setSsh(e.currentTarget.value)} /></label>
      <button type="button" class="btn" disabled={busy() || !name().trim() || !ssh().trim()} onClick={() => void add()}>{busy() ? "Checking…" : "Add and check"}</button>
    </div>
  );
}
