// Add a project: where (host + folder), check (what inspection found), write (the .factory/ folder of
// markdown onboarding puts in the repo), with merge, backlog source and the default runner.
import "../styles/onboard.css";
import { For, Show, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigate } from "@solidjs/router";
import type { BacklogSource, Effort, HarnessId, InspectResult, ProjectSettings } from "../shared/model.ts";
import { DEFAULT_BACKLOG_LABEL, EFFORTS, HARNESS_IDS } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { canSubmit, isCurrent, type Inspected } from "../data/onboard.ts";
import { href } from "../data/mode.ts";
import { useToasts } from "../components/toast.tsx";
import { HarnessLogo, Icon } from "../components/icons.tsx";
import { ErrorNote, PageHead } from "../components/ui.tsx";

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

/** Tree rows with box-drawing prefixes: "├─ ", "│  └─ ". */
function treeLines(rows: ReturnType<typeof fileTree>): { prefix: string; name: string; note: string }[] {
  return rows.map((r, i) => {
    if (r.depth === 0) return { prefix: "", name: r.name, note: r.note };
    const lastAt = (d: number, from: number) => { for (let j = from + 1; j < rows.length; j++) { if (rows[j].depth < d) return true; if (rows[j].depth === d) return false; } return true; };
    let prefix = "";
    for (let d = 1; d < r.depth; d++) {
      let k = i; while (k >= 0 && rows[k].depth !== d) k--;
      prefix += k >= 0 && !lastAt(d, k) ? "│  " : "   ";
    }
    prefix += lastAt(r.depth, i) ? "└─ " : "├─ ";
    return { prefix, name: r.name, note: r.note };
  });
}

