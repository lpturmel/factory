// Add-project form logic that doesn't need the DOM.
import type { InspectResult } from "../shared/model.ts";

/** What the form asked the server to inspect: the host and the path as typed (trimmed). */
export interface Inspected { host: string; path: string; result: InspectResult }

/**
 * The last inspection still describes what the form holds. Compare with the path as typed, not
 * `result.path`: the server normalizes it (`~` expanded, trailing `/` dropped), so the two differ
 * for `~/dev/x` or `/srv/x/`, and comparing them made "Add" re-inspect and stop, forever.
 */
export function isCurrent(ins: Inspected | null, host: string, path: string): ins is Inspected {
  return !!ins && ins.host === host && ins.path === path.trim();
}

/** "Add" may submit with this inspection as is: it is current and found no problems. */
export function canSubmit(ins: Inspected | null, host: string, path: string): boolean {
  return isCurrent(ins, host, path) && ins.result.problems.length === 0;
}
