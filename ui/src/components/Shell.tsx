// App shell: the Quiet Machine sidebar (mark, nav, projects with progress rings, usage meters, hosts
// footer) and the main area. Below 900px the sidebar becomes a drawer behind a top bar.
import { For, Loading, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useLive } from "../data/store.tsx";
import { useTheme } from "../data/theme.tsx";
import { UNSUPPORTED_REASON, DENIED_REASON, useAlerts } from "../data/notify.tsx";
import { MOCK, href } from "../data/mode.ts";
import { harnessClass, resetLabel, usd } from "../data/format.ts";
import { doneShare, meterTone, tightestWindow } from "../data/track.ts";
import { Icon, Mark, type IconName } from "./icons.tsx";
import { Dot, ErrorNote, HarnessTile, Ring, Skeleton } from "./ui.tsx";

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

type NavKey = "board" | "runs" | "scheduled" | "inbox" | "secrets" | "usage" | "pipeline";

function activeNav(path: string): NavKey | "onboard" | null {
  if (path.startsWith("/inbox")) return "inbox";
  if (path.startsWith("/scheduled")) return "scheduled";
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
  let menuBtn!: HTMLButtonElement;

  // Close the drawer on navigation.
  createEffect(() => props.pathname, () => { setOpen(false); });
  createEffect(needsYou, (n) => { document.title = n ? `(${n}) factory` : "factory"; });
  // Escape closes the drawer; focus moves into it on open and back to the menu button on close.
  createEffect(open, (o) => {
    if (!o) return;
    const side = document.getElementById("sidebar");
    requestAnimationFrame(() => side?.querySelector<HTMLElement>(".nav-item")?.focus());
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); menuBtn?.focus(); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  const close = () => { setOpen(false); menuBtn?.focus(); };

  return (
    <div class={["app", { "drawer-open": open() }]}>
      <a class="skip" href="#main">Skip to content</a>
      <header class="topbar">
        <button type="button" ref={menuBtn} class="icon-btn" aria-label="Open navigation" aria-expanded={open() ? "true" : "false"} aria-controls="sidebar" onClick={() => setOpen(true)}>
          <Icon name="menu" />
        </button>
        <a class="brand" href={href(current() ? `/p/${encodeURIComponent(current()!)}` : "/")}><Mark />factory</a>
        <span class="grow" />
        <Show when={needsYou() > 0}>
          <a class="chip ember" href={href(live.state()?.counts.secretRequests ? "/secrets" : "/runs")}><span class="ping" aria-hidden="true" />{needsYou()} need you</a>
        </Show>
      </header>
      <div class="scrim" onClick={close} aria-hidden="true" />
      <Sidebar active={nav()} current={current()} onClose={close} />
      <main id="main" class="main" tabindex="-1">
        <Show when={live.error() && live.state()}>
          <div class="errbar"><ErrorNote error={`Can't refresh: ${live.error()} Showing the last data.`} onRetry={live.reload} /></div>
        </Show>
        <Loading fallback={<div class="page"><Skeleton lines={4} /></div>}>{props.children}</Loading>
      </main>
    </div>
  );
}

function Sidebar(props: { active: NavKey | "onboard" | null; current: string | null; onClose: () => void }) {
  const live = useLive();
  const theme = useTheme();
  const counts = () => live.state()?.counts;
  const projects = () => live.state()?.projects ?? [];
  const hosts = () => live.state()?.hosts ?? [];
  const hostsOk = () => hosts().filter((h) => h.status === "ok").length;
  const cur = () => (props.current ? `/p/${encodeURIComponent(props.current)}` : "/");
  const items = createMemo((): { key: NavKey; label: string; icon: IconName; to: string; n?: number; nTone?: "lime"; dot?: string }[] => {
    const c = counts();
    return [
      { key: "board", label: "Board", icon: "board", to: cur() },
      { key: "runs", label: "Runs", icon: "runs", to: "/runs", n: c?.running || undefined, nTone: "lime" },
      { key: "scheduled", label: "Scheduled", icon: "clock", to: "/scheduled" },
      { key: "inbox", label: "Inbox", icon: "inbox", to: "/inbox", n: c?.inboxUnread || undefined },
      { key: "secrets", label: "Secrets", icon: "key", to: "/secrets", dot: c?.secretRequests ? `${c.secretRequests} open request${c.secretRequests === 1 ? "" : "s"}` : undefined },
      { key: "usage", label: "Usage", icon: "usage", to: "/usage" },
      { key: "pipeline", label: "Pipeline", icon: "pipeline", to: props.current ? `${cur()}/pipeline` : "/" },
    ];
  });
  // Each harness's meter shows its most-used window (the one that will stop runs first); the tooltip lists them all.
  const meters = createMemo(() => (live.usage()?.harnesses ?? []).filter((h) => h.available).map((h) => {
    const w = tightestWindow(h.windows) ?? h.windows[0];
    const pct = w?.usedPercent ?? null;
    const lines = h.windows.map((x) => {
      const reset = resetLabel(x.resetsAt, live.now()) || x.detail || "";
      return `${x.label}: ${x.usedPercent == null ? "unknown" : `${Math.round(x.usedPercent)}%`}${reset ? ` · ${reset}` : ""}`;
    });
    return { harness: h.harness, label: h.label, pct, tone: meterTone(pct),
      title: [h.label, ...(lines.length ? lines : ["No limits reported"])].join("\n") };
  }));
  const weekSpend = () => live.usage()?.spend?.week ?? 0;

  return (
    <nav id="sidebar" class="sidebar" aria-label="Factory">
      <div class="side-brand">
        <Mark />
        <span class="name grow">factory</span>
        <button type="button" class="icon-btn sm drawer-close" aria-label="Close navigation" onClick={() => props.onClose()}><Icon name="x" size={12} stroke={1.6} /></button>
      </div>

      <div class="side-nav">
        <For each={items()} keyed={(n) => n.key}>
          {(n) => (
            <a href={href(n().to)} class={["nav-item", { on: props.active === n().key }]} aria-current={props.active === n().key ? "page" : undefined}>
              <Icon name={n().icon} />
              <span class="grow">{n().label}</span>
              <Show when={n().n}><span class={["nav-n", n().nTone]} aria-label={`${n().n} ${n().key === "runs" ? "running" : "unread"}`}>{n().n}</span></Show>
              <Show when={n().dot}><Dot tone="ember" label={n().dot} /></Show>
            </a>
          )}
        </For>
      </div>

      <div class="side-projects">
        <div class="side-label">
          <span class="label">Projects</span>
          <a href={href("/projects/new")} class="icon-btn xs" aria-label="Add project" title="Add project"><Icon name="plus" size={12} stroke={1.6} /></a>
        </div>
        <For each={projects()} keyed={(p) => p.slug}>
          {(p) => {
            const share = () => doneShare(p());
            const on = () => props.current === p().slug && (props.active === "board" || props.active === "pipeline");
            return (
              <a href={href(`/p/${encodeURIComponent(p().slug)}`)} class={["proj-item", { on: on() }]} aria-current={props.current === p().slug && props.active === "board" ? "page" : undefined}
                title={`${p().name} · ${Math.round(share() * 100)}% of cards done`}>
                <Ring share={share()} radius={6} tone={p().counts.running ? "lime" : "quiet"} />
                <span class="grow ellipsis">{p().name}</span>
                <Show when={p().counts.needsYou}><Dot tone="ember" label={`${p().counts.needsYou} need you`} /></Show>
                <Show when={p().counts.running}><Dot tone="lime" label={`${p().counts.running} running`} /></Show>
              </a>
            );
          }}
        </For>
        <Show when={live.settled() && !projects().length}>
          <a href={href("/projects/new")} class="side-empty">Add your first project →</a>
        </Show>
      </div>

      <span class="grow" />

      <Show when={meters().length || weekSpend() > 0}>
        <a href={href("/usage")} class="side-meters" aria-label="Usage limits and spend">
          <For each={meters()} keyed={(m) => m.harness}>
            {(m) => (
              <span class={["side-meter", harnessClass(m().harness)]} title={m().title}>
                <HarnessTile harness={m().harness} size="sm" />
                <span class="meter-bar harness"><span style={{ width: `${Math.min(100, m().pct ?? 0)}%` }} /></span>
                <span class={["pct", m().tone]}>{m().pct == null ? "—" : `${Math.round(m().pct!)}%`}</span>
              </span>
            )}
          </For>
          <Show when={weekSpend() > 0}>
            <span class="side-spend" title="Estimated spend of runs started in the last 7 days (the harness's own estimate, not your bill)">{usd(weekSpend())} this week</span>
          </Show>
        </a>
      </Show>

      <div class="side-foot">
        <span class={["dot", "sm", live.connected() ? "lime" : "off"]} aria-hidden="true" />
        <span title={live.connected() ? "Live updates connected" : "Live updates down: polling"}>
          {live.connected() ? "live" : "polling"} · {hostsOk()} host{hostsOk() === 1 ? "" : "s"}
        </span>
        <Show when={MOCK}><span class="mock-chip" title="Demo data in memory. Open the app without ?mock for the real server.">· mock</span></Show>
        <span class="grow" />
        <AlertsMenu />
        <button type="button" class="icon-btn xs" onClick={() => theme.toggle()} aria-label={theme.name() === "dark" ? "Switch to light theme" : "Switch to dark theme"} title="Theme">
          <Icon name={theme.name() === "dark" ? "sun" : "moon"} size={14} />
        </button>
      </div>
    </nav>
  );
}

/** The bell in the sidebar footer: switches for the chime and system notifications on run alerts. */
function AlertsMenu() {
  const alerts = useAlerts();
  const [open, setOpen] = createSignal(false);
  const [hint, setHint] = createSignal<string | null>(null);
  let btn!: HTMLButtonElement;
  let pop: HTMLDivElement | undefined;
  const close = (refocus = true) => { setOpen(false); if (refocus) btn.focus(); };
  const systemOn = () => alerts.prefs().system && alerts.permission() === "granted";
  const blocked = () => alerts.permission() === "unsupported" ? UNSUPPORTED_REASON : alerts.permission() === "denied" ? DENIED_REASON : null;
  const muted = () => !alerts.prefs().sound && !systemOn();

  createEffect(open, (o) => {
    if (!o) return;
    setHint(null);
    requestAnimationFrame(() => pop?.querySelector<HTMLInputElement>("input")?.focus());
    const onDoc = (e: PointerEvent) => { if (!pop?.contains(e.target as Node) && !btn.contains(e.target as Node)) close(false); };
    document.addEventListener("pointerdown", onDoc);
    return () => document.removeEventListener("pointerdown", onDoc);
  });
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  const toggleSystem = async (e: Event & { currentTarget: HTMLInputElement }) => {
    const want = e.currentTarget.checked;
    e.currentTarget.checked = systemOn();
    const res = await alerts.setSystem(want);
    setHint(res.ok ? null : res.reason ?? null);
  };

  return (
    <div class="menu-wrap">
      <button type="button" ref={btn} class="icon-btn xs" aria-haspopup="dialog" aria-expanded={open() ? "true" : "false"} aria-controls="alerts-pop"
        aria-label="Alert settings" title="Alerts" onClick={() => setOpen(!open())}>
        <Icon name={muted() ? "bell-off" : "bell"} size={14} />
      </button>
      <Show when={open()}>
        <div id="alerts-pop" class="menu alerts-pop" role="dialog" aria-label="Alert settings" ref={(el) => { pop = el; }} onKeyDown={onKey}>
          <span class="menu-label">Alert when a run ends or needs you</span>
          <label class="alerts-opt">
            <input type="checkbox" checked={alerts.prefs().sound} onChange={(e) => alerts.setSound(e.currentTarget.checked)} />
            <span class="grow">Sound</span>
          </label>
          <label class="alerts-opt">
            <input type="checkbox" checked={systemOn()} disabled={alerts.permission() === "unsupported"} onChange={(e) => void toggleSystem(e)} />
            <span class="grow">System notifications</span>
          </label>
          <Show when={hint() ?? blocked()}>{(h) => <p class="alerts-hint">{h()}</p>}</Show>
        </div>
      </Show>
    </div>
  );
}