type Found = { g: "✓" | "+" | "✕"; tone: "lime" | "quiet" | "rose"; v: JSX.Element; k: string };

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
  const tree = createMemo(() => treeLines(fileTree(ins()?.willWrite.length ? ins()!.willWrite : DEFAULT_WRITES)));
  const ready = () => canSubmit(inspected(), host(), path());
  const current = () => isCurrent(inspected(), host(), path());
  const blocked = () => current() && inspected()!.result.problems.length > 0;

  // where → check → write: the progress strip follows the form.
  const stage = (): 0 | 1 | 2 => (busy() || ready() ? 2 : current() || inspecting() ? 1 : 0);
  const segTone = (i: number) => (i < stage() ? "done" : i === stage() ? (i === 1 && blocked() ? "fail" : "now") : "todo");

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

  const found = (): Found[] => {
    const r = ins();
    if (!r) return [];
    const out: Found[] = [];
    const where = hosts().find((x) => x.name === r.host)?.label ?? r.host;
    if (!r.exists) return [{ g: "✕", tone: "rose", v: "folder not found", k: `on ${where}` }];
    out.push(r.isGitRepo ? { g: "✓", tone: "lime", v: "git repo", k: r.defaultBranch ? `branch ${r.defaultBranch}` : "no default branch" } : { g: "✕", tone: "rose", v: "not a git repo", k: where });
    if (r.isGitRepo) out.push(r.repo ? { g: "✓", tone: "lime", v: r.repo, k: "github remote" } : { g: "+", tone: "quiet", v: "no GitHub remote", k: "local merges only" });
    const hs = HARNESS_IDS.filter((x) => r.harnesses[x] !== undefined);
    if (hs.length) {
      const yes = hs.filter((x) => r.harnesses[x]);
      out.push(yes.length ? { g: "✓", tone: "lime", v: <span class="runner-meta">{yes.map((x) => <HarnessLogo harness={x} size={14} />)}</span>, k: "harnesses" } : { g: "✕", tone: "rose", v: "no harness", k: "on this host" });
    }
    if (r.suggestedChecks.length) out.push({ g: "✓", tone: "lime", v: r.suggestedChecks.join(", "), k: "checks found" });
    out.push(r.hasFactoryFolder ? { g: "✓", tone: "lime", v: ".factory/", k: "kept as is" } : { g: "+", tone: "quiet", v: "no .factory/", k: "will create" });
    return out;
  };

  const addLabel = () => (busy() ? "Adding…" : `Add ${name().trim() || ins()?.suggestedName || "project"}`);

  return (
    <div class="page ob">
      <PageHead title="Add project" />

      <ol class="ob-steps" aria-label="Progress">
        <For each={["where", "check", "write"]}>
          {(s, i) => <li class={["ob-stepseg", segTone(i())]} aria-current={i() === stage() ? "step" : undefined}><span class="ob-bar" />{s}</li>}
        </For>
      </ol>

      <form class="ob-form" onSubmit={submit}>
        <div class="ob-where">
          <div class="seg-ctl lg" role="group" aria-label="Host">
            <For each={hosts()}>
              {(x) => (
                <button type="button" aria-pressed={host() === x.name ? "true" : "false"} title={x.status === "unreachable" ? "unreachable" : x.kind === "ssh" ? `ssh ${x.ssh ?? ""}` : undefined}
                  onClick={() => { setHost(x.name); setInspected(null); }}>
                  <Show when={x.status === "unreachable"}><span class="dot rose" aria-hidden="true" /></Show>
                  {x.kind === "local" ? (x.label ?? "this Mac") : (x.label ?? x.name)}
                </button>
              )}
            </For>
            <button type="button" aria-label="Add a host" aria-expanded={addingHost() ? "true" : "false"} onClick={() => setAddingHost(!addingHost())}><Icon name="plus" size={13} /></button>
          </div>
          <label class="field ob-folder">
            <span class="field-label">Folder</span>
            <span class="row">
              <input type="text" class="mono grow ob-path" placeholder="~/code/notes-app" value={path()} spellcheck={false} autocomplete="off"
                onInput={(e) => setPath(e.currentTarget.value)} onChange={(e) => void inspect(e.currentTarget.value)} />
              <button type="button" class="btn" disabled={!path().trim() || inspecting()} onClick={() => void inspect()}>{inspecting() ? "Checking…" : "Check"}</button>
            </span>
          </label>
        </div>
        <Show when={addingHost()}><AddHost onAdded={(n) => { setHost(n); setAddingHost(false); setInspected(null); }} /></Show>
        <Show when={inspectErr()}><ErrorNote error={inspectErr()!} /></Show>

        <Show when={ins()}>
          <section class="ob-found" aria-label="What we found" aria-live="polite">
            <For each={found()}>
              {(f) => (
                <div class="ob-tile">
                  <span class={["ob-g", f.tone === "lime" ? "t-lime" : f.tone === "rose" ? "t-rose" : "quiet"]} aria-hidden="true">{f.g}</span>
                  <span class="ob-tv"><span class="ob-v">{f.v}</span><span class="meta">{f.k}</span></span>
                </div>
              )}
            </For>
          </section>
          <For each={ins()!.problems}>{(pr) => <ErrorNote error={pr} />}</For>
        </Show>

        <div class="ob-grid">
          <label class="field">
            <span class="field-label">Name</span>
            <input type="text" value={name()} placeholder={ins()?.suggestedName ?? "notes-app"} onInput={(e) => setName(e.currentTarget.value)} />
          </label>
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

        <div class="ob-two">
          <fieldset class="ob-src">
            <legend class="label">Cards come from</legend>
            <label class={["ob-radio", { on: chosenBacklog() === "local" }]}>
              <input type="radio" name="ob-src" checked={chosenBacklog() === "local"} onChange={() => setBacklog("local")} />
              <span class="grow">Markdown files</span><span class="meta">backlog/*.md</span>
            </label>
            <label class={["ob-radio", { on: chosenBacklog() === "github", off: !canGithub() }]} title={canGithub() ? undefined : "This repo has no GitHub remote"}>
              <input type="radio" name="ob-src" checked={chosenBacklog() === "github"} disabled={!canGithub()} onChange={() => setBacklog("github")} />
              <span class="grow">GitHub issues</span><span class="meta">{canGithub() ? `label: ${label().trim() || DEFAULT_BACKLOG_LABEL}` : "needs a GitHub remote"}</span>
            </label>
            <Show when={chosenBacklog() === "github"} fallback={
              <p class="hint">Cards live in <span class="mono">.factory/backlog/</span>. GitHub issues can still come in through the Inbox (“Make a card”).</p>
            }>
              <label class="field">
                <span class="field-label">Issue label</span>
                <input type="text" class="mono" value={label()} placeholder={DEFAULT_BACKLOG_LABEL} maxlength={50} spellcheck={false} onInput={(e) => setLabel(e.currentTarget.value)} />
              </label>
              <p class="hint">Open issues with this label become cards in Backlog{ins()?.repo ? ` (${ins()!.repo}, synced every minute)` : ""}. Cards you add open an issue with the label. Closing an issue moves its card to Done, and a card that finishes closes its issue. The label is created if missing.</p>
            </Show>
          </fieldset>
          <section class="ob-write" aria-labelledby="ob-write-h">
            <span class="label" id="ob-write-h">Will write</span>
            <pre class="ob-tree"><For each={tree()}>{(t) => <span class="ob-tl"><span class="dim">{t.prefix}</span><span class="quiet">{t.name}</span><Show when={t.note}><span class="ob-note">  {t.note}</span></Show>{"\n"}</span>}</For></pre>
            <p class="hint">Updating the factory never touches these files. Run state lives in the factory's own data folder.</p>
          </section>
        </div>

        <div class="ob-two">
          <label class="field ob-checks">
            <span class="field-label">Check commands · checks.md</span>
            <textarea rows="3" class="mono" value={checks() ?? ""} placeholder="bun test" onInput={(e) => setChecks(e.currentTarget.value)} />
          </label>
          <div class="ob-runner" role="group" aria-label="Default runner">
            <label class="field">
              <span class="field-label">Runner</span>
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
              <span class="field-label">Effort</span>
              <select value={efforts().includes(effort()) ? effort() : "high"} onChange={(e) => setEffort(e.currentTarget.value as Effort)}>
                <For each={efforts()}>{(x) => <option value={x} selected={effort() === x}>{x}</option>}</For>
              </select>
            </label>
          </div>
        </div>

        <Show when={err()}><ErrorNote error={err()!} /></Show>
        <div class="row wrap">
          <button type="submit" class="btn primary lg" disabled={busy() || !path().trim() || blocked()}>{addLabel()}</button>
          <a class="btn text lg" href={href("/")}>Cancel</a>
        </div>
      </form>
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
    <div class="ob-host" role="group" aria-label="New host">
      <label class="field"><span class="field-label">Host name</span><input type="text" value={name()} placeholder="devbox" onInput={(e) => setName(e.currentTarget.value)} /></label>
      <label class="field grow"><span class="field-label">SSH target</span><input type="text" class="mono" value={ssh()} placeholder="me@devbox" onInput={(e) => setSsh(e.currentTarget.value)} /></label>
      <button type="button" class="btn" disabled={busy() || !name().trim() || !ssh().trim()} onClick={() => void add()}>{busy() ? "Checking…" : "Add and check"}</button>
    </div>
  );
}
