import { describe, expect, test } from "bun:test";
import type { RunState, RunSummary } from "../../src/shared/model.ts";
import { ALERT_PREFS_KEY, DEFAULT_ALERT_PREFS, collapse, readAlertPrefs, runAlerts, runStates, writeAlertPrefs } from "../../src/data/alerts.ts";

const run = (o: Partial<RunSummary> = {}): RunSummary => ({
  id: "r1", project: "p", task: "a", title: "A", kind: "task", state: "queued", runner: { harness: "codex", model: "default", effort: "high" },
  host: "local", step: null, iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
  started_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:05:00Z", finished_at: null, note: "", cost: { usd: null, tokens: null }, ...o,
});
const was = (state: RunState, id = "r1") => new Map<string, RunState>([[id, state]]);
const kinds = (prev: Map<string, RunState> | null, next: RunSummary[]) => runAlerts(prev, next).map((a) => `${a.kind}:${a.title}`);

describe("runAlerts", () => {
  test("the first load never alerts", () => {
    expect(runAlerts(null, [run({ state: "needs-you", waiting_on: { human: "approve" } }), run({ id: "r2", state: "done" })])).toEqual([]);
  });

  test("needs-you is a review when a human is awaited, else a plain needs-you", () => {
    expect(kinds(was("running"), [run({ state: "needs-you", waiting_on: { human: "04-approve.md" } })])).toEqual(["review:Review needed"]);
    expect(kinds(was("running"), [run({ state: "needs-you" })])).toEqual(["needs-you:Needs you"]);
  });

  test("waiting for a secret needs you", () => {
    expect(kinds(was("running"), [run({ state: "waiting-secrets", waiting_on: { secrets: ["X"] } })])).toEqual(["needs-you:Secret needed"]);
  });

  test("done and failed alert", () => {
    expect(kinds(was("running"), [run({ state: "done" })])).toEqual(["done:Run finished"]);
    expect(kinds(was("running"), [run({ state: "failed" })])).toEqual(["failed:Run failed"]);
  });

  test("cancelled, paused and running stay silent", () => {
    expect(kinds(was("running"), [run({ state: "cancelled" })])).toEqual([]);
    expect(kinds(was("running"), [run({ state: "paused" })])).toEqual([]);
    expect(kinds(was("queued"), [run({ state: "running" })])).toEqual([]);
  });

  test("an unchanged state alerts only once across polls", () => {
    const first = [run({ state: "running" })];
    const second = [run({ state: "done" })];
    let prev = runStates(first);
    expect(kinds(prev, second)).toEqual(["done:Run finished"]);
    prev = runStates(second);
    expect(kinds(prev, second)).toEqual([]);
    expect(kinds(prev, [run({ state: "done", updated_at: "2026-12-01T11:00:00Z" })])).toEqual([]);
  });

  test("a run missing from prev counts as queued", () => {
    expect(kinds(new Map(), [run({ id: "new", state: "done" })])).toEqual(["done:Run finished"]);
    expect(kinds(new Map(), [run({ id: "new", state: "queued" })])).toEqual([]);
  });

  test("the body names the title and project and caps a long note", () => {
    const [a] = runAlerts(was("running"), [run({ state: "failed", title: "Add bells", project: "factory", note: "x".repeat(400) })]);
    expect(a.run).toBe("r1");
    expect(a.project).toBe("factory");
    const [head, note] = a.body.split("\n");
    expect(head).toBe("Add bells · factory");
    expect(note.length).toBeLessThanOrEqual(140);
    expect(note.endsWith("…")).toBe(true);
    const [b] = runAlerts(was("running"), [run({ state: "done", title: "T", project: "p" })]);
    expect(b.body).toBe("T · p");
  });

  test("more than three alerts collapse into one summary; three do not", () => {
    const three = ["a", "b", "c"].map((id) => run({ id, state: "done" }));
    expect(runAlerts(new Map(three.map((r) => [r.id, "running"])), three)).toHaveLength(3);
    const four = [...three, run({ id: "d", state: "needs-you", waiting_on: { human: "x" } })];
    const out = runAlerts(new Map(four.map((r) => [r.id, "running"])), four);
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe("4 runs need attention");
    expect(out[0].body).toBe("1 need you · 3 finished");
    expect(out[0].kind).toBe("needs-you");
    expect(out[0].run).toBe("");
  });

  test("collapse leaves short lists alone", () => {
    expect(collapse([])).toEqual([]);
  });
});

describe("alert prefs", () => {
  const fake = (init: Record<string, string> = {}) => {
    const m = new Map(Object.entries(init));
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m };
  };
  const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };

  test("defaults when storage is empty, corrupt or throwing", () => {
    expect(DEFAULT_ALERT_PREFS).toEqual({ sound: true, system: false });
    expect(readAlertPrefs(fake())).toEqual(DEFAULT_ALERT_PREFS);
    expect(readAlertPrefs(fake({ [ALERT_PREFS_KEY]: "{nope" }))).toEqual(DEFAULT_ALERT_PREFS);
    expect(readAlertPrefs(fake({ [ALERT_PREFS_KEY]: "null" }))).toEqual(DEFAULT_ALERT_PREFS);
    expect(readAlertPrefs(fake({ [ALERT_PREFS_KEY]: '{"sound":"yes"}' }))).toEqual(DEFAULT_ALERT_PREFS);
    expect(readAlertPrefs(throwing)).toEqual(DEFAULT_ALERT_PREFS);
    expect(readAlertPrefs(undefined)).toEqual(DEFAULT_ALERT_PREFS);
    expect(() => writeAlertPrefs({ sound: false, system: true }, throwing)).not.toThrow();
  });

  test("round-trips through storage", () => {
    const s = fake();
    writeAlertPrefs({ sound: false, system: true }, s);
    expect(s.m.get(ALERT_PREFS_KEY)).toBe('{"sound":false,"system":true}');
    expect(readAlertPrefs(s)).toEqual({ sound: false, system: true });
  });
});
