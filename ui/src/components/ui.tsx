// Shared Quiet Machine primitives: state track, ring, ping, chips, inspector sheet, modal, markdown,
// tabs, empty/loading/error states. Class names live in styles/app.css.
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import DOMPurify from "dompurify";
import type { HarnessId, RunState, Runner } from "../shared/model.ts";
import { RUN_STATE, ago, harnessClass, harnessLabel, markdownHtml, shortRunner } from "../data/format.ts";
import { type TrackTone, ringDash } from "../data/track.ts";
import { useLive } from "../data/store.tsx";
import { HarnessLogo, Icon, type IconName } from "./icons.tsx";

// ---------- state shapes ----------

const TONE_WORD: Record<TrackTone, string> = { done: "done", live: "running", needs: "needs you", goal: "goal loop", paused: "paused", fail: "failed", todo: "to do" };

/** The 4-segment state track. */
export function Track(props: { segs: TrackTone[]; label?: string; thick?: boolean; class?: string }) {
  const label = () => props.label ?? props.segs.map((s) => TONE_WORD[s]).join(", ");
  return (
    <span class={["track", props.class, { thick: props.thick }]} role="img" aria-label={label()}>
      <For each={props.segs} keyed={false}>{(s) => <span class={["seg", s()]} />}</For>
    </span>
  );
}

/**
 * A progress ring: `share` 0..1. `children` sits in the middle. `radius` overrides the default (size - stroke) / 2.
 * Tone "harness" draws in the enclosing harness's colours (track and fill; see HarnessTile).
 */
export function Ring(props: { share: number; size?: number; stroke?: number; radius?: number; tone?: "lime" | "ember" | "bone" | "quiet" | "harness"; soft?: boolean; label?: string; class?: string; children?: JSX.Element }) {
  const size = () => props.size ?? 16;
  const sw = () => props.stroke ?? 2;
  const r = () => props.radius ?? (size() - sw()) / 2;
  const c = () => size() / 2;
  return (
    <span class={["ring", props.tone && props.tone !== "quiet" ? props.tone : null, props.class, { soft: props.soft }]} style={{ width: `${size()}px`, height: `${size()}px` }}
      role={props.label ? "img" : undefined} aria-label={props.label} aria-hidden={props.label ? undefined : "true"}>
      <svg width={size()} height={size()} viewBox={`0 0 ${size()} ${size()}`} aria-hidden="true">
        <circle class="ring-bg" cx={c()} cy={c()} r={r()} fill="none" stroke-width={sw()} />
        <Show when={props.share > 0}>
          <circle class="ring-fg" cx={c()} cy={c()} r={r()} fill="none" stroke-width={sw()} stroke-linecap="round"
            stroke-dasharray={ringDash(props.share, r())} transform={`rotate(-90 ${c()} ${c()})`} />
        </Show>
      </svg>
      {props.children}
    </span>
  );
}

/** The needs-you ping: the only thing that pulls the eye. */
export const Ping = (props: { label?: string }) => (
  <span class="ping" role={props.label ? "img" : undefined} aria-label={props.label} aria-hidden={props.label ? undefined : "true"} />
);

export const Dot = (props: { tone?: "lime" | "ember" | "iris" | "rose"; breathe?: boolean; label?: string; class?: string }) => (
  <span class={["dot", props.tone, props.class, { breathe: props.breathe }]} role={props.label ? "img" : undefined} aria-label={props.label} aria-hidden={props.label ? undefined : "true"} />
);

export type ChipTone = "iris" | "ember" | "lime" | "rose" | "outline";
export const Chip = (props: { tone?: ChipTone; sm?: boolean; title?: string; children: JSX.Element }) => (
  <span class={["chip", props.tone, { sm: props.sm }]} title={props.title}>{props.children}</span>
);

/**
 * A harness's tinted tile with its logo inside: the one way a harness is shown on its own. sm 20px (sidebar
 * meters), md 22px (board cards), lg 44px (Usage). An unknown harness gets neutral chip colours and glyph.
 */
const TILE_LOGO = { sm: 12, md: 12, lg: 24 } as const;
export const HarnessTile = (props: { harness: HarnessId | string; size?: "sm" | "md" | "lg"; class?: string }) => (
  <span class={["harness-tile", harnessClass(props.harness), props.size === "md" ? null : props.size ?? null, props.class]}
    role="img" aria-label={harnessLabel(props.harness as HarnessId)} title={harnessLabel(props.harness as HarnessId)}>
    <HarnessLogo harness={props.harness as HarnessId} size={TILE_LOGO[props.size ?? "md"]} label={false} />
  </span>
);

export type PillTone = "lime" | "ember" | "iris" | "rose" | "outline";
/** A 32px status pill: "Running · 41m", "↻ Loop 3 of 8", the Runs counters. `mark` adds a leading dot (or a hollow ring for outline). */
export const Pill = (props: { tone?: PillTone; mark?: "dot" | "breathe" | "ping" | "ring"; title?: string; class?: string; children: JSX.Element }) => (
  <span class={["pill", props.tone, props.class]} title={props.title}>
    <Show when={props.mark === "ring"}><span class="ring-dot" aria-hidden="true" /></Show>
    <Show when={props.mark === "ping"}><span class="ping" aria-hidden="true" /></Show>
    <Show when={props.mark === "dot" || props.mark === "breathe"}><span class={["dot", props.tone === "outline" ? null : props.tone, { breathe: props.mark === "breathe" }]} aria-hidden="true" /></Show>
    {props.children}
  </span>
);

