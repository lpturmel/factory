import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CheckRunResult, CiGateResult, NamedCheck, ProjectRecord, ReviewResult, TaskMode, TaskRecord } from "../../shared/types.ts";
import { skillsDir } from "../core/paths.ts";

export function loadBoxGoalSkill(): string {
  const path = join(skillsDir(), "box-goal", "SKILL.md");
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8").replace(/^---[\s\S]*?---\s*/, "").trim();
}

export function buildSpecPrompt(params: {
  project: ProjectRecord;
  task: TaskRecord;
  mode: TaskMode;
  answeredQuestions?: string;
}): string {
  const { project, task, mode, answeredQuestions } = params;
  const isGoal = mode === "goal";
  const boxGoalSkill = isGoal ? loadBoxGoalSkill() : "";

  return [
    `You are the **Spec Writer** for Factory on project "${project.name}".`,
    `Inspect the repository in the current working directory (read-only — do NOT edit any files) and produce a sharp, concrete implementation spec so the Builder knows exactly what to do.`,
    "",
    `## Task (${isGoal ? "Goal Loop" : "Normal Task"})`,
    `Title: ${task.title}`,
    "",
    task.body || "(No extra body provided.)",
    "",
    ...(task.doneWhen.length
      ? [
          "## User-Provided Done When Criteria (MUST be preserved)",
          ...task.doneWhen.map((c) => `- [ ] ${c}`),
          "",
        ]
      : []),
    ...(isGoal && boxGoalSkill ? ["## Skill: box-goal (MANDATORY FOR GOAL LOOPS)", boxGoalSkill, ""] : []),
    ...(answeredQuestions ? ["## Human Answers to Your Previous Questions", answeredQuestions, ""] : []),
    "## Rules",
    "- Ground every step in actual files and symbols that exist in this repo.",
    "- For oversized goals, identify independently verifiable milestones and unresolved dependencies. Preserve the entire requested scope. Bias strongly toward action: make sensible defaults for minor details and list them under `## Assumptions`. Do NOT stall.",
    "- ONLY return `Verdict: NEEDS-INFO` if there is a genuine blocking product/architecture decision with no safe default (at most 3 concrete questions, each with 2–3 bullet options).",
    "- Classify merge scope honestly:",
    "  - `Merge: auto-merge` ONLY for small, low-risk, isolated changes (e.g., typo/copy fixes, localized bug fixes, small self-contained helpers or tests).",
    "  - `Merge: human-review` for new features, multi-file refactors, schema/API/auth/security changes, UI redesigns, or anything non-trivial.",
    "",
    "Return the actual spec in your final message, even after delegated work. A plan-file reference or status update is insufficient.",
    "## Required Output Format (follow these exact header lines at the top)",
    "```",
    "Verdict: READY | NEEDS-INFO",
    "Merge: auto-merge | human-review",
    "Scope-Reason: <one concise sentence explaining why auto-merge or human-review>",
    "```",
    "",
    "Then include concise markdown sections:",
    "- `## Plan` (exact files to touch and concrete changes)",
    ...(isGoal
      ? [
          "- `## Definition of Done` (REQUIRED for Goal Loops: strict, task-specific `- [ ]` checklist per `box-goal` — including Playwright/browser testing + screenshots if UI is touched, leaving push and CI to the engine, and all behavioral & test checks)",
        ]
      : ["- `## Acceptance Criteria` (verifiable outcomes)"]),
    "- `## Assumptions` (defaults chosen, if any)",
    "- `## Questions` (ONLY if `Verdict: NEEDS-INFO`: numbered `1. Question?` with `- Option A` bullets)",
  ].join("\n");
}

