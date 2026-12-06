import type { HarnessId, UsageWindow } from "../../shared/types.ts";

// Keep only numeric quota metadata, never prompts or credentials.
const windows = new Map<HarnessId, UsageWindow>();
export function reportUsage(harness: HarnessId, percent: unknown, resetSeconds: unknown) {
  if (
    typeof percent !== "number" ||
    !Number.isFinite(percent) ||
    percent < 0 ||
    percent > 100 ||
    typeof resetSeconds !== "number" ||
    !Number.isFinite(resetSeconds) ||
    resetSeconds * 1000 <= Date.now()
  )
    return;
  windows.set(harness, { harness, percent, resetsAt: resetSeconds * 1000, observedAt: Date.now() });
}

export function usageWindows() {
  return [...windows.values()].filter((w) => w.resetsAt > Date.now());
}