/** Runner line: harness logo, then " · model · effort"; the default model is left out ("<logo> · high"). */
export const RunnerMeta = (props: { runner: Runner; size?: number }) => (
  <span class="runner-meta">
    <HarnessLogo harness={props.runner.harness} size={props.size} />
    <span>{props.runner.model === "default" ? `· ${props.runner.effort}` : `· ${props.runner.model} · ${props.runner.effort}`}</span>
  </span>
);

/** Mono runner chip: "<logo> · opus · high". */
export const RunnerChip = (props: { runner: Runner }) => <Chip title={shortRunner(props.runner)}><RunnerMeta runner={props.runner} /></Chip>;

/** A run state as a word in its signal colour, with a breathing dot while it runs. */
export function StateWord(props: { state: RunState }) {
  const tone = () => ({ running: "lime", "needs-you": "ember", "waiting-secrets": "ember", failed: "rose" } as Partial<Record<RunState, string>>)[props.state];
  return (
    <span class={["state-word", tone() ? `t-${tone()}` : "ash"]}>
      <Show when={props.state === "running"} fallback={<Show when={tone() === "ember"}><Ping /></Show>}><Dot tone="lime" breathe /></Show>
      {RUN_STATE[props.state].label.toLowerCase()}
    </span>
  );
}

/** Relative time that ticks with the live clock. */
export function Ago(props: { t: string | number | null | undefined; suffix?: string }) {
  const live = useLive();
  return <time datetime={typeof props.t === "string" ? props.t : undefined} title={typeof props.t === "string" ? new Date(props.t).toLocaleString() : undefined}>{ago(props.t, live.now())}{props.suffix ?? ""}</time>;
}

// ---------- controls ----------

export function Segmented<K extends string>(props: { label: string; value: K; options: { key: K; label: JSX.Element; count?: number }[]; onChange: (k: K) => void; lg?: boolean }) {
  return (
    <div class={["seg-ctl", { lg: props.lg }]} role="group" aria-label={props.label}>
      <For each={props.options} keyed={(o) => o.key}>
        {(o) => (
          <button type="button" aria-pressed={props.value === o().key ? "true" : "false"} onClick={() => props.onChange(o().key)}>
            {o().label}<Show when={o().count != null}><span class="n">{o().count}</span></Show>
          </button>
        )}
      </For>
    </div>
  );
}

/** Underline filter tabs. */
export function Tabs<K extends string>(props: { label: string; value: K; options: { key: K; label: string; count?: number }[]; onChange: (k: K) => void }) {
  return (
    <div class="tabs" role="tablist" aria-label={props.label}>
      <For each={props.options} keyed={(o) => o.key}>
        {(o) => (
          <button type="button" role="tab" aria-selected={props.value === o().key ? "true" : "false"} onClick={() => props.onChange(o().key)}>
            {o().label}<Show when={o().count != null}><span class="n">{o().count}</span></Show>
          </button>
        )}
      </For>
    </div>
  );
}

export function IconButton(props: { icon: IconName; label: string; onClick?: () => void; size?: "sm" | "xs" | "lg"; disabled?: boolean; pressed?: boolean; iconSize?: number; class?: string }) {
  return (
    <button type="button" class={["icon-btn", props.size, props.class]} aria-label={props.label} title={props.label} disabled={props.disabled}
      aria-pressed={props.pressed == null ? undefined : props.pressed ? "true" : "false"} onClick={() => props.onClick?.()}>
      <Icon name={props.icon} size={props.iconSize ?? (props.size && props.size !== "lg" ? 12 : 16)} stroke={props.size && props.size !== "lg" ? 1.6 : 1.5} />
    </button>
  );
}

// ---------- page ----------

export function PageHead(props: { title: JSX.Element; eyebrow?: JSX.Element; children?: JSX.Element }) {
  return (
    <header class="page-head">
      <div class="page-title">
        <Show when={props.eyebrow}><span class="eyebrow">{props.eyebrow}</span></Show>
        <h1>{props.title}</h1>
      </div>
      {props.children}
    </header>
  );
}

// ---------- inspector sheet ----------

/**
 * The inspector side sheet: mono path header, optional actions, close button, then content.
 * Escape closes it; focus moves in on open and back to the opener on close.
 */
export function Sheet(props: { path: JSX.Element; label: string; onClose: () => void; actions?: JSX.Element; children: JSX.Element }) {
  let box!: HTMLElement;
  const opener = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
  onSettled(() => {
    requestAnimationFrame(() => box?.querySelector<HTMLElement>(".sheet-close")?.focus());
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); props.onClose(); } };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); opener?.focus?.(); };
  });
  return (
    <aside ref={box} class="sheet" role="dialog" aria-label={props.label}>
      <div class="sheet-head">
        <span class="sheet-path">{props.path}</span>
        {props.actions}
        <button type="button" class="icon-btn sm sheet-close" aria-label="Close" onClick={() => props.onClose()}><Icon name="x" size={12} stroke={1.6} /></button>
      </div>
      {props.children}
    </aside>
  );
}

