import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localHost } from "../server/core/host.ts";
import { onboardProject, getProject } from "../server/projects/store.ts";
import { createTask, getTask, updateTask } from "../server/projects/backlog.ts";
import { FactoryEngine } from "../server/engine/engine.ts";
import { loadRunDetail, reconcileInterruptedRuns, updateRun } from "../server/engine/store.ts";
import { buildPrBody } from "../server/git/merge.ts";
import type { TurnSpec } from "../server/harness/types.ts";

// Valid minimal 1x1 PNG bytes for testing visual screenshot persistence
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

async function makeTempGitRepo(rootDir: string, name: string): Promise<string> {
  const repoDir = join(rootDir, name);
  await localHost.exec(["git", "init", "-b", "main", repoDir]);
  await localHost.exec(["git", "config", "user.email", "test@factory.local"], { cwd: repoDir });
  await localHost.exec(["git", "config", "user.name", "Factory Test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "README.md"), "# Demo\n", "utf8");
  writeFileSync(join(repoDir, "value.txt"), "initial\n", "utf8");
  await localHost.exec(["git", "add", "-A"], { cwd: repoDir });
  await localHost.exec(["git", "commit", "-m", "initial commit"], { cwd: repoDir });
  return repoDir;
}

describe("FactoryEngine end-to-end state machine", () => {
  let tmpRoot = "";
  let prevFactoryHome: string | undefined;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "factory-e2e-"));
    prevFactoryHome = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(tmpRoot, "home");
    process.env.FACTORY_SECRETS_BACKEND = "file";
  });

  afterEach(() => {
    if (prevFactoryHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = prevFactoryHome;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeEngine(handler: (spec: TurnSpec) => Promise<string> | string) {
    return new FactoryEngine({
      getProject,
      getTask,
      updateTaskStatus: async (p, t, status, runId) => {
        await updateTask(p, t, { status, ...(runId ? { latestRunId: runId } : {}) });
      },
      executeTurn: async (spec) => ({
        exitCode: 0,
        sessionId: "sess-1",
        finalText: await handler(spec),
        allText: "",
        pid: 999999,
      }),
    });
  }

  test("Normal task with auto-merge runs Spec -> Build -> Checks -> Review -> Local Auto-Merge", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "small-repo");
    writeFileSync(join(repoDir, "verify.sh"), 'test . -ef "$FACTORY_WORKTREE" && ! test . -ef "$FACTORY_PROJECT_ROOT" && test -d "$FACTORY_OUT_DIR" && grep -q updated value.txt\n', "utf8");
    const proj = await onboardProject({
      path: repoDir,
      backlog: "local",
      checks: [{ name: "verify-file", command: 'bash "$FACTORY_PROJECT_ROOT/verify.sh"' }],
    });
    const task = await createTask(proj.slug, { title: "Update value file", body: "Change value.txt to updated" });

    const calls: string[] = [];
    const engine = makeEngine((spec) => {
      if (spec.prompt.includes("Spec Writer")) {
        calls.push("spec");
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Tiny 1-line edit.\n\n## Plan\n- Update value.txt";
      }
      if (spec.prompt.includes("Builder")) {
        calls.push("build");
        writeFileSync(join(spec.cwd, "value.txt"), "updated\n", "utf8");
        return "## What changed\n- Updated value.txt";
      }
      calls.push("review");
      return "Verdict: PASS\nSummary: Clean 1-line change.\nScope-Downgrade: none\n\n- [x] Spec adherence — exact match";
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug, mode: "normal" });
    await engine.waitForRun(summary.id);

    const detail = loadRunDetail(summary.id)!;
    expect(calls).toEqual(["spec", "build", "review"]);
    expect(detail.status).toBe("done");
    expect(detail.mergedVia).toBe("auto-merged");
    expect(detail.checksPassed).toBe(1);
    expect(detail.checksTotal).toBe(1);
    expect(readFileSync(join(repoDir, "value.txt"), "utf8").trim()).toBe("updated");
    expect(getTask(proj.slug, task.slug)?.status).toBe("done");
  });

  test("Failing check bounces straight back to Builder without wasting a Reviewer turn", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "check-loop");
    const proj = await onboardProject({
      path: repoDir,
      backlog: "local",
      checks: [{ name: "check-ok", command: "grep -q fixed value.txt" }],
    });
    const task = await createTask(proj.slug, { title: "Fix check", body: "Write fixed" });

    const calls: string[] = [];
    let buildAttempt = 0;
    const engine = makeEngine((spec) => {
      if (spec.prompt.includes("Spec Writer")) {
        calls.push("spec");
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Small fix.";
      }
      if (spec.prompt.includes("Builder")) {
        buildAttempt++;
        calls.push(`build-${buildAttempt}`);
        writeFileSync(join(spec.cwd, "value.txt"), buildAttempt === 1 ? "broken\n" : "fixed\n", "utf8");
        return "## What changed\n- Attempt " + buildAttempt;
      }
      calls.push("review");
      return "Verdict: PASS\nSummary: Fixed cleanly.\nScope-Downgrade: none\n\n- [x] Tests — green";
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    // Notice Reviewer was ONLY called once after build-2 passed checks!
    expect(calls).toEqual(["spec", "build-1", "build-2", "review"]);
    const detail = loadRunDetail(summary.id)!;
    expect(detail.status).toBe("done");
    expect(detail.iteration).toBe(2);
  });

  test("Visual app with human-review pauses in ready-for-review with persisted screenshots and merges on Approve", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "ui-app");
    const proj = await onboardProject({
      path: repoDir,
      backlog: "local",
      visual: true,
      checks: [{ name: "smoke", command: "test -f value.txt" }],
    });
    const task = await createTask(proj.slug, { title: "Redesign dashboard header", body: "New header layout" });

    const engine = makeEngine((spec) => {
      if (spec.prompt.startsWith("You are the **Spec Writer**")) {
        return "Verdict: READY\nMerge: human-review\nScope-Reason: Visual header redesign across main layout.";
      }
      if (spec.prompt.startsWith("You are the **Builder**")) {
        writeFileSync(join(spec.cwd, "value.txt"), "new-header\n", "utf8");
        const shotDir = spec.env?.FACTORY_SCREENSHOT_DIR;
        if (shotDir) writeFileSync(join(shotDir, "header-1280.png"), TINY_PNG);
        return "## What changed\n- Built new header component";
      }
      return "Verdict: PASS\nSummary: Header looks crisp.\nScope-Downgrade: none\n\n- [x] Visual check — verified at 1280px";
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    const waiting = loadRunDetail(summary.id)!;
    expect(waiting.status).toBe("ready-for-review");
    expect(waiting.scopeReason).toContain("Visual header redesign");
    expect(waiting.screenshots).toHaveLength(1);
    expect(waiting.screenshots[0].label).toBe("Header 1280px");
    expect(getTask(proj.slug, task.slug)?.status).toBe("review");

    // Verify PR body builder embeds Visual Checks cleanly when prUrl is present
    const prMd = buildPrBody({
      taskTitle: waiting.taskTitle,
      mode: waiting.mode,
      scopeReason: waiting.scopeReason,
      mergePolicy: "human-review",
      whatChanged: waiting.whatChanged,
      checks: waiting.latestChecks,
      review: waiting.latestReview,
      diff: waiting.diffSummary,
      screenshots: [{ ...waiting.screenshots[0], prUrl: "https://github.com/acme/ui/blob/factory-screenshots/run/shot.png?raw=true" }],
      issueNumber: 42,
    });
    expect(prMd).toContain("## Visual Checks");
    expect(prMd).toContain("![Header 1280px](https://github.com/acme/ui/blob/factory-screenshots/run/shot.png?raw=true)");
    expect(prMd).toContain("Closes #42");

    // Now human approves and merges!
    const approved = await engine.approveAndMerge(summary.id);
    expect(approved.status).toBe("done");
    expect(approved.mergedVia).toBe("approved");
    expect(readFileSync(join(repoDir, "value.txt"), "utf8").trim()).toBe("new-header");
    expect(getTask(proj.slug, task.slug)?.status).toBe("done");
  });

  test("Goal Loop uses box-goal skill to define per-goal Definition of Done and iterates until all pass", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "goal-repo");
    const proj = await onboardProject({
      path: repoDir,
      backlog: "local",
      checks: [{ name: "always-ok", command: "true" }],
    });
    const task = await createTask(proj.slug, {
      title: "Ship full goal",
      mode: "goal",
      doneWhen: ["Item C verified"],
    });

    let sawBoxGoalSkill = false;
    let reviewCalls = 0;
    const engine = makeEngine((spec) => {
      if (spec.prompt.startsWith("You are the **Spec Writer**")) {
        sawBoxGoalSkill = spec.prompt.includes("Skill: box-goal") && spec.prompt.includes("Playwright");
        return [
          "Verdict: READY",
          "Merge: auto-merge",
          "Scope-Reason: Covered by per-goal Definition of Done.",
          "",
          "## Definition of Done",
          "- [ ] Item A verified via Playwright with screenshots",
          "- [ ] Item B CI checks pass",
        ].join("\n");
      }
      if (spec.prompt.startsWith("You are the **Builder**")) {
        writeFileSync(join(spec.cwd, "value.txt"), `iter-${reviewCalls + 1}\n`, "utf8");
        return "## What changed\n- Progress toward goal";
      }
      reviewCalls++;
      if (reviewCalls === 1) {
        return [
          "Verdict: FAIL",
          "Summary: Item C still missing.",
          "Scope-Downgrade: none",
          "- [x] Item A verified via Playwright with screenshots — ok",
          "- [x] Item B CI checks pass — ok",
          "- [ ] Item C verified — missing implementation",
        ].join("\n");
      }
      return [
        "Verdict: PASS",
        "Summary: All 3 per-goal Definition of Done items verified.",
        "Scope-Downgrade: none",
        "- [x] Item A verified via Playwright with screenshots — ok",
        "- [x] Item B CI checks pass — ok",
        "- [x] Item C verified — implemented and verified",
      ].join("\n");
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug, mode: "goal" });
    await engine.waitForRun(summary.id);

    const detail = loadRunDetail(summary.id)!;
    expect(sawBoxGoalSkill).toBe(true);
    expect(reviewCalls).toBe(2);
    expect(detail.status).toBe("done");
    expect(detail.definitionOfDone).toEqual([
      "Item A verified via Playwright with screenshots",
      "Item B CI checks pass",
      "Item C verified",
    ]);
    expect(detail.checklistPassed).toBe(3);
    expect(detail.checklistTotal).toBe(3);
  });

  test("Reviewer one-way scope downgrade moves auto-merge run to human-review", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "downgrade-repo");
    const proj = await onboardProject({ path: repoDir, backlog: "local", checks: [] });
    const task = await createTask(proj.slug, { title: "Small refactor" });

    const engine = makeEngine((spec) => {
      if (spec.prompt.includes("Spec Writer")) {
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Thought to be tiny.";
      }
      if (spec.prompt.includes("Builder")) {
        writeFileSync(join(spec.cwd, "value.txt"), "big-diff\n", "utf8");
        return "## What changed\n- Refactored core engine";
      }
      return [
        "Verdict: PASS",
        "Summary: Code is good, but scope grew.",
        "Scope-Downgrade: Touched core persistence layer beyond initial estimate.",
        "- [x] Spec adherence — ok",
      ].join("\n");
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    const detail = loadRunDetail(summary.id)!;
    expect(detail.status).toBe("ready-for-review");
    expect(detail.downgradedByReviewer).toBe(true);
    expect(detail.scopeReason).toContain("persistence layer");
  });

  test("Spec Writer NEEDS-INFO pauses and resumes cleanly when answered", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "spec-q-repo");
    const proj = await onboardProject({ path: repoDir, backlog: "local", checks: [] });
    const task = await createTask(proj.slug, { title: "Ambiguous feature" });

    let specCalls = 0;
    const engine = makeEngine((spec) => {
      if (spec.prompt.includes("Spec Writer")) {
        specCalls++;
        if (specCalls === 1) {
          return "Verdict: NEEDS-INFO\nMerge: human-review\nScope-Reason: New feature.\n\n## Questions\n1. Which format?\n- JSON\n- CSV";
        }
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Simple JSON exporter.";
      }
      if (spec.prompt.includes("Builder")) {
        writeFileSync(join(spec.cwd, "value.txt"), "json\n", "utf8");
        return "## What changed\n- Added JSON export";
      }
      return "Verdict: PASS\nSummary: Clean.\nScope-Downgrade: none\n- [x] Spec — matches";
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    const paused = loadRunDetail(summary.id)!;
    expect(paused.status).toBe("needs-input");
    expect(paused.questions).toHaveLength(1);
    expect(paused.questions[0].options).toEqual(["JSON", "CSV"]);

    await engine.answerQuestions(summary.id, "Use JSON");
    await engine.waitForRun(summary.id);

    const done = loadRunDetail(summary.id)!;
    expect(done.status).toBe("done");
    expect(existsSync(join(repoDir, "value.txt"))).toBe(true);
  });

  test("reconcileInterruptedRuns recovers orphaned running tasks after restart", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "crash-repo");
    const proj = await onboardProject({ path: repoDir, backlog: "local", checks: [] });
    const task = await createTask(proj.slug, { title: "Crash test" });

    const engine = makeEngine((spec) => {
      if (spec.prompt.includes("Spec Writer")) {
        return "Verdict: NEEDS-INFO\nMerge: human-review\nScope-Reason: Wait.\n\n## Questions\n1. Wait?\n- Yes";
      }
      return "";
    });
    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    // Simulate a server crash mid-build with a non-existent PID
    await updateRun(proj.slug, summary.id, (d) => {
      d.status = "running";
      d.stage = "build";
      d.activePid = 99999999;
    });

    const count = await reconcileInterruptedRuns();
    expect(count).toBe(1);
    const recovered = loadRunDetail(summary.id)!;
    expect(recovered.status).toBe("interrupted");
    expect(recovered.blockerReason).toContain("build");
  });

  test("ignores legacy v3 run.md files instead of marking them interrupted", async () => {
    const legacyDir = join(process.env.FACTORY_HOME!, "runs", "legacy-proj", "legacy-run-1");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      join(legacyDir, "run.md"),
      "---\nid: legacy-run-1\nproject: legacy-proj\ntask: old-task\nstate: done\n---\n\n- done\n",
      "utf8",
    );

    const count = await reconcileInterruptedRuns();
    expect(count).toBe(0);
    expect(loadRunDetail("legacy-run-1")).toBeNull();
  });

  test("Reviewer harness error blocks immediately with real error and resumes at review without re-running build", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "rate-limit-review");
    const proj = await onboardProject({
      path: repoDir,
      backlog: "local",
      checks: [{ name: "always-ok", command: "true" }],
    });
    const task = await createTask(proj.slug, { title: "Rate limit resilience", mode: "goal", doneWhen: ["Check A"] });

    const calls: string[] = [];
    let reviewAttempt = 0;
    const engine = new FactoryEngine({
      getProject,
      getTask,
      updateTaskStatus: async (p, t, status, runId) => {
        await updateTask(p, t, { status, ...(runId ? { latestRunId: runId } : {}) });
      },
      executeTurn: async (spec) => {
        if (spec.prompt.startsWith("You are the **Spec Writer**")) {
          calls.push("spec");
          return {
            exitCode: 0,
            finalText: "Verdict: READY\nMerge: auto-merge\nScope-Reason: Small fix.\n\n## Definition of Done\n- [ ] Check A",
            allText: "",
            pid: 999999,
          };
        }
        if (spec.prompt.startsWith("You are the **Builder**")) {
          calls.push("build");
          writeFileSync(join(spec.cwd, "value.txt"), "built\n", "utf8");
          return { exitCode: 0, finalText: "## What changed\n- Built feature", allText: "", pid: 999999 };
        }
        reviewAttempt++;
        calls.push(`review-${reviewAttempt}`);
        if (reviewAttempt === 1) {
          return {
            exitCode: 1,
            finalText: "",
            allText: "You've hit your 5-hour limit · resets 2am (America/Toronto)",
            error: "You've hit your 5-hour limit · resets 2am (America/Toronto)",
            pid: 999999,
          };
        }
        return {
          exitCode: 0,
          finalText: "Verdict: PASS\nSummary: Verified.\nScope-Downgrade: none\n- [x] Check A — verified",
          allText: "",
          pid: 999999,
        };
      },
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug, mode: "goal" });
    await engine.waitForRun(summary.id);

    const blocked = loadRunDetail(summary.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.stage).toBe("review");
    expect(blocked.iteration).toBe(1);
    expect(blocked.blockerReason).toContain("5-hour limit");
    expect(blocked.latestReview).toBeNull();
    expect(calls).toEqual(["spec", "build", "review-1"]);

    // Resume after limit resets: retries review directly without burning another build iteration
    await engine.resumeRun(summary.id);
    await engine.waitForRun(summary.id);

    const done = loadRunDetail(summary.id)!;
    expect(done.status).toBe("done");
    expect(done.iteration).toBe(1);
    expect(calls).toEqual(["spec", "build", "review-1", "review-2"]);
  });

  test("Spec Writer harness error blocks in spec stage and resumes at spec", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "rate-limit-spec");
    const proj = await onboardProject({ path: repoDir, backlog: "local", checks: [] });
    const task = await createTask(proj.slug, { title: "Spec error retry" });

    const calls: string[] = [];
    let specAttempt = 0;
    const engine = new FactoryEngine({
      getProject,
      getTask,
      updateTaskStatus: async (p, t, status, runId) => {
        await updateTask(p, t, { status, ...(runId ? { latestRunId: runId } : {}) });
      },
      executeTurn: async (spec) => {
        if (spec.prompt.startsWith("You are the **Spec Writer**")) {
          specAttempt++;
          calls.push(`spec-${specAttempt}`);
          if (specAttempt === 1) {
            return {
              exitCode: 0,
              finalText: "",
              allText: "",
              error: "You've hit your 5-hour limit · resets 2am (America/Toronto)",
              pid: 999999,
            };
          }
          return {
            exitCode: 0,
            finalText: "Verdict: READY\nMerge: auto-merge\nScope-Reason: Small fix.",
            allText: "",
            pid: 999999,
          };
        }
        if (spec.prompt.startsWith("You are the **Builder**")) {
          calls.push("build");
          writeFileSync(join(spec.cwd, "value.txt"), "ok\n", "utf8");
          return { exitCode: 0, finalText: "## What changed\n- Done", allText: "", pid: 999999 };
        }
        calls.push("review");
        return {
          exitCode: 0,
          finalText: "Verdict: PASS\nSummary: Clean.\nScope-Downgrade: none\n- [x] Spec — ok",
          allText: "",
          pid: 999999,
        };
      },
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    const blocked = loadRunDetail(summary.id)!;
    expect(blocked.status).toBe("blocked");
    expect(blocked.stage).toBe("spec");
    expect(blocked.blockerReason).toContain("5-hour limit");

    await engine.resumeRun(summary.id);
    await engine.waitForRun(summary.id);

    const done = loadRunDetail(summary.id)!;
    expect(done.status).toBe("done");
    expect(calls).toEqual(["spec-1", "spec-2", "build", "review"]);
  });
});