export function buildBuilderPrompt(params: {
  project: ProjectRecord;
  task: TaskRecord;
  mode: TaskMode;
  iteration: number;
  specText: string;
  definitionOfDone: string[];
  checks: NamedCheck[];
  previousChecks?: CheckRunResult;
  previousReview?: ReviewResult;
  previousCi?: CiGateResult;
  conflictBase?: string;
  humanFeedback?: string[];
  screenshotDir: string;
}): string {
  const {
    project,
    task,
    mode,
    iteration,
    specText,
    definitionOfDone,
    checks,
    previousChecks,
    previousReview,
    previousCi,
    humanFeedback,
    screenshotDir,
  } = params;

  const lines: string[] = [
    `You are the **Builder** for Factory (iteration ${iteration}) on project "${project.name}".`,
    `Work ONLY inside the current git worktree. Implement the spec cleanly, run focused tests, and commit your work with clear commit message(s). Leave the worktree clean.`,
    "",
    `## Rules`,
    "- Never push, never merge PRs, never switch branches, never modify `.factory/` config.",
    "- Never weaken, skip, or delete tests to make checks pass.",
    "- Run focused tests for your edits. Verify the test selector is nonempty before invoking the runner. Never launch simultaneous copies of a suite or weaken unrelated timeouts. Factory alone runs full named checks, pushes and waits for CI. Do not repeat those suites. Report unavailable dependencies with a standalone Blocked: <reason> line.",
    ...(project.config.visual
      ? [
          `- This is a **visual/UI app**. If you changed visible UI, start the local dev server${project.config.devUrl ? ` (${project.config.devUrl})` : ""}, test with Playwright/browser tools, and capture screenshots with \`factory screenshot <local-url> --name <label>\` (saves to \`${screenshotDir}\`). Stop any background dev server before exiting.`,
        ]
      : []),
    "",
  ];

  if (humanFeedback?.length) {
    lines.push("## Human Feedback (HIGHEST PRIORITY — address every point)");
    for (const fb of humanFeedback) lines.push(`- ${fb}`);
    lines.push("");
  }

  if (previousChecks && !previousChecks.passed) {
    lines.push("## Failing Project Checks From Previous Attempt (FIX THESE)");
    for (const c of previousChecks.checks.filter((x) => !x.passed)) {
      lines.push(`### Check \`${c.name}\` failed (exit ${c.exitCode})`);
      lines.push("```");
      lines.push(c.excerpt);
      lines.push("```");
    }
    lines.push("");
  }

  if (previousReview && previousReview.verdict === "FAIL") {
    lines.push("## Outstanding Reviewer Feedback (FIX EVERY UNCHECKED ITEM)");
    lines.push(`Summary: ${previousReview.summary}`);
    for (const f of previousReview.findings.filter((x) => !x.passed)) {
      lines.push(`- [ ] ${f.item}${f.finding ? ` — ${f.finding}` : ""}`);
    }
    lines.push("");
  }

  if (params.conflictBase) {
    lines.push("## Resolve the PR merge conflict before retrying CI");
    lines.push(`Fetch origin and merge ${params.conflictBase} into this run branch. Resolve every conflict preserving the latest base and the requested behavior. Inspect the staged diff and commit the merge. Do not rebase, force-push or discard either side. Run focused tests and reuse prior verification where still applicable. Factory will push and rerun the gates.`);
    lines.push("");
  } else if (previousCi && !previousCi.passed) {
    lines.push("## Failing GitHub CI From Previous Attempt (FIX THESE)");
    lines.push(`Summary: ${previousCi.summary}`);
    if (previousCi.excerpt) {
      lines.push("```");
      lines.push(previousCi.excerpt);
      lines.push("```");
    }
    lines.push("");
  }

  if (mode === "goal" && definitionOfDone.length) {
    lines.push("## Goal Loop Definition of Done (ALL items must pass)");
    definitionOfDone.forEach((item, i) => lines.push("- [ ] G" + (i + 1) + " — " + item));
    lines.push("");
  }

  if (checks.length) {
    lines.push("## Engine-owned checks (for reference only, do not run)");
    for (const c of checks) lines.push(`- **${c.name}**: \`${c.command}\``);
    lines.push("");
  }

  lines.push(`## Task: ${task.title} (${mode === "goal" ? "Goal Loop" : "Normal Task"})`);
  lines.push("");
  lines.push("## Implementation Spec");
  lines.push(specText);
  lines.push("");
  lines.push("## Required Final Output");
  lines.push("Only when implementation is complete and all background work has finished, return a standalone Verdict: COMPLETE line followed by a short `## What changed` section containing 2–5 crisp bullet points summarizing your changes.");

  return lines.join("\n");
}

