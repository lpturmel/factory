import { claudeWindows, codexWindows } from "../server/harness/providerUsage.ts";
import { expect, test } from "bun:test";
import { progress } from "../web/src/runProgress.ts";
import { claudeAdapter } from "../server/harness/claude.ts";
import { reportUsage, usageWindows } from "../server/harness/usage.ts";

const checks = { iteration: 1, passed: false, checks: [], ranAt: "" };
const retry = {
  iteration: 2,
  stage: "build",
  status: "running",
  specText: "Plan",
  iterations: [{ iteration: 1, checks }],
} as const;

test("a failed attempt skips review and CI and its evidence does not leak into the retry", () => {
  const run = { ...retry, iterations: [...retry.iterations] };
  expect(progress(run, 1).states).toEqual(["Passed", "Passed", "Failed", "Skipped", "Skipped", "—"]);
  expect(progress(run, 2).states).toEqual(["Passed", "Running", "Pending", "Pending", "Pending", "Pending"]);
});

test("passing a goal review still leaves the merge gate open", () => {
  const run = {
    ...retry,
    stage: "merge" as const,
    iterations: [
      {
        iteration: 2,
        checks: { ...checks, iteration: 2, passed: true },
        review: { iteration: 2, verdict: "PASS" as const, summary: "Done", findings: [], reviewedAt: "" },
        ci: {
          iteration: 2,
          passed: true,
          mode: "github" as const,
          headSha: "abcdef1",
          summary: "2 workflow run(s) passed",
          excerpt: "",
          durationMs: 12000,
          ranAt: "",
        },
      },
    ],
  };
  expect(progress({ ...run, status: "ready-for-review" }, 2).states).toEqual([
    "Passed",
    "Passed",
    "Passed",
    "Passed",
    "Passed",
    "Approval",
  ]);
  expect(progress({ ...run, status: "done" }, 2).states[5]).toBe("Merged");
});

test("a failed GitHub CI gate is reflected on the CI step instead of advancing to merge", () => {
  const run = {
    iteration: 2,
    stage: "build" as const,
    status: "running" as const,
    specText: "Plan",
    iterations: [
      {
        iteration: 1,
        checks: { ...checks, iteration: 1, passed: true },
        review: { iteration: 1, verdict: "PASS" as const, summary: "Looks good", findings: [], reviewedAt: "" },
        ci: {
          iteration: 1,
          passed: false,
          mode: "script" as const,
          headSha: "1234567",
          summary: "E2E (control tier) failure",
          excerpt: "e2e/tests/billing.rs:1056",
          durationMs: 60000,
          ranAt: "",
        },
      },
    ],
  };
  expect(progress(run, 1).states).toEqual(["Passed", "Passed", "Passed", "Passed", "Failed", "—"]);
});

test("only valid reported costs and unexpired usage windows are shown", () => {
  const parse = claudeAdapter.createParser();
  expect(parse('{"type":"result","total_cost_usd":1.25}')[0].costUsd).toBe(1.25);
  expect(parse('{"type":"result","total_cost_usd":-1}')[0].costUsd).toBeUndefined();
  const resetsAt = Math.floor(Date.now() / 1000) + 300;
  parse(
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 0.45, resetsAt },
    }),
  );
  reportUsage("claude-code", 110, resetsAt);
  reportUsage("claude-code", 22, 1);
  expect(usageWindows().find((w) => w.harness === "claude-code")?.percent).toBe(45);
});

test("Claude returns distinct, unexpired session and weekly percentages", () => {
  const resets_at = new Date(Date.now() + 60000).toISOString();
  const data = { five_hour: { utilization: 0, resets_at }, seven_day: { utilization: 54, resets_at } };
  expect(claudeWindows(data).map((w) => [w.label, w.percent])).toEqual([
    ["5h", 0],
    ["Weekly", 54],
  ]);
  expect(claudeWindows({ five_hour: { utilization: 60, resets_at: "2020-01-01" } })).toEqual([]);
});
test("Codex uses the actual window length even for a weekly-only plan", () => {
  const event = (percent: number) =>
    JSON.stringify({
      timestamp: new Date().toISOString(),
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          primary: { window_minutes: 10080, used_percent: percent, resets_at: Math.floor(Date.now() / 1000) + 600 },
          secondary: null,
        },
      },
    });
  const records = codexWindows([event(1), event(3), '{"type":"token_count","rate_limits":'].join("\n"));
  expect(records.map((w) => [w.label, w.percent])).toEqual([["Weekly", 3]]);
});
