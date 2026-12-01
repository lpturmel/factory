// A project's pipeline: the markdown step files in .factory/steps/, run in file order, plus
// verify.md, checks.md and project.md. Edit here (PUT files) or in your editor.
import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import { useParams } from "@solidjs/router";
import type { Step } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { shortRunner, slugify } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Empty, ErrorNote, PageHeader, Skeleton } from "../components/ui.tsx";

const EXTRA = [
  { rel: "verify.md", what: "the goal-loop checklist" },
  { rel: "checks.md", what: "check commands" },
  { rel: "project.md", what: "runner, merge, iterations" },
];

const NEW_STEP = (role: string) => `---\nkind: agent\nrole: ${role}\nrunner: inherit\nwrites: ${role}.md\n---\n\nWhat this step does, in plain words. The agent reads this as its instructions.\n`;

export default function Pipeline() {
  const params = useParams();
  const live = useLive();
  const toasts = useToasts();
  const p = () => params.project ?? "";
  const project = () => live.project(p());
  const steps = () => live.steps(p());
  const [sel, setSel] = createSignal<string | null>(null);
  const [saved, setSaved] = createSignal<string | null>(null);
  const [draft, setDraft] = createSignal("");
  const [loadErr, setLoadErr] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const dirty = () => saved() != null && draft() !== saved();

  createEffect(p, (slug) => { if (slug) void live.loadSteps(slug); setSel(null); });
  const selected = createMemo(() => sel() ?? (steps()?.length ? `steps/${steps()![0].file}` : null));

  createEffect(() => [p(), selected()] as const, ([slug, rel]) => {
    if (!rel) return;
    const ctl = new AbortController();
    setSaved(null);
    setLoadErr(null);
    api.file(slug, rel, ctl.signal).then((t) => { setSaved(t); setDraft(t); }, (e: Error) => { if (e.name !== "AbortError") setLoadErr(e.message); });
    return () => ctl.abort();
  });

  const pick = (rel: string) => {
    if (rel === selected()) return;
    if (dirty() && !confirm("Discard your unsaved changes?")) return;
    setSel(rel);
  };

  async function save() {
    const rel = selected();
    if (!rel || !dirty() || saving()) return;
    setSaving(true);
    try {
      await api.saveFile(p(), rel, draft());
      setSaved(draft());
      void live.loadSteps(p());
      if (rel === "project.md") live.refreshState();
      toasts.show(`Saved .factory/${rel}`);
    } catch (e) {
      toasts.error(`Couldn't save: ${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function addStep() {
    const name = prompt("Name of the new step (e.g. docs, security-review):");
    if (!name?.trim()) return;
    const role = slugify(name);
    const nums = (steps() ?? []).map((s) => Number(/^(\d+)-/.exec(s.file)?.[1] ?? 0));
    const n = String(Math.max(0, ...nums) + 1).padStart(2, "0");
    const rel = `steps/${n}-${role}.md`;
    try {
      await api.saveFile(p(), rel, NEW_STEP(role));
      await live.loadSteps(p());
      setSel(rel);
      toasts.show(`Added .factory/${rel}`);
    } catch (e) {
      toasts.error(`Couldn't add the step: ${errorText(e)}`);
    }
  }

  onSettled(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void save(); } };
    const onLeave = (e: BeforeUnloadEvent) => { if (dirty()) e.preventDefault(); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeunload", onLeave);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("beforeunload", onLeave); };
  });

  const desc = (s: Step) => [s.role, s.writes ? `writes ${s.writes}` : null, s.runner !== "inherit" ? shortRunner(s.runner) : null, s.when !== "always" ? `${s.when} only` : null].filter(Boolean).join(" · ");
  const stepName = (file: string | null) => file?.replace(/^steps\//, "") ?? "";

  return (
    <Show when={project()} fallback={<Show when={live.settled()} fallback={<div class="page"><Skeleton lines={4} /></div>}><div class="page"><Empty icon="pipeline" title={`No project “${p()}”`}>Pick a project in the sidebar.</Empty></div></Show>}>
      <div class="page">
        <PageHeader
          crumbs={<><a href={href(`/p/${encodeURIComponent(p())}`)}>{project()!.name}</a><span aria-hidden="true">/</span><span>Pipeline</span></>}
          title={<>{project()!.name} · Pipeline</>}
          sub={<span>Steps run in file order. Each is a markdown file in <span class="mono">.factory/steps/</span>; edit here or in your editor.</span>}>
          <button type="button" class="btn" onClick={() => void addStep()}><Icon name="plus" size={15} />Add step</button>
        </PageHeader>

        <div class="pipe-grid">
          <ol class="step-list">
            <Show when={steps()} fallback={<li><Skeleton lines={5} label="Loading steps" /></li>}>
              <For each={steps()} fallback={<li class="muted">No steps yet. Add one.</li>} keyed={(s) => s.file}>
                {(s, i) => (
                  <li>
                    <button type="button" class={["step-item", { on: selected() === `steps/${s().file}` }]} aria-current={selected() === `steps/${s().file}` ? "true" : undefined} onClick={() => pick(`steps/${s().file}`)}>
                      <span class="step-num">{i() + 1}</span>
                      <span class="step-item-text">
                        <span class="mono step-item-file">{s().file}</span>
                        <span class="muted small">{desc(s())}</span>
                      </span>
                      <span class={["tag", s().kind === "human" ? "warn" : s().kind === "script" ? "ok" : "run"]}>{s().kind}</span>
                    </button>
                    <Show when={s().on_fail}><span class="loop-note">↺ on fail, back to {s().on_fail}</span></Show>
                  </li>
                )}
              </For>
            </Show>
            <li class="extra-files">
              <span class="muted small">Outside <span class="mono">steps/</span>:</span>
              <For each={EXTRA}>
                {(x) => <button type="button" class={["linkish mono", { on: selected() === x.rel }]} title={x.what} onClick={() => pick(x.rel)}>{x.rel}</button>}
              </For>
            </li>
          </ol>

          <section class="editor" aria-label="Step file">
            <div class="editor-head">
              <span class="mono">.factory/{selected() ?? ""}</span>
              <span class="grow" />
              <span class={["save-state", dirty() ? "warn" : "ok"]} aria-live="polite">{saving() ? "saving…" : saved() == null ? "" : dirty() ? "unsaved" : "saved"}</span>
              <Show when={dirty()}><button type="button" class="btn sm ghost" onClick={() => setDraft(saved() ?? "")}>Revert</button></Show>
              <button type="button" class="btn sm primary" disabled={!dirty() || saving()} onClick={() => void save()}>Save</button>
            </div>
            <Show when={!loadErr()} fallback={<div class="editor-pad"><ErrorNote error={loadErr()!} /></div>}>
              <Show when={saved() != null} fallback={<div class="editor-pad"><Skeleton lines={8} /></div>}>
                <label class="sr-only" for="step-src">Contents of {stepName(selected())}</label>
                <textarea id="step-src" class="code" spellcheck={false} value={draft()} onInput={(e) => setDraft(e.currentTarget.value)} />
              </Show>
            </Show>
            <p class="editor-foot faint small">Front matter: <span class="mono">kind</span> (agent | script | human), <span class="mono">role</span>, <span class="mono">runner</span> (inherit or harness/model/effort), <span class="mono">writes</span>, <span class="mono">verdict</span>, <span class="mono">on_fail</span>, <span class="mono">skill</span>, <span class="mono">secrets</span>, <span class="mono">when</span>. ⌘/Ctrl+S saves.</p>
          </section>
        </div>
      </div>
    </Show>
  );
}