/** Front-matter grid: key / value rows in mono. */
export function Front(props: { rows: { k: string; v: JSX.Element; tone?: "lime" | "rose" | "iris" | "ember" }[] }) {
  return (
    <Show when={props.rows.length}>
      <dl class="front">
        <For each={props.rows}>{(r) => <><dt>{r.k}</dt><dd class={r.tone}>{r.v}</dd></>}</For>
      </dl>
    </Show>
  );
}

// ---------- modal ----------

/**
 * Native modal dialog, shown on mount: focus trap, Escape and backdrop click close it,
 * focus returns to the opener. Render it under a <Show>.
 */
export function Modal(props: { title: JSX.Element; sub?: JSX.Element; onClose: () => void; children: JSX.Element; footer?: JSX.Element; wide?: boolean; class?: string; labelId?: string }) {
  let dialog!: HTMLDialogElement;
  const opener = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
  const id = props.labelId ?? `dlg-${Math.random().toString(36).slice(2, 8)}`;
  onSettled(() => {
    if (!dialog.open) dialog.showModal();
    const onClose = () => { props.onClose(); opener?.focus?.(); };
    const onClick = (e: MouseEvent) => { if (e.target === dialog) dialog.close(); };
    dialog.addEventListener("close", onClose);
    dialog.addEventListener("click", onClick);
    return () => {
      dialog.removeEventListener("close", onClose);
      dialog.removeEventListener("click", onClick);
      if (dialog.open) dialog.close();
    };
  });
  return (
    <dialog ref={dialog} class={["modal", props.class, { wide: props.wide }]} aria-labelledby={id}>
      <div class="modal-in">
        <div class="modal-head">
          <h2 id={id}><Show when={props.sub}><span class="modal-sub">{props.sub}</span></Show>{props.title}</h2>
          <button type="button" class="icon-btn sm" aria-label="Close" onClick={() => dialog.close()}><Icon name="x" size={12} stroke={1.6} /></button>
        </div>
        <div class="modal-body">{props.children}</div>
        <Show when={props.footer}><div class="modal-foot">{props.footer}</div></Show>
      </div>
    </dialog>
  );
}

// ---------- text ----------

/** Sanitized, muted markdown: step outputs and inbox bodies can quote text anyone wrote. */
export function Markdown(props: { text: string; class?: string }) {
  const html = createMemo(() => DOMPurify.sanitize(markdownHtml(props.text ?? "")));
  return <div class={["md", props.class]} innerHTML={html()} />;
}

/**
 * Clamps its content to `lines` lines (CSS line-clamp). A "more"/"less" toggle shows only when the
 * content actually overflows, measured after mount and on resize.
 */
export function Clamp(props: { lines: number; children: JSX.Element; class?: string; title?: string }) {
  let box!: HTMLDivElement;
  const [expanded, setExpanded] = createSignal(false);
  const [overflows, setOverflows] = createSignal(false);
  const measure = () => { if (box && !expanded()) setOverflows(box.scrollHeight - box.clientHeight > 1); };
  onSettled(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(box);
    return () => ro.disconnect();
  });
  return (
    <div class={["clamp-wrap", props.class]}>
      <div ref={box} class={["lclamp", { open: expanded() }]} style={{ "--lines": String(props.lines) }} title={props.title}>{props.children}</div>
      <Show when={overflows() || expanded()}>
        <button type="button" class="linkish small" aria-expanded={expanded() ? "true" : "false"}
          onClick={(e) => { e.stopPropagation(); setExpanded(!expanded()); }}>{expanded() ? "less ▴" : "more ▾"}</button>
      </Show>
    </div>
  );
}

// ---------- empty, loading, errors ----------

export function Empty(props: { icon?: IconName; title: string; children?: JSX.Element }) {
  return (
    <div class="empty">
      <span class="empty-mark" aria-hidden="true"><Icon name={props.icon ?? "board"} size={18} /></span>
      <div class="empty-text">
        <h2>{props.title}</h2>
        <Show when={props.children}><div>{props.children}</div></Show>
      </div>
    </div>
  );
}

export function Skeleton(props: { lines?: number; label?: string }) {
  return (
    <div class="skel-block" role="status" aria-label={props.label ?? "Loading"}>
      <For each={Array.from({ length: props.lines ?? 3 }, (_, i) => i)}>{(i) => <span class="skel" style={{ width: `${[72, 56, 64, 48][i % 4]}%` }} />}</For>
    </div>
  );
}

export function ErrorNote(props: { error: string; onRetry?: () => void }) {
  return (
    <div class="note fail" role="alert">
      <Icon name="alert" />
      <span>{props.error}</span>
      <Show when={props.onRetry}><button type="button" class="linkish" onClick={() => props.onRetry?.()}>Retry</button></Show>
    </div>
  );
}
