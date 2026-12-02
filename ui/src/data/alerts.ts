// Run alerts: which run state changes should alert the human (a toast, a chime, a system
// notification), and the per-browser alert settings. Pure: no DOM or Solid imports.
import type { RunState, RunSummary } from "../shared/model.ts";

export type RunAlertKind = "review" | "needs-you" | "done" | "failed";

export interface RunAlert {
  /** Run id; empty for a collapsed summary. */
  run: string;
  /** Project slug; empty for a summary spanning several projects. */
  project: string;
  kind: RunAlertKind;
  title: string;
  body: string;
}

/** More alerts than this in one diff collapse into one summary. */
export const MAX_ALERTS = 3;
const NOTE_MAX = 140;

function cap(text: string, max = NOTE_MAX): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

function alertFor(r: RunSummary): RunAlert | null {
  let kind: RunAlertKind;
  let title: string;
  switch (r.state) {
    case "needs-you":
      if (r.waiting_on?.human) { kind = "review"; title = "Review needed"; } else { kind = "needs-you"; title = "Needs you"; }
      break;
    case "waiting-secrets": kind = "needs-you"; title = "Secret needed"; break;
    case "done": kind = "done"; title = "Run finished"; break;
    case "failed": kind = "failed"; title = "Run failed"; break;
    default: return null;
  }
  const head = `${r.title || r.task} · ${r.project}`;
  const note = r.note ? cap(r.note) : "";
  return { run: r.id, project: r.project, kind, title, body: note ? `${head}\n${note}` : head };
}

/** Folds more than MAX_ALERTS alerts into one summary alert; fewer pass through unchanged. */
export function collapse(alerts: RunAlert[]): RunAlert[] {
  if (alerts.length <= MAX_ALERTS) return alerts;
  const projects = [...new Set(alerts.map((a) => a.project))];
  const urgent = alerts.some((a) => a.kind !== "done");
  const failed = alerts.some((a) => a.kind === "failed");
  const count = (k: RunAlertKind) => alerts.filter((a) => a.kind === k).length;
  const parts = [
    [count("review") + count("needs-you"), "need you"],
    [count("done"), "finished"],
    [count("failed"), "failed"],
  ].filter(([n]) => (n as number) > 0).map(([n, w]) => `${n} ${w}`);
  return [{
    run: "",
    project: projects.length === 1 ? projects[0] : "",
    kind: failed ? "failed" : urgent ? "needs-you" : "done",
    title: `${alerts.length} runs need attention`,
    body: parts.join(" · "),
  }];
}

/**
 * The alerts for a new runs list, given the states seen before. `prev === null` is the first load:
 * nothing alerts. A run alerts only when its state changed; a run missing from `prev` counts as
 * previously queued.
 */
export function runAlerts(prev: Map<string, RunState> | null, next: RunSummary[]): RunAlert[] {
  if (prev === null) return [];
  const out: RunAlert[] = [];
  for (const r of next) {
    if ((prev.get(r.id) ?? "queued") === r.state) continue;
    const a = alertFor(r);
    if (a) out.push(a);
  }
  return collapse(out);
}

/** The state of each run, to pass as `prev` next time. */
export const runStates = (runs: RunSummary[]): Map<string, RunState> => new Map(runs.map((r) => [r.id, r.state]));

// ---------- settings ----------

export interface AlertPrefs { sound: boolean; system: boolean }
export const ALERT_PREFS_KEY = "factory-alerts";
export const DEFAULT_ALERT_PREFS: AlertPrefs = { sound: true, system: false };

type Store = Pick<Storage, "getItem" | "setItem">;
const defaultStore = (): Store | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };

export function readAlertPrefs(store: Store | undefined = defaultStore()): AlertPrefs {
  try {
    const raw = store?.getItem(ALERT_PREFS_KEY);
    if (!raw) return { ...DEFAULT_ALERT_PREFS };
    const v = JSON.parse(raw) as Partial<AlertPrefs> | null;
    return {
      sound: typeof v?.sound === "boolean" ? v.sound : DEFAULT_ALERT_PREFS.sound,
      system: typeof v?.system === "boolean" ? v.system : DEFAULT_ALERT_PREFS.system,
    };
  } catch { return { ...DEFAULT_ALERT_PREFS }; }
}

export function writeAlertPrefs(prefs: AlertPrefs, store: Store | undefined = defaultStore()): void {
  try { store?.setItem(ALERT_PREFS_KEY, JSON.stringify({ sound: prefs.sound, system: prefs.system })); } catch { /* storage blocked */ }
}
