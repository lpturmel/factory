// Line icons from the Quiet Machine canvas (16-unit grid, currentColor, 1.5 stroke). Decorative: always aria-hidden.
// Harness logos (below) are the exception: filled marks, labelled unless their name is shown beside them.
import { Show } from "solid-js";
import type { HarnessId } from "../shared/model.ts";
import { HARNESS_LABELS } from "../shared/model.ts";
import { harnessLogoPath } from "../data/harness-logos.ts";

type Glyph = { d: string; fill?: boolean };

const G = {
  board: { d: "M1.5 3a1 1 0 0 1 1-1h1.5a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H2.5a1 1 0 0 1-1-1zM6.25 3a1 1 0 0 1 1-1h1.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-1.5a1 1 0 0 1-1-1zM11 3a1 1 0 0 1 1-1h1.5a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H12a1 1 0 0 1-1-1z" },
  runs: { d: "M1.5 8h3l2-5 3 10 2-5h3" },
  inbox: { d: "M1.5 9.5 3.5 3h9l2 6.5v4h-13zM1.5 9.5h4l1 1.5h3l1-1.5h4" },
  key: { d: "M8.5 10.5a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM7.6 8.4l6-6M11.5 4.5l1.8 1.8" },
  usage: { d: "M2.5 12a5.5 5.5 0 1 1 11 0M8 12l2.6-3.4" },
  pipeline: { d: "M4.6 8a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0zM9.6 8a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0zM14.6 8a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0zM4.6 8h1.8M9.6 8h1.8" },
  plus: { d: "M8 2.5v11M2.5 8h11" },
  x: { d: "M3.5 3.5l9 9M12.5 3.5l-9 9" },
  check: { d: "M3 8.5l3.2 3.2L13 4.5" },
  search: { d: "M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0zM10.5 10.5 14 14" },
  sync: { d: "M13.5 6.5A5.5 5.5 0 0 0 3 5M2.5 9.5A5.5 5.5 0 0 0 13 11M3 2v3h3M13 14v-3h-3" },
  loop: { d: "M12.6 6.3A5.2 5.2 0 1 0 13.2 10.3M13.2 2.9v3.4H9.8" },
  pause: { d: "M4.5 2.5h2.6a.5.5 0 0 1 .4.5v10a.5.5 0 0 1-.4.5H4.5a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5zM9.4 2.5H12a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5H9.4a.5.5 0 0 1-.5-.5V3a.5.5 0 0 1 .5-.5z", fill: true },
  play: { d: "M4.5 2.8v10.4a.6.6 0 0 0 .9.5l8.2-5.2a.6.6 0 0 0 0-1L5.4 2.3a.6.6 0 0 0-.9.5z", fill: true },
  stop: { d: "M4.3 3h7.4A1.3 1.3 0 0 1 13 4.3v7.4a1.3 1.3 0 0 1-1.3 1.3H4.3A1.3 1.3 0 0 1 3 11.7V4.3A1.3 1.3 0 0 1 4.3 3z", fill: true },
  message: { d: "M2 3h12v8H6l-3 3v-3H2z" },
  chevron: { d: "M6 3l4.5 5L6 13" },
  down: { d: "M3.5 6l4.5 4.5L12.5 6" },
  back: { d: "M10 3L5.5 8 10 13" },
  arrow: { d: "M2.5 8h10M8.5 4l4 4-4 4" },
  sun: { d: "M10.8 8a2.8 2.8 0 1 1-5.6 0 2.8 2.8 0 0 1 5.6 0zM8 1.3v1.6M8 13.1v1.6M1.3 8h1.6M13.1 8h1.6M3.3 3.3l1.1 1.1M11.6 11.6l1.1 1.1M3.3 12.7l1.1-1.1M11.6 4.4l1.1-1.1" },
  moon: { d: "M13.5 9.6A5.8 5.8 0 1 1 6.4 2.5a4.6 4.6 0 0 0 7.1 7.1z" },
  bell: { d: "M4 11.5V7a4 4 0 0 1 8 0v4.5l1.5 1.5h-11zM6.5 13.5a1.5 1.5 0 0 0 3 0" },
  "bell-off": { d: "M4 11.5V7a4 4 0 0 1 .6-2.1M6 3.5A4 4 0 0 1 12 7v4.5l1.5 1.5H6M6.5 13.5a1.5 1.5 0 0 0 3 0M2 2l12 12" },
  menu: { d: "M2 4h12M2 8h12M2 12h12" },
  alert: { d: "M8 2l6.5 11.5h-13zM8 6.5v3M8 11.5v.3" },
  clock: { d: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM8 4.5V8l2.4 1.6" },
  info: { d: "M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0zM8 7.2v4M8 4.8v.3" },
  external: { d: "M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5v4H2.5V4h4" },
  file: { d: "M9.5 1.5H3.5v13h9V4.5zM9.5 1.5v3h3" },
  dots: { d: "M3.5 8h.01M8 8h.01M12.5 8h.01" },
  trash: { d: "M2.5 4.5h11M6.5 7v5M9.5 7v5M3.8 4.5l.7 9h7l.7-9M6 4.5V2.5h4v2" },
  edit: { d: "M2.5 13.5h3l7.5-7.5-3-3L2.5 10.5zM9 4l3 3" },
  folder: { d: "M1.5 3.5h4.5l1.5 1.5h7v8.5h-13z" },
  host: { d: "M1.5 2.5h13v8h-13zM5 14h6M8 10.5V14" },
  send: { d: "M14.5 1.5 7 9M14.5 1.5l-4.5 13-3-5.5-5.5-3z" },
  mic: { d: "M10 3.5v4a2 2 0 0 1-4 0v-4a2 2 0 0 1 4 0zM3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" },
  github: { d: "M6 13c-3 1-3-1.5-4.5-2M10 14.5V12c0-.7.1-1-.3-1.4 2-.2 3.8-1 3.8-4.2a3.2 3.2 0 0 0-.9-2.2 3 3 0 0 0-.1-2.2s-.7-.2-2.3.9a8 8 0 0 0-4.3 0C4.3 1.8 3.6 2 3.6 2a3 3 0 0 0-.1 2.2 3.2 3.2 0 0 0-.9 2.2c0 3.2 1.9 4 3.8 4.2-.4.4-.4.8-.3 1.4v2.5" },
} as const satisfies Record<string, Glyph>;

export type IconName = keyof typeof G;

export function Icon(props: { name: IconName; size?: number; class?: string; stroke?: number }) {
  const g = (): Glyph => G[props.name];
  return (
    <svg class={props.class} aria-hidden="true" width={props.size ?? 16} height={props.size ?? 16} viewBox="0 0 16 16"
      fill={g().fill ? "currentColor" : "none"} stroke={g().fill ? "none" : "currentColor"} stroke-width={props.stroke ?? 1.5}
      stroke-linecap="round" stroke-linejoin="round">
      <path d={g().d} />
    </svg>
  );
}

/** The factory mark: four squares, the first one lit. */
export function Mark(props: { size?: number }) {
  return (
    <svg class="mark" width={props.size ?? 18} height={props.size ?? 18} viewBox="0 0 18 18" aria-hidden="true">
      <rect class="on" x="1" y="1" width="7" height="7" rx="1.5" />
      <rect class="off" x="10" y="1" width="7" height="7" rx="1.5" />
      <rect class="off" x="1" y="10" width="7" height="7" rx="1.5" />
      <rect class="off" x="10" y="10" width="7" height="7" rx="1.5" />
    </svg>
  );
}

// ---------- harness logos ----------

/** A harness's logo. Labelled (role="img", named) by default; `label={false}` when its name sits next to it. */
export function HarnessLogo(props: { harness: HarnessId; size?: number; label?: boolean; class?: string }) {
  const name = () => HARNESS_LABELS[props.harness] ?? props.harness;
  const labelled = () => props.label !== false;
  return (
    <svg class={["harness-logo", props.class]} width={props.size ?? 14} height={props.size ?? 14} viewBox="0 0 24 24" fill="currentColor"
      role={labelled() ? "img" : undefined} aria-label={labelled() ? name() : undefined} aria-hidden={labelled() ? undefined : "true"}>
      <Show when={labelled()}><title>{name()}</title></Show>
      <path d={harnessLogoPath(props.harness)} />
    </svg>
  );
}
