// Pure helpers for the Quiet Machine state shapes: the 4-segment track, step rail and ring shares.
// No DOM, no Solid.
import type { Project, RunStepStatus, RunSummary, Step } from "../shared/model.ts";
import { awaitsApproval } from "./board.ts";

/** One segment of the 4-segment state track. */
export type TrackTone = "done" | "live" | "needs" | "goal" | "paused" | "fail" | "todo";
export const TRACK_LEN = 4;

/** Steps that apply to a run of this kind, in pipeline order. */
export const stepsFor = (steps: Step[] | undefined, kind: RunSummary["kind"]): Step[] =>
  (steps ?? []).filter((s) => s.when === "always" || s.when === kind);

/**
 * Where the run stands on a 4-segment track: 0..TRACK_LEN. The current step's index in the pipeline is
 * scaled onto the four segments; without the pipeline, the step file's numeric prefix stands in.
 */
export function trackAt(r: RunSummary, steps?: Step[]): number {
  const rel = stepsFor(steps, r.kind);
  if (!r.step) return 0;
  let i = rel.findIndex((s) => s.file === r.step);
  let n = rel.length;
  if (i < 0 || !n) {
    const m = /^(\d+)-/.exec(r.step);
    if (!m) return 0;
    i = Number(m[1]) - 1;
    n = Math.max(TRACK_LEN, i + 1);
  }
  return Math.max(0, Math.min(TRACK_LEN - 1, Math.floor((i * TRACK_LEN) / n)));
}

/**
 * The track for a run: segments before the current one are done; the current one says the state
 * (live sweep, ember for needs-you, iris for a goal loop waiting on its next pass, paused);
 * a failure turns the last done segment rose. No run: all todo.
 */
export function runTrack(r: RunSummary | null | undefined, steps?: Step[]): TrackTone[] {
  const out: TrackTone[] = Array(TRACK_LEN).fill("todo");
  if (!r) return out;
  if (r.state === "done") return out.fill("done");
  const at = trackAt(r, steps);
  for (let i = 0; i < at; i++) out[i] = "done";
  switch (r.state) {
    case "running": out[at] = "live"; break;
    case "needs-you":
    case "waiting-secrets": out[at] = "needs"; break;
    case "paused": out[at] = "paused"; break;
    case "queued": if (r.kind === "goal" && r.iteration > 1) out[at] = "goal"; break;
    // The step that failed is the last one reached: it shows rose, the rest stay todo.
    case "failed": out[at] = "fail"; break;
    case "cancelled": break;
  }
  return out;
}

/** Short state word shown next to a track, in its signal's colour. */
export function trackWord(r: RunSummary): { text: string; tone: "lime" | "ember" | "iris" | "rose" | "ash" } {
  const step = r.step ? stepName(r.step) : "";
  const loop = r.kind === "goal" && r.iteration > 1 ? ` ↻${r.iteration}` : "";
  if (awaitsApproval(r)) return { text: "approve", tone: "ember" };
  switch (r.state) {
    case "running": return { text: `${step || "running"}${loop}`, tone: "lime" };
    case "waiting-secrets": return { text: "grant key", tone: "ember" };
    case "needs-you": return { text: r.waiting_on?.secrets?.length ? "grant key" : "needs you", tone: "ember" };
    case "queued": return { text: r.kind === "goal" && r.iteration > 1 ? `queued${loop}` : "queued", tone: r.kind === "goal" && r.iteration > 1 ? "iris" : "ash" };
    case "paused": return { text: "paused", tone: "ash" };
    case "failed": return { text: step ? `${step} failed` : "failed", tone: "rose" };
    case "cancelled": return { text: "cancelled", tone: "ash" };
    case "done": return { text: "✓", tone: "ash" };
  }
}

/** "03-review.md" → "review". */
export const stepName = (file: string): string => file.replace(/^\d+-/, "").replace(/\.md$/, "");

/** Share of a project's cards that are done, 0..1. */
export function doneShare(p: Pick<Project, "counts">): number {
  const t = p.counts.tasks;
  const all = Object.values(t).reduce((a, b) => a + b, 0);
  return all ? (t.done ?? 0) / all : 0;
}

/** Usage meters and rings turn ember at 80% or more. */
export const meterTone = (pct: number | null | undefined): "ember" | "quiet" => (pct != null && pct >= 80 ? "ember" : "quiet");

/** The most-used limit window (the one that will stop runs first), or null when none reports a percent. */
export function tightestWindow<W extends { usedPercent: number | null }>(windows: readonly W[]): W | null {
  let best: W | null = null;
  for (const w of windows) if (w.usedPercent != null && (best == null || w.usedPercent > best.usedPercent!)) best = w;
  return best;
}

/** stroke-dasharray for a ring of radius r filled to `share` (0..1). */
export function ringDash(share: number, r: number): string {
  const c = 2 * Math.PI * r;
  const s = Math.max(0, Math.min(1, Number.isFinite(share) ? share : 0));
  return `${(c * s).toFixed(1)} ${c.toFixed(1)}`;
}

/** Rail node for a run step: done = filled check, now = breathing ring, next = hollow. */
export function railNode(s: RunStepStatus, current: boolean): "done" | "now" | "next" | "fail" | "skip" {
  if (s.state === "failed") return "fail";
  if (s.state === "running" || (current && s.state === "waiting")) return "now";
  if (s.state === "done") return "done";
  if (s.state === "skipped") return "skip";
  return "next";
}
