import { describe, expect, test } from "bun:test";
import type { RunSummary } from "../../src/shared/model.ts";
import { doingVerb, queuePositions, waitingFor } from "../../src/data/runs.ts";

const run = (o: Partial<RunSummary> = {}): RunSummary => ({
  id: "r1", project: "p", task: "a", title: "A", kind: "task", state: "queued", runner: { harness: "codex", model: "default", effort: "high" },
  host: "local", step: null, iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
  started_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:05:00Z", finished_at: null, note: "", ...o,
});

describe("runs page helpers", () => {
  test("doingVerb names the standard steps and capitalises the rest", () => {
    expect(doingVerb("01-spec.md")).toBe("Writing spec");
    expect(doingVerb("02-build.md")).toBe("Building");
    expect(doingVerb("03-review.md")).toBe("Reviewing");
    expect(doingVerb("04-approve.md")).toBe("Approving");
    expect(doingVerb("05-merge.md")).toBe("Merge");
    expect(doingVerb("06-smoke-test.md")).toBe("Smoke test");
    expect(doingVerb(null)).toBe("Starting");
  });
  test("queue positions follow the start order and skip runs that are not queued", () => {
    const pos = queuePositions([
      run({ id: "late", started_at: "2026-12-01T10:09:00Z" }),
      run({ id: "busy", state: "running", started_at: "2026-12-01T09:00:00Z" }),
      run({ id: "early", started_at: "2026-12-01T10:01:00Z" }),
    ]);
    expect([...pos.entries()]).toEqual([["early", 1], ["late", 2]]);
  });
  test("waitingFor counts from the last update", () => {
    const now = Date.parse("2026-12-01T10:14:00Z");
    expect(waitingFor(run(), now)).toBe("waiting 9m");
  });
});
