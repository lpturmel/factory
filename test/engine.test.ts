import { startCiGate } from "../server/checks/ci.ts";
import { reportUsage } from "../server/harness/usage.ts";
import { checkKey } from "../server/engine/recovery.ts";
import { mkdirSync } from "node:fs";
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localHost } from "../server/core/host.ts";
import { onboardProject, getProject, updateProjectSettings } from "../server/projects/store.ts";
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
      if (spec.prompt.startsWith("You are the **Spec Writer**")) {
        calls.push("spec");
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Tiny 1-line edit.\n\n## Plan\n- Update value.txt";
      }
      if (spec.prompt.startsWith("You are the **Builder**")) {
        calls.push("build");
        writeFileSync(join(spec.cwd, "value.txt"), "updated\n", "utf8");
        return "Verdict: COMPLETE\n## What changed\n- Updated value.txt";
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
      if (spec.prompt.startsWith("You are the **Spec Writer**")) {
        calls.push("spec");
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Small fix.";
      }
      if (spec.prompt.startsWith("You are the **Builder**")) {
        buildAttempt++;
        calls.push(`build-${buildAttempt}`);
        writeFileSync(join(spec.cwd, "value.txt"), buildAttempt === 1 ? "broken\n" : "fixed\n", "utf8");
        return "Verdict: COMPLETE\n## What changed\n- Attempt " + buildAttempt;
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
        return "Verdict: COMPLETE\n## What changed\n- Built new header component";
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
        return "Verdict: COMPLETE\n## What changed\n- Progress toward goal";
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
      if (spec.prompt.startsWith("You are the **Spec Writer**")) {
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Thought to be tiny.";
      }
      if (spec.prompt.startsWith("You are the **Builder**")) {
        writeFileSync(join(spec.cwd, "value.txt"), "big-diff\n", "utf8");
        return "Verdict: COMPLETE\n## What changed\n- Refactored core engine";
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
      if (spec.prompt.startsWith("You are the **Spec Writer**")) {
        specCalls++;
        if (specCalls === 1) {
          return "Verdict: NEEDS-INFO\nMerge: human-review\nScope-Reason: New feature.\n\n## Questions\n1. Which format?\n- JSON\n- CSV";
        }
        return "Verdict: READY\nMerge: auto-merge\nScope-Reason: Simple JSON exporter.";
      }
      if (spec.prompt.startsWith("You are the **Builder**")) {
        writeFileSync(join(spec.cwd, "value.txt"), "json\n", "utf8");
        return "Verdict: COMPLETE\n## What changed\n- Added JSON export";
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
      if (spec.prompt.startsWith("You are the **Spec Writer**")) {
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
          return { exitCode: 0, finalText: "Verdict: COMPLETE\n## What changed\n- Built feature", allText: "", pid: 999999 };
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
          return { exitCode: 0, finalText: "Verdict: COMPLETE\n## What changed\n- Done", allText: "", pid: 999999 };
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

  test("GitHub repo runs CI gate after review, loops back to Builder on CI failure, and only marks ready-for-review once CI passes", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "gh-ci-repo");
    const proj = await onboardProject({
      path: repoDir,
      repo: "acme/gh-ci-repo",
      backlog: "local",
      checks: [{ name: "local", command: "test -f value.txt" }],
    });
    const task = await createTask(proj.slug, { title: "Stripe billing E2E" });

    const calls: string[] = [];
    let buildIter = 0;
    let ciIter = 0;
    let sawCiFailureInPrompt = false;
    let prDraftFlags: Array<boolean | undefined> = [];
    let finalPrBody = "";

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
            finalText: "Verdict: READY\nMerge: human-review\nScope-Reason: Billing feature.",
            allText: "",
            pid: 999999,
          };
        }
        if (spec.prompt.startsWith("You are the **Builder**")) {
          buildIter++;
          calls.push(`build-${buildIter}`);
          if (buildIter === 2 && spec.prompt.includes("Failing GitHub CI From Previous Attempt") && spec.prompt.includes("e2e/tests/billing.rs:1056")) {
            sawCiFailureInPrompt = true;
          }
          writeFileSync(join(spec.cwd, "value.txt"), `iter-${buildIter}\n`, "utf8");
          return { exitCode: 0, finalText: `Verdict: COMPLETE\n## What changed\n- Build ${buildIter}`, allText: "", pid: 999999 };
        }
        calls.push(`review-${buildIter}`);
        return {
          exitCode: 0,
          finalText: "Verdict: PASS\nSummary: Looks good.\nScope-Downgrade: none\n- [x] Spec — ok",
          allText: "",
          pid: 999999,
        };
      },
      startCi: async (opts) => {
        calls.push(`start-ci-${opts.iteration}`);
        return {
          passed: true,
          mode: "script",
          headSha: `sha-${opts.iteration}`,
          prUrl: "https://github.com/acme/gh-ci-repo/pull/317",
          prNumber: 317,
          summary: `Pushed sha-${opts.iteration}`,
          excerpt: "",
          logFile: `logs/iter-${opts.iteration}-ci-push.log`,
          durationMs: 100,
        };
      },
      waitCi: async (opts) => {
        ciIter++;
        calls.push(`wait-ci-${opts.iteration}`);
        const passed = ciIter >= 2;
        const result = {
          iteration: opts.iteration,
          passed,
          mode: "script" as const,
          headSha: `sha-${opts.iteration}`,
          summary: passed ? "2 workflow run(s) passed" : "E2E (control tier) failed",
          excerpt: passed ? "" : "e2e/tests/billing.rs:1056 assertion failed",
          logFile: `logs/iter-${opts.iteration}-ci.log`,
          durationMs: 500,
          ranAt: new Date().toISOString(),
        };
        const { saveRunFile } = await import("../server/engine/store.ts");
        saveRunFile(opts.projectSlug, opts.runId, `ci-${opts.iteration}.json`, JSON.stringify(result, null, 2));
        return result;
      },
      pushPr: async (params) => {
        prDraftFlags.push(params.draft);
        finalPrBody = params.body;
        return { prUrl: "https://github.com/acme/gh-ci-repo/pull/317", prNumber: 317 };
      },
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    const detail = loadRunDetail(summary.id)!;
    expect(calls).toEqual([
      "spec",
      "build-1",
      "start-ci-1",
      "review-1",
      "wait-ci-1",
      "build-2",
      "start-ci-2",
      "review-2",
      "wait-ci-2",
    ]);
    expect(sawCiFailureInPrompt).toBe(true);
    expect(detail.status).toBe("ready-for-review");
    expect(detail.iteration).toBe(2);
    expect(detail.latestCi?.passed).toBe(true);
    expect(prDraftFlags).toEqual([false]);
    expect(finalPrBody).toContain("All checks, review & CI passed");
    expect(finalPrBody).toContain("**GitHub CI** — PASS");
  });

  test("GitHub CI failure at maxIterations blocks run instead of marking ready-for-review", async () => {
    const repoDir = await makeTempGitRepo(tmpRoot, "gh-ci-block");
    const proj = await onboardProject({
      path: repoDir,
      repo: "acme/gh-ci-block",
      backlog: "local",
      checks: [],
    });
    const task = await createTask(proj.slug, { title: "Always failing CI" });

    let pushPrCalled = false;
    const engine = new FactoryEngine({
      getProject,
      getTask,
      updateTaskStatus: async (p, t, status, runId) => {
        await updateTask(p, t, { status, ...(runId ? { latestRunId: runId } : {}) });
      },
      executeTurn: async (spec) => {
        if (spec.prompt.startsWith("You are the **Spec Writer**")) {
          return { exitCode: 0, finalText: "Verdict: READY\nMerge: human-review\nScope-Reason: Feature.", allText: "", pid: 999999 };
        }
        if (spec.prompt.startsWith("You are the **Builder**")) {
          writeFileSync(join(spec.cwd, "value.txt"), `v-${Date.now()}\n`, "utf8");
          return { exitCode: 0, finalText: "Verdict: COMPLETE\n## What changed\n- Edit", allText: "", pid: 999999 };
        }
        return { exitCode: 0, finalText: "Verdict: PASS\nSummary: Ok.\nScope-Downgrade: none\n- [x] Spec — ok", allText: "", pid: 999999 };
      },
      startCi: async (opts) => ({
        passed: true,
        mode: "github",
        headSha: `sha-${opts.iteration}`,
        prUrl: "https://github.com/acme/gh-ci-block/pull/9",
        prNumber: 9,
        summary: "Pushed",
        excerpt: "",
        logFile: `logs/iter-${opts.iteration}-ci-push.log`,
        durationMs: 10,
      }),
      waitCi: async (opts) => ({
        iteration: opts.iteration,
        passed: false,
        mode: "github",
        headSha: `sha-${opts.iteration}`,
        summary: "CI - Rust failed",
        excerpt: "error[E0308]: mismatched types",
        logFile: `logs/iter-${opts.iteration}-ci.log`,
        durationMs: 10,
        ranAt: new Date().toISOString(),
      }),
      pushPr: async () => {
        pushPrCalled = true;
        return { prUrl: "https://github.com/acme/gh-ci-block/pull/9", prNumber: 9 };
      },
    });

    const summary = await engine.dispatch(proj.slug, { taskSlug: task.slug });
    await engine.waitForRun(summary.id);

    const detail = loadRunDetail(summary.id)!;
    expect(detail.status).toBe("blocked");
    expect(detail.stage).toBe("ci");
    expect(detail.blockerReason).toContain("GitHub CI failed at max iterations");
    expect(pushPrCalled).toBe(false);
  });

  const ready = "Verdict: READY\nMerge: human-review\n## Plan\n- Change value";
  const complete = "Verdict: COMPLETE\n## What changed\n- Updated value";
  const pass = "Verdict: PASS\n- [x] Spec — verified";
  async function fixture(command = "true") {
    const path = await makeTempGitRepo(tmpRoot, "replay");
    const project = await onboardProject({ path, backlog: "local", checks: [{ name: "checks", command }] });
    const task = await createTask(project.slug, { title: "Reproduce run" });
    return { path, project, task };
  }

  test("volumes: prose NEEDS-INFO and an empty goal never reach implementation", async () => {
    const { project, task } = await fixture();
    const turns: string[] = [];
    const engine = makeEngine(spec => {
      turns.push(spec.prompt.split("\n")[0]);
      return turns.length === 1
        ? "The three questions are unchanged.\nspec NEEDS-INFO: 3 questions (billing prerequisites unmerged, no E2E runtime tier, slice size)"
        : "Verdict: READY\nMerge: human-review\n## Definition of Done\n";
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug, mode: "goal" });
    await engine.waitForRun(id);
    expect(turns).toHaveLength(2);
    expect(turns.every(t => t.includes("Spec Writer"))).toBe(true);
    expect(loadRunDetail(id)).toMatchObject({ status: "blocked", stage: "spec", iteration: 1 });
  });

  test("volumes: a progress update waiting on agents cannot trigger a commit or checks", async () => {
    const { project, task } = await fixture("touch $FACTORY_PROJECT_ROOT/checked");
    const engine = makeEngine(spec => {
      if (spec.readOnly) return ready;
      writeFileSync(join(spec.cwd, "value.txt"), "partial");
      return "I'm waiting on two background agents.\n## What changed\n- Partial control plane";
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug });
    await engine.waitForRun(id);
    const detail = loadRunDetail(id)!;
    expect(detail).toMatchObject({ status: "blocked", stage: "build", iteration: 1 });
    expect(existsSync(join(project.path, "checked"))).toBe(false);
    expect((await localHost.exec(["git", "show", "HEAD:value.txt"], { cwd: detail.worktree! })).stdout).toBe("initial\n");
  });

  for (const [reason, failure] of [
    ["missing root", 'bash /.factory/scripts/checks.sh'],
    ["PostgreSQL provisioning", 'echo "FAILED: ensure_database_url"; exit 1'],
    ["shared memory", 'echo "could not create shared memory segment: No space left on device"; exit 1'],
    ["timeout after passing tests", 'echo "1247 passed"; exit 124'],
  ]) test("blocked checks retry without a build: " + reason, async () => {
    const { project, task, path } = await fixture('echo run >> "$FACTORY_PROJECT_ROOT/count"; if ! test -f "$FACTORY_PROJECT_ROOT/repaired"; then ' + failure + '; fi');
    let builds = 0;
    const engine = makeEngine(spec => {
      if (spec.readOnly) return ready;
      if (!spec.prompt.startsWith("You are the **Builder")) return pass;
      builds++;
      writeFileSync(join(spec.cwd, "value.txt"), "updated");
      return complete;
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug });
    await engine.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "blocked", stage: "checks", iteration: 1 });
    expect(readFileSync(join(path, "count"), "utf8")).toBe(failure.includes("124") ? "run\nrun\n" : "run\n");
    writeFileSync(join(path, "repaired"), "");
    await engine.resumeRun(id);
    await engine.waitForRun(id);
    expect(builds).toBe(1);
    expect(loadRunDetail(id)).toMatchObject({ status: "ready-for-review", iteration: 1 });
  });

  test("resumed review can find browser evidence even without the project-wide visual flag", async () => {
    const { project, task } = await fixture();
    let reviews = 0;
    const engine = makeEngine(spec => {
      if (spec.readOnly) return ready;
      if (spec.prompt.startsWith("You are the **Builder")) {
        writeFileSync(join(spec.cwd, "value.txt"), "updated");
        return complete;
      }
      if (++reviews === 1) return "Blocked: Firefox could not launch";
      const evidence = join(spec.env!.FACTORY_SCREENSHOT_DIR!, "firefox.txt");
      if (!spec.prompt.includes(spec.env!.FACTORY_SCREENSHOT_DIR!) || readFileSync(evidence, "utf8") !== "thin") {
        return "Blocked: missing evidence";
      }
      return pass;
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug });
    await engine.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "blocked", stage: "review" });
    writeFileSync(join(process.env.FACTORY_HOME!, "runs", project.slug, id, ".shots-staging/iter-1/firefox.txt"), "thin");
    await engine.resumeRun(id);
    await engine.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "ready-for-review", iteration: 1 });
  });

  test("PR recovery retries a Vitest worker RPC timeout without asking Builder to edit a slow test", async () => {
    const { project, task, path } = await fixture([
      'echo ran >> "$FACTORY_PROJECT_ROOT/count"',
      'if test "$(wc -l < "$FACTORY_PROJECT_ROOT/count")" -eq 1; then',
      '  echo "Error: Test timed out in 5000ms."',
      '  echo \'Error: [vitest-worker]: Timeout calling "onTaskUpdate"\' >&2',
      '  exit 1',
      'fi',
    ].join("\n"));
    const engine = makeEngine(spec => {
      if (spec.readOnly) return ready;
      if (!spec.prompt.startsWith("You are the **Builder")) return pass;
      writeFileSync(join(spec.cwd, "value.txt"), "updated");
      return complete;
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug });
    await engine.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "ready-for-review", iteration: 1 });
    expect(readFileSync(join(path, "count"), "utf8")).toBe("ran\nran\n");
  });

  test("review findings survive intervening check failures and only the builder resumes", async () => {
    const { path, project, task } = await fixture("! grep -q broken value.txt");
    writeFileSync(join(path, ".factory/verify.md"), "- [ ] Project staging proof\n");
    const builders: TurnSpec[] = [], reviews: TurnSpec[] = [];
    const engine = makeEngine(spec => {
      if (spec.readOnly) return ready + "\n## Definition of Done\n- [ ] Volume pinning";
      if (spec.prompt.startsWith("You are the **Builder")) {
        builders.push(spec);
        writeFileSync(join(spec.cwd, "value.txt"), ["partial", "broken", "fixed"][builders.length - 1]);
        return complete;
      }
      reviews.push(spec);
      if (reviews.length === 1) return "Verdict: FAIL\n- [ ] G1 — missing host pinning\n- [x] G2 — staged";
      if (reviews.length === 2) return "Verdict: PASS\n- [x] G1 — fixed\n- [x] G1 — duplicate";
      return "Verdict: PASS\n- [x] G1 — fixed\n- [x] G2 — staged";
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug, mode: "goal" });
    await engine.waitForRun(id);
    expect(builders.map(s => s.resumeSession)).toEqual([undefined, "sess-1", "sess-1"]);
    expect(builders[2].prompt).toContain("missing host pinning");
    expect(builders[2].env?.FACTORY_PROJECT_ROOT).toBe(path);
    expect(reviews[1].resumeSession).toBeUndefined();
    expect(reviews[1].prompt).toMatch(/git diff [a-f0-9]{40}\.\.HEAD/);
    expect(reviews[1].prompt).toContain("missing host pinning");
    expect(reviews[1].prompt).toContain("Project staging proof");
    expect(reviews).toHaveLength(3);
    expect(loadRunDetail(id)).toMatchObject({ status: "ready-for-review", iteration: 3 });
  });

  test("unchanged work reuses verification and repeated review failures stop the loop", async () => {
    const { path, project, task } = await fixture('echo ran >> "$FACTORY_PROJECT_ROOT/count"');
    const engine = makeEngine(spec => {
      if (spec.readOnly) return ready;
      if (!spec.prompt.startsWith("You are the **Builder")) return "Verdict: FAIL\n- [ ] API — missing route";
      writeFileSync(join(spec.cwd, "value.txt"), "same");
      return complete;
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug });
    await engine.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "blocked", stage: "review", iteration: 2 });
    expect(readFileSync(join(path, "count"), "utf8")).toBe("ran\n");
  });

  test("billing: a successful process carrying a quota error wakes only the failed stage after restart", async () => {
    const { project, task } = await fixture();
    let attempts = 0;
    const handler = (spec: TurnSpec) => {
      if (spec.readOnly) return ready;
      if (!spec.prompt.startsWith("You are the **Builder")) return pass;
      if (++attempts === 1) {
        reportUsage(spec.runner.harness, 100, (Date.now() + 500) / 1000);
        return "You've hit your 5-hour limit · resets 2am (America/Toronto)";
      }
      writeFileSync(join(spec.cwd, "value.txt"), "updated");
      return complete;
    };
    const first = makeEngine(handler);
    const { id } = await first.dispatch(project.slug, { taskSlug: task.slug });
    await first.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "blocked", stage: "build", iteration: 1 });
    await first.shutdown();
    const restarted = makeEngine(handler);
    restarted.restoreQuotaWaits();
    for (let i = 0; i < 100 && attempts < 2; i++) await Bun.sleep(20);
    await restarted.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "ready-for-review", iteration: 1 });
    expect(attempts).toBe(2);
    await restarted.shutdown();
  });

  test("verification keys reject changed scripts, commands, bases and uncommitted edits", async () => {
    const path = await makeTempGitRepo(tmpRoot, "keys");
    const scripts = join(tmpRoot, ".factory/scripts");
    mkdirSync(scripts, { recursive: true });
    const script = join(scripts, "checks.sh");
    writeFileSync(script, "true");
    const opts = { worktree: path, projectRoot: tmpRoot, checks: [{ name: "test", command: "true" }],
      projectSlug: "demo", runId: "demo", baseBranch: "main", baseRef: "main", iteration: 1 };
    const key = await checkKey(opts);
    expect(key).toBeTruthy();
    expect(await checkKey({ ...opts, checks: [] })).not.toBe(key);
    expect(await checkKey({ ...opts, baseRef: "missing" })).toBeUndefined();
    writeFileSync(script, "false");
    expect(await checkKey(opts)).not.toBe(key);
    writeFileSync(join(path, "value.txt"), "dirty");
    expect(await checkKey(opts)).toBeUndefined();
  });

  test("a configured timeout retries with more time and keeps the passing checks", async () => {
    const { project, task, path } = await fixture();
    await updateProjectSettings(project.slug, {
      config: { checkTimeoutSeconds: 1, checkIdleSeconds: 3 },
      checks: [
        { name: "quick", command: 'echo ran >> "$FACTORY_PROJECT_ROOT/quick"' },
        { name: "slow", command: 'echo ran >> "$FACTORY_PROJECT_ROOT/slow"; sleep 1.25' },
      ],
    });
    const engine = makeEngine(spec => {
      if (spec.readOnly) return ready;
      if (!spec.prompt.startsWith("You are the **Builder")) return pass;
      writeFileSync(join(spec.cwd, "value.txt"), "updated");
      return complete;
    });
    const { id } = await engine.dispatch(project.slug, { taskSlug: task.slug });
    await engine.waitForRun(id);
    expect(loadRunDetail(id)).toMatchObject({ status: "ready-for-review", iteration: 1, checksPassed: 2 });
    expect(readFileSync(join(path, "quick"), "utf8")).toBe("ran\n");
    expect(readFileSync(join(path, "slow"), "utf8")).toBe("ran\nran\n");
  }, 10000);

  for (const scenario of ["script", "native", "late", "approval", "unchanged", "auth"]) {
    test("PR #327 recovery: " + scenario, async () => {
      const path = await makeTempGitRepo(tmpRoot, "pr-conflict");
      const project = await onboardProject({
        path, repo: "acme/repo", backlog: "local",
        checks: [{ name: "check", command: 'echo ran >> "$FACTORY_PROJECT_ROOT/check-count"' }],
      });
      const task = await createTask(project.slug, { title: "Scroll in build logs" });
      if (scenario !== "native") {
        mkdirSync(join(path, ".factory/scripts"), { recursive: true });
        writeFileSync(join(path, ".factory/scripts/ci.sh"), "#!/bin/sh\n");
      }
      const builders: TurnSpec[] = [];
      const reviews: number[] = [];
      const waits: number[] = [];
      let merges = 0;
      const pr = { prNumber: 327, prUrl: "https://github.com/acme/repo/pull/327" };
      const engine = new FactoryEngine({
        getProject, getTask, updateTaskStatus: async () => {},
        executeTurn: async spec => {
          let finalText = "Verdict: READY\nMerge: auto-merge\nScope-Reason: local change";
          if (spec.prompt.startsWith("You are the **Builder")) {
            builders.push(spec);
            const fixed = builders.length > 1 && scenario !== "unchanged";
            writeFileSync(join(spec.cwd, "value.txt"), fixed ? "base and scroll" : "scroll");
            finalText = complete;
          } else if (!spec.readOnly) {
            reviews.push(builders.length);
            finalText = pass;
          }
          return { exitCode: 0, sessionId: "original-builder", finalText, allText: "", pid: 123 };
        },
        startCi: async opts => startCiGate({ ...opts, exec: async argv => {
          const conflict = scenario === "unchanged" || (!["late", "approval"].includes(scenario) && opts.iteration === 1);
          const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "", durationMs: 1 });
          if (argv[0] === "git") return ok("abc" + opts.iteration);
          if (argv[0] === "gh" && argv.includes("number,url,state")) return ok(JSON.stringify({ number: 327, url: pr.prUrl, state: "OPEN" }));
          if (argv[0] === "gh") return ok(conflict ? "CONFLICTING" : "MERGEABLE");
          const stdout = "==> ensure_draft_pr\n" + pr.prUrl + "\n==> require_mergeable_pr";
          if (!conflict) return ok(stdout);
          const stderr = scenario === "auth" ? "Authentication failed" :
            "the pull request for " + opts.branch + " conflicts with its base, so GitHub runs no CI for it.\nMerge origin/main into the branch, resolve the conflicts and commit.";
          return { exitCode: 1, stdout, stderr, durationMs: 1 };
        }}),
        waitCi: async opts => {
          waits.push(opts.iteration);
          return { iteration: opts.iteration, passed: true, mode: "github", headSha: opts.pushedSha!,
            summary: "All green", excerpt: "", durationMs: 1, ranAt: new Date().toISOString() };
        },
        pushPr: async () => pr,
        mergePr: async () => {
          if (++merges === 1 && ["late", "approval"].includes(scenario)) return { merged: false, mergeConflict: true };
          return { merged: true };
        },
      });
      const { id } = await engine.dispatch(project.slug, {
        taskSlug: task.slug, mergeOverride: scenario === "approval" ? "force-human-review" : "auto",
      });
      await engine.waitForRun(id);
      if (scenario === "approval") {
        expect(loadRunDetail(id)?.status).toBe("ready-for-review");
        await engine.approveAndMerge(id);
        await engine.waitForRun(id);
      }
      const detail = loadRunDetail(id)!;
      expect(detail.prNumber).toBe(327);
      if (scenario === "auth") {
        expect(detail).toMatchObject({ status: "blocked", stage: "checks", iteration: 1 });
        expect(builders).toHaveLength(1);
        expect(merges).toBe(0);
        return;
      }
      expect(builders).toHaveLength(2);
      expect(builders[1].resumeSession).toBe("original-builder");
      expect(builders[1].prompt).toContain("merge origin/main");
      if (scenario === "unchanged") {
        expect(detail.status).toBe("blocked");
        expect(detail.blockerReason).toContain("without a new commit");
        expect(merges).toBe(0);
        return;
      }
      expect(readFileSync(join(path, "check-count"), "utf8")).toBe("ran\nran\n");
      expect(reviews).toEqual(["late", "approval"].includes(scenario) ? [1, 2] : [2]);
      expect(waits).toEqual(reviews);
      if (scenario === "approval") {
        expect(detail).toMatchObject({ status: "ready-for-review", iteration: 2 });
        expect(merges).toBe(1);
      } else {
        expect(detail).toMatchObject({ status: "done", iteration: 2, mergedVia: "auto-merged" });
      }
    });
  }
});
