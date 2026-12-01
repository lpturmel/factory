// App shell: left sidebar (nav, projects, usage meters) and the main area. Below 900px the sidebar
// becomes a drawer behind a top bar.
import { For, Loading, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useLive } from "../data/store.tsx";
import { useTheme } from "../data/theme.tsx";
import { MOCK, href } from "../data/mode.ts";
import { nameColor, pctTone, resetLabel } from "../data/format.ts";
import { Icon, type IconName } from "./icons.tsx";
import { ErrorNote, Skeleton } from "./ui.tsx";

const LAST = "factory-last-project";

export function lastProject(): string | null {
  try { return localStorage.getItem(LAST); } catch { return null; }
}

/** Which project the board/pipeline links point at: the one in the URL, else the last one, else the first. */
export function useCurrentProject(pathname: () => string) {
  const live = useLive();
  const fromUrl = createMemo(() => /^\/p\/([^/]+)/.exec(pathname())?.[1]);
  // Remember the last project for the next visit (a side effect only; the memo below reads storage
  // again whenever the path changes, so it never lags behind the URL).
  createEffect(fromUrl, (p) => {
    if (!p) return;
    try { localStorage.setItem(LAST, decodeURIComponent(p)); } catch { /* storage blocked */ }
  });
  return createMemo(() => {
    const projects = live.state()?.projects ?? [];
    const url = fromUrl();
    const want = url ? decodeURIComponent(url) : lastProject();
    return projects.find((p) => p.slug === want)?.slug ?? projects[0]?.slug ?? null;
  });
}

type NavKey = "board" | "runs" | "inbox" | "secrets" | "usage" | "pipeline";

