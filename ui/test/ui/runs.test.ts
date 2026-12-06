import { describe, expect, test } from "bun:test";
import type { RunSummary, Step } from "../../src/shared/model.ts";
import { doingVerb, queuePositions, trackLabels, waitingFor } from "../../src/data/runs.ts";

const run = (o: Partial<RunSummary> = {}): RunSummary => ({
  id: "r1", project: "p", task: "a", title: "A", kind: "task", state: "queued", runner: { harness: "codex", model: "default", effort: "high" },
  host: "local", step: null, iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
  started_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:05:00Z", finished_at: null, note: "", cost: { usd: null, tokens: null }, ...o,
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

  test("trackLabels places each step name against the current segment", () => {
    const at = (r: RunSummary, st?: Step[]) => trackLabels(r, st).map((l) => `${l.name}:${l.at}`);
    expect(at(run({ state: "needs-you", step: "04-approve.md" }))).toEqual(["spec:past", "build:past", "review:past", "approve:now"]);
    expect(at(run({ state: "waiting-secrets", step: "02-build.md" }))).toEqual(["spec:past", "build:now", "review:next", "approve:next"]);
    expect(at(run({ state: "queued" }))).toEqual(["spec:now", "build:next", "review:next", "approve:next"]);
    expect(at(run({ state: "done", step: "04-approve.md" }))).toEqual(["spec:past", "build:past", "review:past", "approve:past"]);
  });

  test("trackLabels names a 4-step pipeline's own steps, and keeps the standard four otherwise", () => {
    const step = (file: string, when: Step["when"] = "always"): Step => ({ file, name: file, kind: "agent", role: "", runner: "inherit", writes: null, verdict: [], on_fail: null, skills: [], secrets: [], when, body: "" });
    const four = [step("01-plan.md"), step("02-code.md"), step("03-check.md"), step("04-ship.md"), step("05-loop.md", "goal")];
    expect(trackLabels(run({ state: "needs-you", step: "03-check.md" }), four).map((l) => `${l.name}:${l.at}`)).toEqual(["plan:past", "code:past", "check:now", "ship:next"]);
    const five = [...four.slice(0, 4), step("05-merge.md")];
    expect(trackLabels(run({ state: "needs-you", step: "05-merge.md" }), five).map((l) => l.name)).toEqual(["spec", "build", "review", "approve"]);
  });
});
