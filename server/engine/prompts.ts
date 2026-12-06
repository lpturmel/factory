import type { CheckRunResult, NamedCheck, ProjectRecord, ReviewResult, TaskMode, TaskRecord } from "../../shared/types.ts";

export function buildSpecPrompt(params: {
  project: ProjectRecord;
  task: TaskRecord;
  mode: TaskMode;
  answeredQuestions?: string;
}): string {
  const { project, task, mode, answeredQuestions } = params;
  const checklist = [...project.verifyItems, ...task.doneWhen];

  return [
    `You are the **Spec Writer** for Factory on project "${project.name}".`,
    `Inspect the repository in the current working directory (read-only — do NOT edit any files) and produce a sharp, concrete implementation spec so the Builder knows exactly what to do.`,
    "",
    `## Task (${mode === "goal" ? "Goal Loop" : "Normal Task"})`,
    `Title: ${task.title}`,
    "",
    task.body || "(No extra body provided.)",
    "",
    ...(mode === "goal" && checklist.length
      ? [
          "## Goal Verification Checklist (ALL items must pass before completion)",
          ...checklist.map((c) => `- [ ] ${c}`),
          "",
        ]
      : []),
    ...(answeredQuestions ? ["## Human Answers to Your Previous Questions", answeredQuestions, ""] : []),
    "## Rules",
    "- Ground every step in actual files and symbols that exist in this repo.",
    "- Bias strongly toward action: make sensible defaults for minor details and list them under `## Assumptions`. Do NOT stall.",
    "- ONLY return `Verdict: NEEDS-INFO` if there is a genuine blocking product/architecture decision with no safe default (at most 3 concrete questions, each with 2–3 bullet options).",
    "- Classify merge scope honestly:",
    "  - `Merge: auto-merge` ONLY for small, low-risk, isolated changes (e.g., typo/copy fixes, localized bug fixes, small self-contained helpers or tests).",
    "  - `Merge: human-review` for new features, multi-file refactors, schema/API/auth/security changes, UI redesigns, or anything non-trivial.",
    "",
    "## Required Output Format (follow these exact header lines at the top)",
    "```",
    "Verdict: READY | NEEDS-INFO",
    "Merge: auto-merge | human-review",
    "Scope-Reason: <one concise sentence explaining why auto-merge or human-review>",
    "```",
    "",
    "Then include concise markdown sections:",
    "- `## Plan` (exact files to touch and concrete changes)",
    "- `## Acceptance Criteria` (verifiable outcomes)",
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
  checks: NamedCheck[];
  previousChecks?: CheckRunResult;
  previousReview?: ReviewResult;
  humanFeedback?: string[];
  screenshotDir: string;
}): string {
  const { project, task, mode, iteration, specText, checks, previousChecks, previousReview, humanFeedback, screenshotDir } =
    params;

  const lines: string[] = [
    `You are the **Builder** for Factory (iteration ${iteration}) on project "${project.name}".`,
    `Work ONLY inside the current git worktree. Implement the spec cleanly, run checks, and commit your work with clear commit message(s). Leave the worktree clean.`,
    "",
    `## Rules`,
    "- Never push, never open/merge PRs, never switch branches, never modify `.factory/` config.",
    "- Never weaken, skip, or delete tests to make checks pass.",
    "- Before finishing, run the project's checks (or `factory check`) and ensure they pass.",
    ...(project.config.visual
      ? [
          `- This is a **visual/UI app**. If you changed visible UI, start the local dev server${project.config.devUrl ? ` (${project.config.devUrl})` : ""}, verify the UI renders cleanly, and capture screenshots with \`factory screenshot <local-url> --name <label>\` (saves to \`${screenshotDir}\`). Stop any background dev server before exiting.`,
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
    lines.push("## Reviewer Feedback From Previous Iteration (FIX EVERY UNCHECKED ITEM)");
    lines.push(`Summary: ${previousReview.summary}`);
    for (const f of previousReview.findings.filter((x) => !x.passed)) {
      lines.push(`- [ ] ${f.item}${f.finding ? ` — ${f.finding}` : ""}`);
    }
    lines.push("");
  }

  if (checks.length) {
    lines.push("## Project Named Checks");
    for (const c of checks) lines.push(`- **${c.name}**: \`${c.command}\``);
    lines.push("");
  }

  lines.push(`## Task: ${task.title} (${mode === "goal" ? "Goal Loop" : "Normal Task"})`);
  lines.push("");
  lines.push("## Approved Spec");
  lines.push(specText);
  lines.push("");
  lines.push("## Required Final Output");
  lines.push("Finish with a short `## What changed` section containing 2–5 crisp bullet points summarizing your changes.");

  return lines.join("\n");
}

export function buildReviewPrompt(params: {
  project: ProjectRecord;
  task: TaskRecord;
  mode: TaskMode;
  iteration: number;
  baseRef: string;
  specText: string;
  checksResult: CheckRunResult | null;
  currentMergePolicy: "auto-merge" | "human-review";
  screenshotDir: string;
}): string {
  const { project, task, mode, iteration, baseRef, specText, checksResult, currentMergePolicy, screenshotDir } = params;
  const checklist = mode === "goal" ? [...project.verifyItems, ...task.doneWhen] : [];

  const lines: string[] = [
    `You are the independent **Reviewer** (higher-tier model) for Factory on project "${project.name}" (iteration ${iteration}).`,
    `You did NOT write this code. Judge the actual git diff (\`git diff ${baseRef}...HEAD\`) objectively and strictly. Do NOT edit or commit source code.`,
    "",
    `## Mode: ${mode === "goal" ? "GOAL LOOP (must verify every single checklist item)" : "NORMAL TASK (code quality, spec adherence, tests)"}`,
    `Task: ${task.title}`,
    "",
  ];

  if (checksResult) {
    lines.push("## Deterministic Engine Checks Already Run (All Green)");
    for (const c of checksResult.checks) {
      lines.push(`- ${c.name}: ${c.passed ? "PASS" : "FAIL"} (${(c.durationMs / 1000).toFixed(1)}s)`);
    }
    lines.push("");
  }

  if (mode === "goal" && checklist.length) {
    lines.push("## Required Goal Checklist (you MUST output one `- [x]` or `- [ ]` line for EVERY item below)");
    for (const item of checklist) lines.push(`- [ ] ${item}`);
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
      `This is a visual/UI project. Ensure clean verification screenshots exist in \`${screenshotDir}\`. If the Builder hasn't captured screenshots for the affected UI views (or you want to independently verify), start the local app${project.config.devUrl ? ` (${project.config.devUrl})` : ""}, run \`factory screenshot <local-url> --name <label>\` (captures 1280px & 390px PNGs into \`${screenshotDir}\`), inspect them, and stop any background server before finishing.`,
    );
    lines.push("");
  }

  lines.push("## Spec");
  lines.push(specText);
  lines.push("");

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
  lines.push("Followed by `## Findings` with one `- [x] <item> — <1-line finding>` or `- [ ] <item> — <actionable file:line fix>` per checklist item.");

  return lines.join("\n");
}