function activeNav(path: string): NavKey | "onboard" | null {
  if (path.startsWith("/inbox")) return "inbox";
  if (path.startsWith("/secrets")) return "secrets";
  if (path.startsWith("/usage")) return "usage";
  if (path.startsWith("/runs") || /^\/p\/[^/]+\/runs\//.test(path)) return "runs";
  if (/^\/p\/[^/]+\/pipeline/.test(path)) return "pipeline";
  if (path.startsWith("/projects/new")) return "onboard";
  if (path === "/" || /^\/p\/[^/]+\/?$/.test(path)) return "board";
  return null;
}

export function Shell(props: { pathname: string; children?: JSX.Element }) {
  const live = useLive();
  const [open, setOpen] = createSignal(false);
  const current = useCurrentProject(() => props.pathname);
  const nav = createMemo(() => activeNav(props.pathname));
  const needsYou = () => (live.state()?.counts.needsYou ?? 0) + (live.state()?.counts.secretRequests ?? 0);

  // Close the drawer on navigation.
  createEffect(() => props.pathname, () => { setOpen(false); });
  createEffect(needsYou, (n) => { document.title = n ? `(${n}) factory` : "factory"; });
  // Escape closes the drawer; focus moves into it on open and back to the menu button on close.
  createEffect(open, (o) => {
    if (!o) return;
    const side = document.getElementById("sidebar");
    requestAnimationFrame(() => side?.querySelector<HTMLElement>(".nav-item")?.focus());
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); document.querySelector<HTMLElement>(".topbar .icon-btn")?.focus(); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  return (
    <div class={["app", { "drawer-open": open() }]}>
      <a class="skip" href="#main">Skip to content</a>
      <header class="topbar">
        <button type="button" class="icon-btn" aria-label="Open navigation" aria-expanded={open() ? "true" : "false"} aria-controls="sidebar" onClick={() => setOpen(true)}>
          <Icon name="menu" size={20} />
        </button>
        <a class="brand" href={href(current() ? `/p/${encodeURIComponent(current()!)}` : "/")}><span class="brand-mark" aria-hidden="true" />factory</a>
        <span class="spacer" />
        <Show when={needsYou() > 0}>
          <a class="pill warn" href={href(live.state()?.counts.secretRequests ? "/secrets" : "/runs")}><Icon name="alert" size={13} />{needsYou()} need you</a>
        </Show>
      </header>
      <div class="scrim" onClick={() => setOpen(false)} aria-hidden="true" />
      <Sidebar active={nav()} current={current()} pathname={props.pathname} onClose={() => setOpen(false)} />
      <main id="main" class="main" tabindex="-1">
        <Show when={live.error() && live.state()}>
          <div class="errbar"><ErrorNote error={`Can't refresh: ${live.error()} Showing the last data.`} onRetry={live.reload} /></div>
        </Show>
        <Loading fallback={<div class="page"><Skeleton lines={4} /></div>}>{props.children}</Loading>
      </main>
    </div>
  );
}

function Sidebar(props: { active: NavKey | "onboard" | null; current: string | null; pathname: string; onClose: () => void }) {
  const live = useLive();
  const theme = useTheme();
  const counts = () => live.state()?.counts;
  const projects = () => live.state()?.projects ?? [];
  const hosts = () => live.state()?.hosts ?? [];
  const hostTag = (name: string) => {
    const h = hosts().find((x) => x.name === name);
    return h?.kind === "local" ? "local" : name;
  };
  const cur = () => (props.current ? `/p/${encodeURIComponent(props.current)}` : "/");
  const items = createMemo((): { key: NavKey; label: string; icon: IconName; to: string; badge?: string; tone?: "run" | "warn" }[] => {
    const c = counts();
    return [
      { key: "board", label: "Board", icon: "board", to: cur() },
      { key: "runs", label: "Runs", icon: "runs", to: "/runs", badge: c?.running ? String(c.running) : undefined, tone: "run" },
      { key: "inbox", label: "Inbox", icon: "inbox", to: "/inbox", badge: c?.inboxUnread ? String(c.inboxUnread) : undefined, tone: "run" },
      { key: "secrets", label: "Secrets", icon: "secrets", to: "/secrets", badge: c?.secretRequests ? `${c.secretRequests} request${c.secretRequests === 1 ? "" : "s"}` : undefined, tone: "warn" },
      { key: "usage", label: "Usage", icon: "usage", to: "/usage" },
      { key: "pipeline", label: "Pipeline", icon: "pipeline", to: props.current ? `${cur()}/pipeline` : "/" },
    ];
  });
  const meters = createMemo(() => (live.usage()?.harnesses ?? []).filter((h) => h.available).map((h) => {
    const w = h.windows[0];
    return { harness: h.harness, label: h.label, pct: w?.usedPercent ?? null, reset: w ? resetLabel(w.resetsAt, live.now()) || w.detail || w.label : h.reason ?? "" };
  }));
  const hostsOk = () => hosts().filter((h) => h.status !== "unreachable").length;

  return (
    <nav id="sidebar" class="sidebar" aria-label="Factory">
      <div class="side-brand">
        <span class="brand-mark" aria-hidden="true" />
        <span class="brand-name">factory</span>
        <span class="spacer" />
        <Show when={hosts().length}>
          <span class="pill host-pill" title={hosts().map((h) => `${h.label ?? h.name}: ${h.status ?? "unknown"}`).join("\n")}>
            <span class={["dot", hostsOk() === hosts().length ? "ok" : "warn"]} aria-hidden="true" />{hosts().length} host{hosts().length === 1 ? "" : "s"}
          </span>
        </Show>
        <button type="button" class="icon-btn sm drawer-close" aria-label="Close navigation" onClick={() => props.onClose()}><Icon name="x" /></button>
      </div>

      <div class="side-nav">
        <For each={items()} keyed={(n) => n.key}>
          {(n) => (
            <a href={href(n().to)} class={["nav-item", { on: props.active === n().key }]} aria-current={props.active === n().key ? "page" : undefined}>
              <Icon name={n().icon} />
              <span class="grow">{n().label}</span>
              <Show when={n().badge}><span class={["nav-badge", n().tone ?? "run"]}>{n().badge}</span></Show>
            </a>
          )}
        </For>
      </div>

      <div class="side-projects">
        <div class="side-label">
          <span class="grow">Projects</span>
          <a href={href("/projects/new")} class="icon-btn sm" aria-label="Add project" title="Add project"><Icon name="plus" size={14} stroke={2.2} /></a>
        </div>
        <For each={projects()} keyed={(p) => p.slug}>
          {(p) => (
            <a href={href(`/p/${encodeURIComponent(p().slug)}`)} class={["proj-item", { on: props.current === p().slug && (props.active === "board" || props.active === "pipeline") }]}
              aria-current={props.current === p().slug && props.active === "board" ? "page" : undefined}>
              <span class="proj-dot" style={{ background: nameColor(p().slug) }} aria-hidden="true" />
              <span class="grow ellipsis">{p().name}</span>
              <Show when={p().counts.needsYou}><span class="dot warn" title={`${p().counts.needsYou} need you`} aria-label={`${p().counts.needsYou} need you`} /></Show>
              <span class="host-tag">{hostTag(p().host)}</span>
              <Show when={p().counts.running}><span class="run-count" aria-label={`${p().counts.running} running`}>{p().counts.running}</span></Show>
            </a>
          )}
        </For>
        <Show when={live.settled() && !projects().length}>
          <a href={href("/projects/new")} class="add-project"><Icon name="plus" size={14} />Add project</a>
        </Show>
      </div>

      <span class="grow" />

      <Show when={meters().length}>
        <a href={href("/usage")} class="usage-card">
          <span class="side-label"><span class="grow">Usage limits</span><span class="usage-win">current window</span></span>
          <For each={meters()} keyed={(m) => m.harness}>
            {(m) => (
              <span class="meter">
                <span class="meter-row"><span class="grow">{m().label}</span><span class={["meter-pct", pctTone(m().pct)]}>{m().pct == null ? "—" : `${Math.round(m().pct!)}%`}</span></span>
                <span class="meter-bar"><span class={["meter-fill", pctTone(m().pct)]} style={{ width: `${Math.min(100, m().pct ?? 0)}%` }} /></span>
                <span class="meter-reset">{m().reset}</span>
              </span>
            )}
          </For>
        </a>
      </Show>

      <div class="side-foot">
        <span class={["conn", { on: live.connected() }]} title={live.connected() ? "Live updates connected" : "Live updates down: polling"}>
          <span class="dot" aria-hidden="true" />{live.connected() ? "Live" : "Reconnecting"}
        </span>
        <Show when={MOCK}><span class="pill mock" title="Demo data in memory. Open the app without ?mock for the real server.">Mock data</span></Show>
        <span class="spacer" />
        <button type="button" class="icon-btn sm" onClick={() => theme.toggle()} aria-label={theme.name() === "dark" ? "Switch to light theme" : "Switch to dark theme"} title="Theme">
          <Icon name={theme.name() === "dark" ? "sun" : "moon"} />
        </button>
      </div>
    </nav>
  );
}
