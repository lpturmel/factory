import { describe, expect, test } from "bun:test";
import type { RunStepStatus, RunSummary, Step } from "../../src/shared/model.ts";
import { doneShare, meterTone, railNode, ringDash, runTrack, stepName, tightestWindow, trackAt, trackWord } from "../../src/data/track.ts";

const run = (o: Partial<RunSummary> = {}): RunSummary => ({
  id: "r1", project: "p", task: "a", title: "A", kind: "task", state: "running", runner: { harness: "codex", model: "default", effort: "high" },
  host: "local", step: "02-build.md", iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
  started_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:05:00Z", finished_at: null, note: "", cost: { usd: null, tokens: null }, ...o,
});

const step = (file: string, when: Step["when"] = "always", kind: Step["kind"] = "agent"): Step => ({
  file, name: stepName(file), kind, role: "r", runner: "inherit", writes: null, verdict: [], on_fail: null, skills: [], secrets: [], when, body: "",
});

const four = [step("01-spec.md"), step("02-build.md"), step("03-review.md"), step("04-approve.md", "always", "human")];

describe("state track", () => {
  test("no run: all todo", () => {
    expect(runTrack(null, four)).toEqual(["todo", "todo", "todo", "todo"]);
  });

  test("queued: all todo", () => {
    expect(runTrack(run({ state: "queued", step: null }), four)).toEqual(["todo", "todo", "todo", "todo"]);
  });

  test("live at step k: earlier segments done, the current one sweeps", () => {
    expect(runTrack(run({ step: "01-spec.md" }), four)).toEqual(["live", "todo", "todo", "todo"]);
    expect(runTrack(run({ step: "03-review.md" }), four)).toEqual(["done", "done", "live", "todo"]);
  });

  test("needs you: ember at the current step, for approval and for secrets", () => {
    expect(runTrack(run({ state: "needs-you", step: "04-approve.md", waiting_on: { human: "approve" } }), four)).toEqual(["done", "done", "done", "needs"]);
    expect(runTrack(run({ state: "waiting-secrets", step: "01-spec.md" }), four)).toEqual(["needs", "todo", "todo", "todo"]);
  });

  test("goal loop queued for its next pass: iris", () => {
    expect(runTrack(run({ kind: "goal", state: "queued", iteration: 3, step: "02-build.md" }), four)).toEqual(["done", "goal", "todo", "todo"]);
    // a first-pass queued goal run is just queued
    expect(runTrack(run({ kind: "goal", state: "queued", iteration: 1, step: null }), four)).toEqual(["todo", "todo", "todo", "todo"]);
  });

  test("paused", () => {
    expect(runTrack(run({ state: "paused", step: "02-build.md" }), four)).toEqual(["done", "paused", "todo", "todo"]);
  });

  test("failed: the last segment reached turns rose", () => {
    expect(runTrack(run({ state: "failed", step: "03-review.md" }), four)).toEqual(["done", "done", "fail", "todo"]);
  });

  test("done: every segment done", () => {
    expect(runTrack(run({ state: "done", step: "04-approve.md" }), four)).toEqual(["done", "done", "done", "done"]);
  });

  test("longer pipelines scale onto four segments; steps for the other kind are skipped", () => {
    const six = [step("01-a.md"), step("02-b.md"), step("03-c.md", "goal"), step("04-d.md"), step("05-e.md"), step("06-f.md")];
    // task kind: 5 relevant steps; step 05 is index 3 → floor(3*4/5) = 2
    expect(trackAt(run({ step: "05-e.md" }), six)).toBe(2);
    expect(trackAt(run({ step: "06-f.md" }), six)).toBe(3);
    expect(trackAt(run({ step: "01-a.md" }), six)).toBe(0);
  });

  test("without the pipeline, the step file's number stands in", () => {
    expect(runTrack(run({ step: "03-review.md" }))).toEqual(["done", "done", "live", "todo"]);
    expect(trackAt(run({ step: "weird.md" }))).toBe(0);
  });
});

describe("track word", () => {
  test("signal per state", () => {
    expect(trackWord(run({ step: "02-build.md" }))).toEqual({ text: "build", tone: "lime" });
    expect(trackWord(run({ kind: "goal", iteration: 3, step: "03-review.md" }))).toEqual({ text: "review ↻3", tone: "lime" });
    expect(trackWord(run({ state: "needs-you", waiting_on: { human: "approve" } })).tone).toBe("ember");
    expect(trackWord(run({ state: "waiting-secrets" }))).toEqual({ text: "grant key", tone: "ember" });
    expect(trackWord(run({ state: "failed", step: "03-review.md" }))).toEqual({ text: "review failed", tone: "rose" });
    expect(trackWord(run({ state: "queued", step: null })).text).toBe("queued");
  });
});

describe("rings and meters", () => {
  test("meters turn ember at 80% or more", () => {
    expect(meterTone(80)).toBe("ember");
    expect(meterTone(95)).toBe("ember");
    expect(meterTone(79.9)).toBe("quiet");
    expect(meterTone(null)).toBe("quiet");
  });

  test("tightestWindow picks the most-used window", () => {
    const w = (label: string, usedPercent: number | null) => ({ label, usedPercent, resetsAt: null });
    expect(tightestWindow([w("5-hour session", 20), w("Weekly", 81), w("Opus", 55)])?.label).toBe("Weekly");
    expect(tightestWindow([w("a", null), w("b", 0)])?.label).toBe("b");
    expect(tightestWindow([w("a", null)])).toBeNull();
    expect(tightestWindow([])).toBeNull();
  });

  test("project ring = done cards ÷ all cards", () => {
    expect(doneShare({ counts: { tasks: { ideas: 1, backlog: 2, doing: 1, review: 0, done: 4 }, running: 0, needsYou: 0 } })).toBe(0.5);
    expect(doneShare({ counts: { tasks: { ideas: 0, backlog: 0, doing: 0, review: 0, done: 0 }, running: 0, needsYou: 0 } })).toBe(0);
  });

  test("ring dash is clamped to 0..1", () => {
    const c = (2 * Math.PI * 6).toFixed(1);
    expect(ringDash(0.5, 6)).toBe(`${(Math.PI * 6).toFixed(1)} ${c}`);
    expect(ringDash(2, 6)).toBe(`${c} ${c}`);
    expect(ringDash(-1, 6)).toBe(`0.0 ${c}`);
    expect(ringDash(NaN, 6)).toBe(`0.0 ${c}`);
  });

  test("rail nodes", () => {
    const s = (state: RunStepStatus["state"]): RunStepStatus => ({ file: "02-build.md", kind: "agent", state, verdict: null, iterations: 1, output: null, summary: [] });
    expect(railNode(s("done"), false)).toBe("done");
    expect(railNode(s("running"), true)).toBe("now");
    expect(railNode(s("waiting"), true)).toBe("now");
    expect(railNode(s("waiting"), false)).toBe("next");
    expect(railNode(s("failed"), false)).toBe("fail");
    expect(railNode(s("skipped"), false)).toBe("skip");
  });
});
