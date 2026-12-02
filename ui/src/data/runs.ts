// Pure helpers for the Runs page: what a running agent is doing, queue order, waiting time. No DOM, no Solid.
import type { RunSummary, Step } from "../shared/model.ts";
import { ago } from "./format.ts";
import { stepName, stepsFor, TRACK_LEN, trackAt } from "./track.ts";

const VERBS: Record<string, string> = { spec: "Writing spec", build: "Building", review: "Reviewing", approve: "Approving" };

/** "Doing now" for a run's current step file: "02-build.md" → "Building"; an unknown step → its capitalised name. */
export function doingVerb(step: string | null | undefined): string {
  if (!step) return "Starting";
  const name = stepName(step);
  return VERBS[name] ?? (name.charAt(0).toUpperCase() + name.slice(1)).replace(/-/g, " ");
}

/** Queue positions (1-based) of the queued runs, in start order. */
export function queuePositions(runs: RunSummary[]): Map<string, number> {
  const queued = runs.filter((r) => r.state === "queued").sort((a, b) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id));
  return new Map(queued.map((r, i) => [r.id, i + 1]));
}

/** "waiting 9m": how long since the run last changed (when it started waiting on you, or was queued). */
export const waitingFor = (r: Pick<RunSummary, "updated_at">, now: number): string => `waiting ${ago(r.updated_at, now)}`;

const TRACK_NAMES = ["spec", "build", "review", "approve"];

/**
 * The step names under a needs-you card's 4-segment track, each placed against the run's current
 * segment: "past" before it, "now" on it, "next" after. A 4-step pipeline names its own steps; any
 * other length keeps the standard four, as the segments are scaled onto them.
 */
export function trackLabels(r: RunSummary, steps?: Step[]): { name: string; at: "past" | "now" | "next" }[] {
  const rel = stepsFor(steps, r.kind);
  const names = rel.length === TRACK_LEN ? rel.map((s) => stepName(s.file)) : TRACK_NAMES;
  const at = r.state === "done" ? TRACK_LEN : trackAt(r, steps);
  return names.map((name, i) => ({ name, at: i < at ? "past" : i === at ? "now" : "next" }));
}
