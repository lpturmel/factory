// A project's pipeline: the markdown step files in .factory/steps/, run in file order, as a numbered
// rail, plus verify.md, checks.md and project.md. Edit here (PUT files) or in your editor.
import "../styles/pipeline.css";
import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useParams } from "@solidjs/router";
import type { Step } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { slugify } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Empty, ErrorNote, PageHead, RunnerMeta, Skeleton } from "../components/ui.tsx";

const EXTRA = [
  { rel: "verify.md", what: "the goal-loop checklist" },
  { rel: "checks.md", what: "check commands" },
  { rel: "project.md", what: "runner, merge, iterations" },
];

const NEW_STEP = (role: string) => `---\nkind: agent\nrole: ${role}\nrunner: inherit\nwrites: ${role}.md\n---\n\nWhat this step does, in plain words. The agent reads this as its instructions.\n`;

/** Review lanes: one per `##` section of verify.md. */
const laneNames = (verify: string): string[] => [...verify.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1].toLowerCase());
const isReview = (s: Step) => /review/i.test(s.role) || /review/i.test(s.name);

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
  const [lanes, setLanes] = createSignal<string[]>([]);
  const dirty = () => saved() != null && draft() !== saved();

  createEffect(p, (slug) => { if (slug) void live.loadSteps(slug); setSel(null); });
  const selected = createMemo(() => sel() ?? (steps()?.length ? `steps/${steps()![0].file}` : null));
  const selStep = createMemo(() => steps()?.find((s) => `steps/${s.file}` === selected()));

  createEffect(() => [p(), selected()] as const, ([slug, rel]) => {
    if (!rel) return;
    const ctl = new AbortController();
    setSaved(null);
    setLoadErr(null);
    api.file(slug, rel, ctl.signal).then((t) => { setSaved(t); setDraft(t); }, (e: Error) => { if (e.name !== "AbortError") setLoadErr(e.message); });
    return () => ctl.abort();
  });

  // Lane chips under review steps come from verify.md's sections; reloaded when it is saved.
  const [laneGen, setLaneGen] = createSignal(0);
  createEffect(() => [p(), laneGen()] as const, ([slug]) => {
    if (!slug) return;
    const ctl = new AbortController();
    api.file(slug, "verify.md", ctl.signal).then((t) => setLanes(laneNames(t)), () => setLanes([]));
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
      if (rel === "verify.md") setLaneGen(laneGen() + 1);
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

  // The first on_fail loop: from the step that fails back to its target, drawn as a dashed iris bracket.
  const loop = createMemo(() => {
    const list = steps() ?? [];
    for (let i = 0; i < list.length; i++) {
      const t = list[i].on_fail;
      if (!t) continue;
      const j = list.findIndex((s) => s.file === t || s.file.replace(/\.md$/, "") === t.replace(/\.md$/, ""));
      if (j >= 0 && j < i) return { from: j, to: i };
    }
    return null;
  });
  const loopPart = (i: number) => {
    const l = loop();
    if (!l || i < l.from || i > l.to) return null;
    return i === l.from ? "start" : i === l.to ? "end" : "mid";
  };

  const meta = (s: Step) => [s.kind === "human" ? "you" : s.kind, s.writes ? `writes ${s.writes}` : null, s.on_fail ? `fail → ${s.on_fail.replace(/^\d+-/, "").replace(/\.md$/, "")}` : null, s.when !== "always" ? `${s.when} only` : null].filter(Boolean).join(" · ");
  const glyph = (s: Step) => (s.kind === "human" ? "H" : s.kind === "script" ? "S" : "A");
  const fileName = () => selected() ?? "";

  const front = createMemo(() => {
    const s = selStep();
    if (!s) return [];
    const rows: { k: string; v: JSX.Element; tone?: "iris" | "ember" | "rose" }[] = [
      { k: "kind", v: s.kind, tone: s.kind === "human" ? "ember" : undefined },
      { k: "role", v: s.role || "—" },
      { k: "runner", v: s.runner === "inherit" ? "inherit" : <RunnerMeta runner={s.runner} size={12} /> },
    ];
    if (s.writes) rows.push({ k: "writes", v: s.writes });
    if (s.verdict.length) rows.push({ k: "verdict", v: s.verdict.join(" · ") });
    if (s.on_fail) rows.push({ k: "on_fail", v: s.on_fail, tone: "iris" });
    if (s.skills.length) rows.push({ k: "skill", v: s.skills.join(", ") });
    if (s.secrets.length) rows.push({ k: "secrets", v: s.secrets.join(", ") });
    if (s.when !== "always") rows.push({ k: "when", v: s.when });
    if (s.timeout_minutes) rows.push({ k: "timeout", v: `${s.timeout_minutes}m` });
    return rows;
  });

  return (
    <Show when={project()} fallback={<Show when={live.settled()} fallback={<div class="page"><Skeleton lines={4} /></div>}><div class="page"><Empty icon="pipeline" title={`No project “${p()}”`}>Pick a project in the sidebar.</Empty></div></Show>}>
      <div class="page">
        <PageHead title="Pipeline" eyebrow={<><a href={href(`/p/${encodeURIComponent(p())}`)}>{project()!.name}</a> / .factory/steps</>} />

        <div class="pl-wrap">
          <div class="pl-side">
            <ol class="pl-rail" aria-label="Steps">
              <Show when={steps()} fallback={<li><Skeleton lines={5} label="Loading steps" /></li>}>
                <For each={steps()} fallback={<li class="ash small">No steps yet. Add one.</li>} keyed={(s) => s.file}>
                  {(s, i) => (
                    <li class={["pl-step", loopPart(i()) ? `loop-${loopPart(i())}` : null]}>
                      <Show when={loopPart(i()) === "start"}><span class="pl-fail" aria-hidden="true">fail</span></Show>
                      <button type="button" class={["pl-item", { on: selected() === `steps/${s().file}` }]} aria-current={selected() === `steps/${s().file}` ? "true" : undefined}
                        onClick={() => pick(`steps/${s().file}`)}>
                        <span class={["pl-dot", s().kind, { on: selected() === `steps/${s().file}` }]} title={s().kind}>{glyph(s())}</span>
                        <span class="pl-text">
                          <span class="pl-name">{s().name}</span>
                          <span class={["meta", { "t-rose": !!s().error }]}>{s().error ? `broken · ${s().error}` : meta(s())}</span>
                        </span>
                        <span class="meta dim">{String(i() + 1).padStart(2, "0")}</span>
                      </button>
                      <Show when={isReview(s()) && lanes().length}>
                        <span class="pl-lanes" aria-label="Review lanes">
                          <For each={lanes()}>{(l) => <span class="chip outline sm">{l}</span>}</For>
                        </span>
                      </Show>
                    </li>
                  )}
                </For>
              </Show>
              <li><button type="button" class="btn" onClick={() => void addStep()}><Icon name="plus" size={13} />step</button></li>
            </ol>
            <div class="pl-extra">
              <span class="label">Outside steps/</span>
              <div class="row wrap">
                <For each={EXTRA}>
                  {(x) => <button type="button" class={["chip outline", { on: selected() === x.rel }]} title={x.what} onClick={() => pick(x.rel)}>{x.rel}</button>}
                </For>
              </div>
            </div>
          </div>

          <section class="panel pl-editor" aria-label="Step file">
            <div class="pl-head">
              <span class="pl-path">.factory/{fileName()}</span>
              <span class={["meta", { "t-ember": dirty() }]} aria-live="polite">{saving() ? "saving…" : saved() == null ? "" : dirty() ? "unsaved" : "saved"}</span>
              <Show when={dirty()}><button type="button" class="btn text sm" onClick={() => setDraft(saved() ?? "")}>Revert</button></Show>
              <button type="button" class="btn primary sm" disabled={!dirty() || saving()} onClick={() => void save()}>Save</button>
            </div>
            <Show when={front().length}>
              <div class="pl-front">
                <For each={front()}>{(f) => <span class="pl-tile"><span class="pl-k">{f.k}</span><span class={["pl-v", f.tone ? `t-${f.tone}` : null]}>{f.v}</span></span>}</For>
              </div>
            </Show>
            <Show when={selStep()?.error}><ErrorNote error={`This step file is broken: ${selStep()!.error}`} /></Show>
            <Show when={!loadErr()} fallback={<ErrorNote error={loadErr()!} />}>
              <Show when={saved() != null} fallback={<Skeleton lines={8} />}>
                <label class="field">
                  <span class="field-label">{selStep() ? "Instruction" : fileName()}</span>
                  <textarea class="pl-code" rows="16" spellcheck={false} value={draft()} onInput={(e) => setDraft(e.currentTarget.value)} />
                </label>
              </Show>
            </Show>
            <p class="meta pl-foot">Front matter: kind (agent | script | human), role, runner (inherit or harness/model/effort), writes, verdict, on_fail, skill, secrets, when. ⌘/Ctrl+S saves.</p>
          </section>
        </div>
      </div>
    </Show>
  );
}