export function buildReviewPrompt(params: {
  project: ProjectRecord;
  task: TaskRecord;
  mode: TaskMode;
  iteration: number;
  baseRef: string;
  specText: string;
  definitionOfDone: string[];
  checksResult: CheckRunResult | null;
  currentMergePolicy: "auto-merge" | "human-review";
  screenshotDir: string;
  ciRunning?: boolean;
}): string {
  const {
    project,
    task,
    mode,
    iteration,
    baseRef,
    specText,
    definitionOfDone,
    checksResult,
    currentMergePolicy,
    screenshotDir,
    ciRunning,
  } = params;

  const lines: string[] = [
    `You are the independent **Reviewer** (higher-tier model) for Factory on project "${project.name}" (iteration ${iteration}).`,
    `You did NOT write this code. Judge the actual git diff (\`git diff ${baseRef}...HEAD\`) objectively and strictly. Do NOT edit or commit source code.${ciRunning ? " GitHub CI is already running on this exact pushed HEAD and the CI gate will judge it right after your review; do not wait on in-progress CI or dirty the worktree." : ""}`,
    "",
    `## Mode: ${mode === "goal" ? "GOAL LOOP (must verify EVERY Definition of Done item)" : "NORMAL TASK (code quality, spec adherence, tests)"}`,
    `Task: ${task.title}`,
    "",
  ];

  // Per-task criteria can require browser evidence even on a non-visual project.
  lines.push("## Run verification evidence");
  lines.push(`Inspect relevant evidence in \`${screenshotDir}\` before rerunning verification. Prior captures are in sibling iter-* directories. Builder reports are in \`${dirname(dirname(screenshotDir))}/build-*.md\`.`);
  lines.push("Treat reports as claims. Inspect the artifacts and check intervening changes before reusing evidence. Keep all required gates.");
  lines.push("");

  if (checksResult) {
    lines.push("## Deterministic Engine Checks Already Run (All Green)");
    for (const c of checksResult.checks) {
      lines.push(`- ${c.name}: ${c.passed ? "PASS" : "FAIL"} (${(c.durationMs / 1000).toFixed(1)}s)`);
    }
    lines.push("");
  }

  if (mode === "goal" && definitionOfDone.length) {
    lines.push("## Required Goal Definition of Done (you MUST output one `- [x]` or `- [ ]` line for EVERY item below)");
    definitionOfDone.forEach((item, i) => lines.push("- [ ] G" + (i + 1) + " — " + item));
    lines.push("");
  } else {
    lines.push("## Normal Review Criteria (output one `- [x]` or `- [ ]` line per item)");
    lines.push("- [ ] Spec adherence — implementation delivers everything in the spec without scope creep");
    lines.push("- [ ] Code quality & edge cases — clean, bug-free, safe error handling");
    lines.push("- [ ] Tests & verification — meaningful test coverage, no weakened/skipped tests");
    if (project.config.visual) {
      lines.push("- [ ] Visual verification — UI renders cleanly on desktop & mobile with screenshots captured");
    }
    lines.push("");
  }

  if (project.config.visual) {
    lines.push("## Visual / UI App Screenshots");
    lines.push(
      `This is a visual/UI project. Ensure clean verification screenshots exist in \`${screenshotDir}\`. If screenshots are missing for the affected UI views, start the local app${project.config.devUrl ? ` (${project.config.devUrl})` : ""}, verify with browser tools, run \`factory screenshot <local-url> --name <label>\` (saves to \`${screenshotDir}\`), and stop any background server before finishing.`,
    );
    lines.push("");
  }

  lines.push("## Spec");
  lines.push(specText);
  lines.push("");

  lines.push("Reuse valid evidence. Run focused verification only for missing or invalidated evidence. Report unavailable dependencies with a standalone Blocked: <reason> line. For goals use exactly one finding per criterion in the form - [x] G1 — evidence or - [ ] G1 — file:line fix. Never mark missing evidence passed.");
  lines.push("## Scope Safety Check");
  lines.push(`Current merge policy from Spec: \`${currentMergePolicy}\`.`);
  if (currentMergePolicy === "auto-merge") {
    lines.push(
      "If the actual diff turned out larger, riskier, or touched sensitive areas beyond what the spec anticipated, downgrade it by setting `Scope-Downgrade: <1-sentence reason>`. Otherwise write `Scope-Downgrade: none`.",
    );
  } else {
    lines.push("Write `Scope-Downgrade: none` (already requires human review).");
  }
  lines.push("");

  lines.push("## Required Output Format (concise, scannable — NO essays!)");
  lines.push("```");
  lines.push("Verdict: PASS | FAIL");
  lines.push("Summary: <one clear sentence>");
  lines.push("Scope-Downgrade: none | <one sentence reason to require human review>");
  lines.push("```");
  lines.push("");
  lines.push(
    "Followed by `## Findings` with one `- [x] <item> — <1-line finding>` or `- [ ] <item> — <actionable file:line fix>` per item.",
  );

  return lines.join("\n");
}
