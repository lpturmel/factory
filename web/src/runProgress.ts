import type { RunDetail, RunStage } from "../../shared/types.ts";

export const stages: RunStage[] = ["spec", "build", "checks", "review", "ci", "merge"];

export function stageLabel(stage: RunStage): string {
  return stage === "ci" ? "CI" : stage[0].toUpperCase() + stage.slice(1);
}

export function progress(
  run: Pick<RunDetail, "iterations" | "iteration" | "stage" | "status" | "specText">,
  iteration: number,
) {
  const record = run.iterations.find((r) => r.iteration === iteration);
  const current = iteration === run.iteration;
  const index = stages.indexOf(run.stage);
  const states = stages.map((stage, j) => {
    if (stage === "checks" && record?.checks) return record.checks.passed ? "Passed" : "Failed";
    if (stage === "review" && record?.review) return record.review.verdict === "PASS" ? "Passed" : "Failed";
    if (stage === "review" && (record?.checks?.passed === false || (!record?.review && record?.ci?.passed === false))) {
      return "Skipped";
    }
    if (stage === "ci" && record?.ci) return record.ci.skipped ? "Skipped" : record.ci.passed ? "Passed" : "Failed";
    if (stage === "ci" && (record?.checks?.passed === false || record?.review?.verdict === "FAIL")) return "Skipped";
    if (stage === "ci" && current && index > j) return "Skipped";
    if (stage === "merge" && current && run.status === "done") return "Merged";
    if (stage === "merge" && current && run.status === "ready-for-review") return "Approval";
    if (current && j === index && run.status !== "ready-for-review" && run.status !== "done") {
      return {
        running: "Running",
        queued: "Queued",
        blocked: "Blocked",
        interrupted: "Paused",
        "needs-input": "Input",
        cancelled: "Stopped",
      }[run.status];
    }
    if (stage === "spec" && (run.specText || record?.buildSummary || record?.checks || record?.ci || index > 0)) return "Passed";
    if (stage === "build" && (record?.buildSummary || record?.checks || record?.review || record?.ci)) return "Passed";
    return current ? "Pending" : "—";
  });
  return { record, states, current };
}
