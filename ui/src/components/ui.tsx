// Small shared pieces: tags, chips, badges, header, modal, markdown, empty and loading states.
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { marked } from "marked";
import DOMPurify from "dompurify";
import type { HarnessId, RunState, Runner, TaskKind } from "../shared/model.ts";
import { RUN_STATE, ago, shortRunner } from "../data/format.ts";
import { useLive } from "../data/store.tsx";
import { Icon, type IconName } from "./icons.tsx";

export function KindTag(props: { kind: TaskKind; big?: boolean }) {
  return <span class={["kind-tag", props.kind, { big: props.big }]}>{props.kind === "goal" ? "Goal loop" : "Task"}</span>;
}

export const HarnessDot = (props: { harness: HarnessId }) => <span class={["hdot", props.harness]} aria-hidden="true" />;

export function RunnerChip(props: { runner: Runner; title?: string }) {
  return (
    <span class="runner-chip" title={props.title ?? shortRunner(props.runner)}>
      <HarnessDot harness={props.runner.harness} />{shortRunner(props.runner)}
    </span>
  );
}

export const Ping = (props: { tone?: "run" | "warn" | "ok" | "attn"; label?: string }) => (
  <span class={["ping", props.tone ?? "run"]} role={props.label ? "img" : undefined} aria-label={props.label} aria-hidden={props.label ? undefined : "true"} />
);

export function StateBadge(props: { state: RunState }) {
  const s = () => RUN_STATE[props.state];
  return (
    <span class={["state-badge", s().tone]}>
      <Show when={props.state === "running"} fallback={<span class="dot" aria-hidden="true" />}><Ping /></Show>
      {s().label}
    </span>
  );
}

/** Relative time that ticks with the live clock. */
export function Ago(props: { t: string | number | null | undefined; suffix?: string }) {
  const live = useLive();
  return <time datetime={typeof props.t === "string" ? props.t : undefined} title={typeof props.t === "string" ? new Date(props.t).toLocaleString() : undefined}>{ago(props.t, live.now())}{props.suffix ?? ""}</time>;
}

export function Segmented<K extends string>(props: { label: string; value: K; options: { key: K; label: string; count?: number }[]; onChange: (k: K) => void }) {
  return (
    <div class="seg" role="group" aria-label={props.label}>
      <For each={props.options} keyed={(o) => o.key}>
        {(o) => (
          <button type="button" aria-pressed={props.value === o().key ? "true" : "false"} onClick={() => props.onChange(o().key)}>
            {o().label}<Show when={o().count}><span class="seg-n">{o().count}</span></Show>
          </button>
        )}
      </For>
    </div>
  );
}

export function PageHeader(props: { title: JSX.Element; sub?: JSX.Element; children?: JSX.Element; crumbs?: JSX.Element }) {
  return (
    <header class="page-head">
      <Show when={props.crumbs}><nav class="crumbs" aria-label="Breadcrumb">{props.crumbs}</nav></Show>
      <div class="page-head-row">
        <div class="page-head-text"><h1>{props.title}</h1></div>
        <Show when={props.children}><div class="page-actions">{props.children}</div></Show>
      </div>
      <Show when={props.sub}><div class="page-sub">{props.sub}</div></Show>
    </header>
  );
}

/**
 * Native modal dialog, shown on mount: focus trap, Escape and backdrop click close it,
 * focus returns to the opener. Render it under a <Show>.
 */
export function Modal(props: { title: JSX.Element; onClose: () => void; children: JSX.Element; footer?: JSX.Element; wide?: boolean; class?: string; labelId?: string }) {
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
          <h2 id={id}>{props.title}</h2>
          <button type="button" class="icon-btn" aria-label="Close" onClick={() => dialog.close()}><Icon name="x" /></button>
        </div>
        <div class="modal-body">{props.children}</div>
        <Show when={props.footer}><div class="modal-foot">{props.footer}</div></Show>
      </div>
    </dialog>
  );
}

/** Sanitized markdown: step outputs and inbox bodies can quote text anyone wrote. */
export function Markdown(props: { text: string; class?: string }) {
  const html = createMemo(() => DOMPurify.sanitize(marked.parse(props.text ?? "", { async: false }) as string));
  return <div class={["md", props.class]} innerHTML={html()} />;
}

export function Empty(props: { icon?: IconName; title: string; children?: JSX.Element }) {
  return (
    <div class="empty">
      <div class="empty-ill" aria-hidden="true"><span><Icon name={props.icon ?? "board"} size={26} /></span></div>
      <div class="empty-text">
        <h2>{props.title}</h2>
        <Show when={props.children}><div class="muted">{props.children}</div></Show>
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
    <div class="note attn" role="alert">
      <Icon name="alert" />
      <span>{props.error}</span>
      <Show when={props.onRetry}><button type="button" class="linkish" onClick={() => props.onRetry?.()}>Retry</button></Show>
    </div>
  );
}

export const Mono = (props: { children: JSX.Element }) => <span class="mono">{props.children}</span>;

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
        <button type="button" class="linkish clamp-more" aria-expanded={expanded() ? "true" : "false"}
          onClick={(e) => { e.stopPropagation(); setExpanded(!expanded()); }}>{expanded() ? "less" : "more"}</button>
      </Show>
    </div>
  );
}
