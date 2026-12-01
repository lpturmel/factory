// Stroke icons (24-unit grid, currentColor). Decorative: always aria-hidden.
const PATHS = {
  board: "M4 4h5v16H4zM10 4h5v10h-5zM16 4h4v7h-4z",
  runs: "M4 12h4l3-8 4 16 3-8h2",
  inbox: "M3 13h5l2 3h4l2-3h5M5 5h14l2 8v6H3v-6z",
  secrets: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15v2",
  usage: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  pipeline: "M4 6h16M4 12h10M4 18h6M18 10v4M14 16v4",
  plus: "M12 5v14M5 12h14",
  x: "M6 6l12 12M18 6L6 18",
  check: "M5 12l5 5L20 7",
  alert: "M12 3l10 18H2zM12 10v4M12 17.5v.5",
  info: "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 11v6M12 7.5v.5",
  menu: "M4 6h16M4 12h16M4 18h16",
  sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4",
  moon: "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z",
  loop: "M21 12a9 9 0 1 1-3-6.7M21 4v5h-5",
  play: "M7 4l13 8-13 8z",
  pause: "M7 4h3v16H7zM14 4h3v16h-3z",
  stop: "M6 6h12v12H6z",
  back: "M15 18l-6-6 6-6",
  chevron: "M9 6l6 6-6 6",
  down: "M6 9l6 6 6-6",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  refresh: "M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4",
  file: "M14 3H6v18h12V7zM14 3v4h4M9 13h6M9 17h6",
  key: "M15 7a4 4 0 1 1-3.9 4.9L3 20v-3h3v-3h3l2.1-2.1A4 4 0 0 1 15 7zM16 8.5v.5",
  host: "M3 5h18v10H3zM8 19h8M12 15v4",
  dots: "M5 12h.01M12 12h.01M19 12h.01",
  send: "M22 2L11 13M22 2l-7 20-4-9-9-4z",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  edit: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4",
  message: "M4 5h16v11H9l-5 4z",
  thumb: "M7 11v9H4v-9zM7 11l4-8a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2l-2 7a2 2 0 0 1-2 2H7",
  folder: "M3 6h6l2 2h10v11H3z",
  github: "M9 19c-4 1.5-4-2-6-2.5M15 21v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1-.3-3.4 1.3a11.6 11.6 0 0 0-6.2 0C6.6 2.8 5.6 3.1 5.6 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4.2 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon(props: { name: IconName; size?: number; class?: string; stroke?: number }) {
  return (
    <svg class={props.class} aria-hidden="true" width={props.size ?? 16} height={props.size ?? 16} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" stroke-width={props.stroke ?? 1.9} stroke-linecap="round" stroke-linejoin="round">
      <path d={PATHS[props.name]} />
    </svg>
  );
}
