// Alerts while the app is open: when a run needs the human or ends, show a toast, play a short
// synthesized chime and (if allowed) a system notification. Settings are per browser. Every browser
// API here is optional: a missing or blocked AudioContext / Notification never throws into the app.
import { createContext, createEffect, createSignal, onSettled, useContext } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigate } from "@solidjs/router";
import { useLive } from "./store.tsx";
import { useToasts, type ToastTone } from "../components/toast.tsx";
import { href } from "./mode.ts";
import { readAlertPrefs, runAlerts, runStates, writeAlertPrefs, type AlertPrefs, type RunAlert, type RunAlertKind } from "./alerts.ts";
import type { RunState } from "../shared/model.ts";

export type NotifyPermission = NotificationPermission | "unsupported";

export interface Alerts {
  prefs: () => AlertPrefs;
  setSound: (on: boolean) => void;
  /** Turning on asks the browser for permission (call it from a click). `reason` says why it stayed off. */
  setSystem: (on: boolean) => Promise<{ ok: boolean; reason?: string }>;
  permission: () => NotifyPermission;
}

const AlertsContext = createContext<Alerts>();
export const useAlerts = (): Alerts => useContext(AlertsContext);

const TONE: Record<RunAlertKind, ToastTone> = { review: "info", "needs-you": "info", done: "ok", failed: "error" };

function currentPermission(): NotifyPermission {
  try { return typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported"; } catch { return "unsupported"; }
}

export const UNSUPPORTED_REASON = "This browser can't show notifications here (they need HTTPS or localhost).";
export const DENIED_REASON = "Notifications are blocked for this site in the browser's settings.";

// ---------- chime ----------

type AudioCtor = typeof AudioContext;
let audio: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (audio) return audio;
  try {
    const w = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
    const Ctor = w.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) return null;
    audio = new Ctor();
  } catch { audio = null; }
  return audio;
}

/** Browsers start audio suspended until a user gesture; resume it on the first click anywhere. */
function unlockAudio() {
  try { const ctx = audioContext(); if (ctx && ctx.state === "suspended") void ctx.resume().catch(() => {}); } catch { /* no audio */ }
}

/** One soft tone for "done"; a two-note call for anything that needs the human or failed. */
export function chime(kind: RunAlertKind): void {
  try {
    const ctx = audioContext();
    if (!ctx || ctx.state !== "running") return;
    const notes: [number, number][] = kind === "done" ? [[880, 0]] : kind === "failed" ? [[523.25, 0], [392, 0.14]] : [[659.25, 0], [987.77, 0.14]];
    const t0 = ctx.currentTime + 0.01;
    for (const [freq, at] of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const start = t0 + at;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.12, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.24);
    }
  } catch { /* audio is a nicety */ }
}

// ---------- provider ----------

export function AlertsProvider(props: { children: JSX.Element }) {
  const live = useLive();
  const toasts = useToasts();
  const navigate = useNavigate();
  const [prefs, setPrefs] = createSignal<AlertPrefs>(readAlertPrefs());
  const [permission, setPermission] = createSignal<NotifyPermission>(currentPermission());

  const save = (p: AlertPrefs) => { setPrefs(p); writeAlertPrefs(p); };

  const target = (a: RunAlert) =>
    a.run ? `/p/${encodeURIComponent(a.project)}/runs/${encodeURIComponent(a.run)}` : "/runs";

  function systemNotify(a: RunAlert) {
    if (!prefs().system || currentPermission() !== "granted") return;
    try {
      const n = new Notification(a.title, { body: a.body, tag: a.run || "factory-summary" });
      n.onclick = () => {
        try { window.focus(); } catch { /* ignore */ }
        navigate(href(target(a)));
        n.close();
      };
    } catch { /* e.g. Android Chrome needs a service worker; the toast still shows */ }
  }

  function fire(a: RunAlert) {
    toasts.show(`${a.title}: ${a.body.split("\n")[0]}`, TONE[a.kind]);
    if (prefs().sound) chime(a.kind);
    systemNotify(a);
  }

  // The last run states this tab saw; null until the first list arrives (that load never alerts).
  let seen: Map<string, RunState> | null = null;
  createEffect(() => live.runs(), (list) => {
    if (!list) return;
    const alerts = runAlerts(seen, list);
    seen = runStates(list);
    for (const a of alerts) fire(a);
  });

  onSettled(() => {
    const onGesture = () => unlockAudio();
    const onFocus = () => setPermission(currentPermission());
    document.addEventListener("pointerdown", onGesture, true);
    document.addEventListener("keydown", onGesture, true);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("pointerdown", onGesture, true);
      document.removeEventListener("keydown", onGesture, true);
      window.removeEventListener("focus", onFocus);
    };
  });

  const api: Alerts = {
    prefs,
    permission,
    setSound: (on) => {
      save({ ...prefs(), sound: on });
      if (on) { unlockAudio(); chime("done"); }
    },
    setSystem: async (on) => {
      if (!on) { save({ ...prefs(), system: false }); return { ok: true }; }
      if (currentPermission() === "unsupported") { setPermission("unsupported"); return { ok: false, reason: UNSUPPORTED_REASON }; }
      let p: NotifyPermission;
      try { p = await Notification.requestPermission(); } catch { p = currentPermission(); }
      setPermission(p);
      if (p !== "granted") {
        save({ ...prefs(), system: false });
        return { ok: false, reason: p === "denied" ? DENIED_REASON : "Notifications weren't allowed." };
      }
      save({ ...prefs(), system: true });
      return { ok: true };
    },
  };

  return <AlertsContext value={api}>{props.children}</AlertsContext>;
}
