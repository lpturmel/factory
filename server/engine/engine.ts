import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type {
  CheckRunResult,
  CiGateResult,
  DispatchMergeOverride,
  DispatchRequest,
  MergePolicy,
  ProjectRecord,
  ReviewResult,
  RunEventRecord,
  RunStage,
  RunSummary,
  ScreenshotItem,
  TaskMode,
  TaskRecord,
} from "../../shared/types.ts";
import { resolveRunners } from "../core/settings.ts";
import { factoryBinDir, runDir } from "../core/paths.ts";
import { runHarnessTurn, type TurnCallbacks, type TurnRunResult, type TurnSpec } from "../harness/index.ts";
import { runNamedChecks, type RunChecksOptions } from "../checks/runner.ts";
import { hasCiGate, startCiGate, waitCiGate, type StartCiOptions, type StartCiResult, type WaitCiOptions } from "../checks/ci.ts";
import {
  commitDirtyWorktree,
  commitsAhead,
  computeDiffSummary,
  createRunWorktree,
  removeRunWorktree,
} from "../git/worktree.ts";
import { buildPrBody, mergeGithubPr, mergeLocalBranch, publishScreenshotsToGithub, pushAndOpenPr } from "../git/merge.ts";
import { redactSecrets, resolveProjectSecrets } from "../secrets/store.ts";
import { parseBuildWhatChanged, parseReviewOutput, parseSpecOutput } from "./parse.ts";
import { buildBuilderPrompt, buildReviewPrompt, buildSpecPrompt } from "./prompts.ts";
import { collectScreenshots } from "./screenshots.ts";
import {
  appendRunEvent,
  findRunLocation,
  loadStoredRun,
  saveRunFile,
  saveStoredRun,
  toRunSummary,
  updateRun,
  type StoredRunData,
} from "./store.ts";

export interface EngineDeps {
  getProject: (slug: string) => ProjectRecord | null;
  getTask: (projectSlug: string, taskSlug: string) => TaskRecord | null;
  updateTaskStatus: (projectSlug: string, taskSlug: string, status: TaskRecord["status"], latestRunId?: string) => Promise<void>;
  executeTurn?: (spec: TurnSpec, cb: TurnCallbacks) => Promise<TurnRunResult>;
  executeChecks?: (opts: RunChecksOptions) => Promise<CheckRunResult>;
  startCi?: (opts: StartCiOptions) => Promise<StartCiResult>;
  waitCi?: (opts: WaitCiOptions) => Promise<CiGateResult>;
  pushPr?: typeof pushAndOpenPr;
  mergePr?: typeof mergeGithubPr;
}

function makeRunId(projectSlug: string): string {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
    "-",
    String(now.getUTCHours()).padStart(2, "0"),
    String(now.getUTCMinutes()).padStart(2, "0"),
  ].join("");
  return `${projectSlug}-${stamp}-${randomBytes(2).toString("hex")}`;
}

function effectiveMergePolicy(specPolicy: MergePolicy, override: DispatchMergeOverride): MergePolicy {
  if (override === "force-auto-merge") return "auto-merge";
  if (override === "force-human-review") return "human-review";
  return specPolicy;
}

export class FactoryEngine {
  private controllers = new Map<string, AbortController>();
  private runningLoops = new Map<string, Promise<void>>();
  private deps: EngineDeps;

  constructor(deps: EngineDeps) {
    this.deps = deps;
  }

  private async executeTurn(project: string, runId: string, spec: TurnSpec, callbacks: TurnCallbacks) {
    const execute = this.deps.executeTurn ?? runHarnessTurn;
    const result = await execute(spec, callbacks);
    const cost = result.costUsd;
    if (cost != null) {
      await updateRun(project, runId, d => { d.costUsd = (d.costUsd ?? 0) + cost; }, false);
    }
    return result;
  }

  private get executeChecks() {
    return this.deps.executeChecks ?? runNamedChecks;
  }

  private get executeStartCi() {
    return this.deps.startCi ?? startCiGate;
  }

  private get executeWaitCi() {
    return this.deps.waitCi ?? waitCiGate;
  }

  private get executePushPr() {
    return this.deps.pushPr ?? pushAndOpenPr;
  }

  private get executeMergePr() {
    return this.deps.mergePr ?? mergeGithubPr;
  }

  private projectNeedsCi(project: ProjectRecord): boolean {
    if (!project.repo) return false;
    return hasCiGate(project.path, project.repo) !== null || Boolean(this.deps.waitCi);
  }

  private isCancelled(runId: string): boolean {
    return this.controllers.get(runId)?.signal.aborted ?? false;
  }

  private mergeScreenshots(existing: ScreenshotItem[], incoming: ScreenshotItem[]): ScreenshotItem[] {
    const map = new Map<string, ScreenshotItem>();
    for (const s of existing) map.set(s.id, s);
    for (const s of incoming) map.set(s.id, s);
    return [...map.values()];
  }

  async dispatch(projectSlug: string, req: DispatchRequest): Promise<RunSummary> {
    const project = this.deps.getProject(projectSlug);
    if (!project) throw new Error(`Project not found: ${projectSlug}`);
    const task = this.deps.getTask(projectSlug, req.taskSlug);
    if (!task) throw new Error(`Task not found: ${req.taskSlug}`);

    const mode: TaskMode = req.mode ?? task.mode ?? "normal";
    const mergeOverride: DispatchMergeOverride = req.mergeOverride ?? "auto";
    const runners = resolveRunners(project.config.runners, req.runners);
    const maxIterations = mode === "goal" ? project.config.maxIterationsGoal : project.config.maxIterationsNormal;
    const runId = makeRunId(project.slug);
    const now = new Date().toISOString();

    const { worktree, branch, baseRef } = await createRunWorktree(
      project.path,
      runId,
      project.config.baseBranch,
      Boolean(project.repo),
    );

    const checklistTotal = mode === "goal" ? task.doneWhen.length : 0;

    const data: StoredRunData = {
      id: runId,
      project: project.slug,
      projectName: project.name,
      taskSlug: task.slug,
      taskTitle: task.title,
      mode,
      stage: "spec",
      status: "running",
      iteration: 1,
      maxIterations,
      mergePolicy: mergeOverride === "force-auto-merge" ? "auto-merge" : mergeOverride === "force-human-review" ? "human-review" : null,
      mergeOverride,
      scopeReason: null,
      downgradedByReviewer: false,
      mergedVia: null,
      currentActivity: mode === "goal" ? "Boxing Goal Definition of Done & writing spec…" : "Writing implementation spec…",
      blockerReason: null,
      branch,
      baseRef,
      worktree,
      prUrl: null,
      prNumber: null,
      issueNumber: task.issueNumber ?? null,
      activePid: null,
      sessions: {},
      runners,
      whatChanged: [],
      definitionOfDone: mode === "goal" ? [...task.doneWhen] : [],
      diffSummary: null,
      screenshots: [],
      questions: [],
      checksPassed: 0,
      checksTotal: project.checks.length,
      checklistPassed: 0,
      checklistTotal,
      userFeedback: [],
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    };

    const timeline = [{ at: now, stage: "system" as const, message: `Dispatched as ${mode === "goal" ? "Goal Loop" : "Normal Task"} on ${branch}.` }];
    await saveStoredRun(data, timeline);
    await this.deps.updateTaskStatus(project.slug, task.slug, "active", runId);

    this.launchLoop(project.slug, runId);
    return toRunSummary(data);
  }

  private launchLoop(projectSlug: string, runId: string, opts?: { answeredQuestions?: string }): void {
    const controller = new AbortController();
    this.controllers.set(runId, controller);

    const promise = this.runPipeline(projectSlug, runId, controller.signal, opts)
      .catch(async (err) => {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        appendRunEvent(projectSlug, runId, "system", "error", msg);
        await updateRun(projectSlug, runId, (d, tl) => {
          d.status = "blocked";
          d.activePid = null;
          d.currentActivity = null;
          d.blockerReason = msg;
          tl.push({ at: new Date().toISOString(), stage: "system", message: `Error: ${msg}` });
        });
      })
      .finally(() => {
        if (this.controllers.get(runId) === controller) this.controllers.delete(runId);
        this.runningLoops.delete(runId);
      });

    this.runningLoops.set(runId, promise);
  }

  /** Wait for an active run loop to settle (useful in tests and graceful shutdown). */
  async waitForRun(runId: string): Promise<void> {
    const p = this.runningLoops.get(runId);
    if (p) await p;
  }

  async shutdown(): Promise<void> {
    for (const ctrl of this.controllers.values()) ctrl.abort();
    await Promise.allSettled([...this.runningLoops.values()]);
  }

  private buildAgentEnv(
    worktree: string,
    screenshotDir: string,
    secretEnv: Record<string, string> = {},
  ): Record<string, string> {
    const binDir = factoryBinDir();
    const curPath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
    return {
      ...secretEnv,
      PATH: `${binDir}:${curPath}`,
      FACTORY_WORKTREE: worktree,
      FACTORY_SCREENSHOT_DIR: screenshotDir,
    };
  }

  private async runPipeline(
    projectSlug: string,
    runId: string,
    signal: AbortSignal,
    opts?: { answeredQuestions?: string },
  ): Promise<void> {
    let answeredQuestions = opts?.answeredQuestions;

    while (!signal.aborted) {
      const loaded = loadStoredRun(projectSlug, runId);
      if (!loaded) return;
      const run = loaded.data;
      if (run.status !== "running") return;

      const project = this.deps.getProject(projectSlug);
      const task = this.deps.getTask(projectSlug, run.taskSlug);
      if (!project || !task) throw new Error("Project or task no longer exists.");
      if (!run.worktree || !existsSync(run.worktree)) throw new Error("Run worktree is missing.");

      const rDir = runDir(projectSlug, runId);
      const shotStageDir = join(rDir, ".shots-staging", `iter-${run.iteration}`);
      const { env: secretEnv, values: secretValues } = await resolveProjectSecrets(projectSlug, runId).catch(() => ({
        env: {} as Record<string, string>,
        values: [] as string[],
      }));
      const redact = (s: string) => redactSecrets(s, secretValues);

      const log = (stage: RunStage, kind: RunEventRecord["kind"], text: string) =>
        appendRunEvent(projectSlug, runId, stage, kind, redact(text), run.iteration);

      // ---------------- STAGE 1: SPEC WRITER ----------------
      if (run.stage === "spec") {
        log("spec", "stage", "Starting Spec Writer…");
        await updateRun(projectSlug, runId, (d) => {
          d.currentActivity = `Spec Writer (${d.runners.spec.harness}/${d.runners.spec.model})`;
        });

        const prompt = buildSpecPrompt({ project, task, mode: run.mode, answeredQuestions });
        answeredQuestions = undefined;

        const res = await this.executeTurn(
          projectSlug, runId,
          {
            runner: run.runners.spec,
            cwd: run.worktree,
            prompt,
            readOnly: true,
            resumeSession: run.sessions.spec,
          },
          {
            signal,
            onSpawn: (pid) => {
              void updateRun(projectSlug, runId, (d) => { d.activePid = pid; }, false);
            },
            onEvent: (ev) => {
              if (ev.kind === "tool" && ev.text) {
                log("spec", "tool", ev.text);
              } else if (ev.kind === "text" && ev.text) {
                log("spec", "text", ev.text.slice(0, 600));
              } else if (ev.kind === "error" && ev.text) {
                log("spec", "error", ev.text);
              }
            },
          },
        );

        if (signal.aborted) return;
        if (res.error || res.exitCode !== 0) {
          throw new Error(`Spec Writer failed: ${res.error ?? `exit ${res.exitCode}`}`);
        }

        const parsed = parseSpecOutput(res.finalText || res.allText);
        saveRunFile(projectSlug, runId, "spec.md", parsed.rawText);

        if (parsed.verdict === "NEEDS-INFO" && parsed.questions.length > 0) {
          await updateRun(projectSlug, runId, (d, tl) => {
            d.activePid = null;
            if (res.sessionId) d.sessions.spec = res.sessionId;
            d.status = "needs-input";
            d.currentActivity = null;
            d.questions = parsed.questions;
            d.blockerReason = `Spec Writer has ${parsed.questions.length} question(s) before building.`;
            tl.push({ at: new Date().toISOString(), stage: "spec", message: `Paused with ${parsed.questions.length} clarifying question(s).` });
          });
          return;
        }

        const policy = effectiveMergePolicy(parsed.mergePolicy, run.mergeOverride);
        // Merge box-goal's strict Definition of Done with any user-supplied Done When criteria
        const dodSet = new Set<string>(parsed.definitionOfDone);
        for (const item of task.doneWhen) {
          if (![...dodSet].some((x) => x.toLowerCase() === item.toLowerCase())) dodSet.add(item);
        }
        const finalDod = run.mode === "goal" ? [...dodSet] : [];

        await updateRun(projectSlug, runId, (d, tl) => {
          d.activePid = null;
          if (res.sessionId) d.sessions.spec = res.sessionId;
          d.mergePolicy = policy;
          d.scopeReason = parsed.scopeReason;
          d.definitionOfDone = finalDod;
          if (d.mode === "goal") d.checklistTotal = finalDod.length;
          d.questions = [];
          d.stage = "build";
          d.currentActivity = "Starting Builder…";
          tl.push({
            at: new Date().toISOString(),
            stage: "spec",
            message:
              d.mode === "goal"
                ? `Goal boxed with ${finalDod.length} Definition of Done check(s) (${policy}: ${parsed.scopeReason}).`
                : `Spec ready (${policy}: ${parsed.scopeReason}).`,
          });
        });
        continue;
      }

      // ---------------- STAGE 2: BUILDER ----------------
      if (run.stage === "build") {
        mkdirSync(shotStageDir, { recursive: true });
        log("build", "stage", `Starting Builder (iteration ${run.iteration}/${run.maxIterations})…`);
        await updateRun(projectSlug, runId, (d) => {
          d.currentActivity = `Building iteration ${d.iteration}/${d.maxIterations} (${d.runners.build.harness}/${d.runners.build.model})`;
        });

        const specText = existsSync(join(rDir, "spec.md")) ? readFileSync(join(rDir, "spec.md"), "utf8") : task.body;
        let previousChecks: CheckRunResult | undefined;
        let previousReview: ReviewResult | undefined;
        let previousCi: CiGateResult | undefined;
        if (run.iteration > 1) {
          const prevChecksFile = join(rDir, `checks-${run.iteration - 1}.json`);
          const prevReviewFile = join(rDir, `review-${run.iteration - 1}.json`);
          const prevCiFile = join(rDir, `ci-${run.iteration - 1}.json`);
          if (existsSync(prevChecksFile)) {
            try { previousChecks = JSON.parse(readFileSync(prevChecksFile, "utf8")); } catch { /* ignore */ }
          }
          if (existsSync(prevReviewFile)) {
            try { previousReview = JSON.parse(readFileSync(prevReviewFile, "utf8")); } catch { /* ignore */ }
          }
          if (existsSync(prevCiFile)) {
            try { previousCi = JSON.parse(readFileSync(prevCiFile, "utf8")); } catch { /* ignore */ }
          }
        }

        const prompt = buildBuilderPrompt({
          project,
          task,
          mode: run.mode,
          iteration: run.iteration,
          specText,
          definitionOfDone: run.definitionOfDone,
          checks: project.checks,
          previousChecks,
          previousReview,
          previousCi,
          humanFeedback: run.userFeedback.length ? run.userFeedback : undefined,
          screenshotDir: shotStageDir,
        });

        const res = await this.executeTurn(
          projectSlug, runId,
          {
            runner: run.runners.build,
            cwd: run.worktree,
            prompt,
            readOnly: false,
            env: this.buildAgentEnv(run.worktree, shotStageDir, secretEnv),
          },
          {
            signal,
            onSpawn: (pid) => {
              void updateRun(projectSlug, runId, (d) => { d.activePid = pid; }, false);
            },
            onEvent: (ev) => {
              if (ev.kind === "tool" && ev.text) {
                const toolText = redact(ev.text);
                log("build", "tool", ev.text);
                void updateRun(projectSlug, runId, (d) => { d.currentActivity = `Build: ${toolText.slice(0, 90)}`; }, false);
              } else if (ev.kind === "error" && ev.text) {
                log("build", "error", ev.text);
              }
            },
          },
        );

        if (signal.aborted) return;
        if (res.error || res.exitCode !== 0) {
          throw new Error(`Builder failed: ${res.error ?? `exit ${res.exitCode}`}`);
        }

        const buildText = res.finalText || res.allText;
        saveRunFile(projectSlug, runId, `build-${run.iteration}.md`, buildText);
        const bullets = parseBuildWhatChanged(buildText);

        // Ensure worktree changes are committed cleanly
        await commitDirtyWorktree(run.worktree, `${task.title} (iteration ${run.iteration})`);

        const newShots = project.config.visual ? collectScreenshots(projectSlug, runId, run.iteration, shotStageDir) : [];
        const diffSummary = await computeDiffSummary(run.worktree, run.baseRef);

        await updateRun(projectSlug, runId, (d, tl) => {
          d.activePid = null;
          if (res.sessionId) d.sessions.build = res.sessionId;
          if (bullets.length) d.whatChanged = bullets;
          d.diffSummary = diffSummary;
          if (newShots.length) d.screenshots = this.mergeScreenshots(d.screenshots, newShots);
          d.userFeedback = [];
          d.stage = "checks";
          d.currentActivity = `Running ${project.checks.length} named check(s)…`;
          tl.push({
            at: new Date().toISOString(),
            stage: "build",
            message: `Build iteration ${d.iteration} complete (${diffSummary.filesChanged} files, +${diffSummary.additions}/-${diffSummary.deletions}).`,
          });
        });
        continue;
      }

      // ---------------- STAGE 3: NAMED CHECKS ----------------
      if (run.stage === "checks") {
        log("checks", "stage", `Running ${project.checks.length} check(s)…`);

        const checkRun = await this.executeChecks({
          projectSlug,
          runId,
          iteration: run.iteration,
          projectRoot: project.path,
          worktree: run.worktree,
          baseRef: run.baseRef,
          baseBranch: project.config.baseBranch,
          checks: project.checks,
          env: secretEnv,
          secretValues,
          onCheckDone: (item) => {
            log(
              "checks",
              "check",
              `${item.name}: ${item.passed ? "PASS" : `FAIL (exit ${item.exitCode})`} (${(item.durationMs / 1000).toFixed(1)}s)`,
            );
          },
        });

        if (signal.aborted) return;

        const passedCount = checkRun.checks.filter((c) => c.passed).length;
        const failedNames = checkRun.checks.filter((c) => !c.passed).map((c) => c.name);

        if (!checkRun.passed) {
          if (run.iteration < run.maxIterations) {
            await updateRun(projectSlug, runId, (d, tl) => {
              d.checksPassed = passedCount;
              d.checksTotal = checkRun.checks.length;
              d.iteration += 1;
              d.stage = "build";
              d.currentActivity = `Checks failed (${failedNames.join(", ")}) — looping back to Builder (${d.iteration}/${d.maxIterations})…`;
              tl.push({
                at: new Date().toISOString(),
                stage: "checks",
                message: `Checks failed: ${failedNames.join(", ")}. Returning to Builder (attempt ${d.iteration}/${d.maxIterations}).`,
              });
            });
            continue;
          }

          await updateRun(projectSlug, runId, (d, tl) => {
            d.checksPassed = passedCount;
            d.checksTotal = checkRun.checks.length;
            d.status = "blocked";
            d.currentActivity = null;
            d.blockerReason = `Checks failed after ${d.maxIterations} attempts: ${failedNames.join(", ")}`;
            tl.push({
              at: new Date().toISOString(),
              stage: "checks",
              message: `Blocked: checks failed (${failedNames.join(", ")}) at max iterations.`,
            });
          });
          return;
        }

        // If this project has GitHub CI, push the branch and start draft-PR CI now so it runs in parallel with Review.
        let startedCi: StartCiResult | null = null;
        if (project.repo && this.projectNeedsCi(project)) {
          log("ci", "stage", "Pushing branch and starting GitHub CI before Review…");
          await updateRun(projectSlug, runId, (d) => {
            d.checksPassed = passedCount;
            d.checksTotal = checkRun.checks.length;
            d.currentActivity = "Pushing branch & starting GitHub CI…";
          });

          startedCi = await this.executeStartCi({
            projectSlug,
            runId,
            iteration: run.iteration,
            projectRoot: project.path,
            worktree: run.worktree,
            repo: project.repo,
            branch: run.branch,
            baseRef: run.baseRef,
            baseBranch: project.config.baseBranch,
            taskTitle: run.taskTitle,
            env: secretEnv,
            secretValues,
            signal,
            onSpawn: (pid) => {
              void updateRun(projectSlug, runId, (d) => { d.activePid = pid; }, false);
            },
          });

          if (signal.aborted) return;

          if (!startedCi.passed) {
            const failedCi: CiGateResult = {
              iteration: run.iteration,
              passed: false,
              mode: startedCi.mode,
              headSha: startedCi.headSha,
              summary: startedCi.summary,
              excerpt: startedCi.excerpt,
              logFile: startedCi.logFile,
              durationMs: startedCi.durationMs,
              ranAt: new Date().toISOString(),
            };
            saveRunFile(projectSlug, runId, `ci-${run.iteration}.json`, JSON.stringify(failedCi, null, 2));
            log("ci", "error", `${startedCi.summary}${startedCi.excerpt ? `\n${startedCi.excerpt}` : ""}`);

            if (run.iteration < run.maxIterations) {
              await updateRun(projectSlug, runId, (d, tl) => {
                d.activePid = null;
                d.checksPassed = passedCount;
                d.checksTotal = checkRun.checks.length;
                if (startedCi?.prUrl) d.prUrl = startedCi.prUrl;
                if (startedCi?.prNumber) d.prNumber = startedCi.prNumber;
                d.iteration += 1;
                d.stage = "build";
                d.currentActivity = `CI push failed (${startedCi?.summary}) — looping back to Builder (${d.iteration}/${d.maxIterations})…`;
                tl.push({
                  at: new Date().toISOString(),
                  stage: "ci",
                  message: `CI start failed: ${startedCi?.summary}. Returning to Builder (attempt ${d.iteration}/${d.maxIterations}).`,
                });
              });
              continue;
            }

            await updateRun(projectSlug, runId, (d, tl) => {
              d.activePid = null;
              d.checksPassed = passedCount;
              d.checksTotal = checkRun.checks.length;
              if (startedCi?.prUrl) d.prUrl = startedCi.prUrl;
              if (startedCi?.prNumber) d.prNumber = startedCi.prNumber;
              d.status = "blocked";
              d.stage = "ci";
              d.currentActivity = null;
              d.blockerReason = `CI start failed after ${d.maxIterations} attempts: ${startedCi?.summary}`;
              tl.push({
                at: new Date().toISOString(),
                stage: "ci",
                message: `Blocked: CI start failed (${startedCi?.summary}) at max iterations.`,
              });
            });
            return;
          }
        }

        await updateRun(projectSlug, runId, (d, tl) => {
          d.activePid = null;
          d.checksPassed = passedCount;
          d.checksTotal = checkRun.checks.length;
          if (startedCi?.prUrl) d.prUrl = startedCi.prUrl;
          if (startedCi?.prNumber) d.prNumber = startedCi.prNumber;
          if (startedCi?.headSha) d.ciPushedSha = startedCi.headSha;
          d.stage = "review";
          d.currentActivity = `Reviewing with ${d.runners.review.harness}/${d.runners.review.model}…`;
          tl.push({
            at: new Date().toISOString(),
            stage: "checks",
            message: checkRun.checks.length
              ? `All ${checkRun.checks.length} named checks passed.${startedCi ? ` ${startedCi.summary}.` : ""}`
              : `No named checks configured — advancing to Review.${startedCi ? ` ${startedCi.summary}.` : ""}`,
          });
        });
        continue;
      }

      // ---------------- STAGE 4: REVIEWER (HIGHER MODEL) ----------------
      if (run.stage === "review") {
        mkdirSync(shotStageDir, { recursive: true });
        log("review", "stage", `Starting Reviewer (iteration ${run.iteration})…`);
        await updateRun(projectSlug, runId, (d) => {
          d.currentActivity = `Review (${d.runners.review.harness}/${d.runners.review.model})`;
        });

        const specText = existsSync(join(rDir, "spec.md")) ? readFileSync(join(rDir, "spec.md"), "utf8") : task.body;
        let checksResult: CheckRunResult | null = null;
        const checksFile = join(rDir, `checks-${run.iteration}.json`);
        if (existsSync(checksFile)) {
          try { checksResult = JSON.parse(readFileSync(checksFile, "utf8")); } catch { /* ignore */ }
        }

        const currentPolicy: MergePolicy = run.mergePolicy ?? "human-review";
        const prompt = buildReviewPrompt({
          project,
          task,
          mode: run.mode,
          iteration: run.iteration,
          baseRef: run.baseRef,
          specText,
          definitionOfDone: run.definitionOfDone,
          checksResult,
          currentMergePolicy: currentPolicy,
          screenshotDir: shotStageDir,
          ciRunning: Boolean(run.ciPushedSha),
        });

        const res = await this.executeTurn(
          projectSlug, runId,
          {
            runner: run.runners.review,
            cwd: run.worktree,
            prompt,
            readOnly: false, // Needs git diff & optional `factory screenshot`
            env: this.buildAgentEnv(run.worktree, shotStageDir, secretEnv),
          },
          {
            signal,
            onSpawn: (pid) => {
              void updateRun(projectSlug, runId, (d) => { d.activePid = pid; }, false);
            },
            onEvent: (ev) => {
              if (ev.kind === "tool" && ev.text) {
                log("review", "tool", ev.text);
              } else if (ev.kind === "error" && ev.text) {
                log("review", "error", ev.text);
              }
            },
          },
        );

        if (signal.aborted) return;
        if (res.error || res.exitCode !== 0) {
          throw new Error(`Reviewer failed: ${res.error ?? `exit ${res.exitCode}`}`);
        }

        const requiredItems = run.mode === "goal" ? run.definitionOfDone : [];
        const reviewText = res.finalText || res.allText;
        const parsed = parseReviewOutput(reviewText, requiredItems);

        const reviewRecord: ReviewResult = {
          iteration: run.iteration,
          verdict: parsed.verdict,
          summary: parsed.summary,
          findings: parsed.findings,
          downgradedToHumanReview: parsed.downgradedToHumanReview,
          downgradeReason: parsed.downgradeReason,
          reviewedAt: new Date().toISOString(),
        };

        saveRunFile(projectSlug, runId, `review-${run.iteration}.md`, reviewText);
        saveRunFile(projectSlug, runId, `review-${run.iteration}.json`, JSON.stringify(reviewRecord, null, 2));

        const reviewShots = project.config.visual ? collectScreenshots(projectSlug, runId, run.iteration, shotStageDir) : [];
        const checklistPassed = parsed.findings.filter((f) => f.passed).length;
        const checklistTotal = parsed.findings.length;

        if (parsed.verdict === "FAIL") {
          const failedCount = parsed.findings.filter((f) => !f.passed).length;
          if (run.iteration < run.maxIterations) {
            await updateRun(projectSlug, runId, (d, tl) => {
              d.activePid = null;
              d.checklistPassed = checklistPassed;
              d.checklistTotal = checklistTotal;
              if (reviewShots.length) d.screenshots = this.mergeScreenshots(d.screenshots, reviewShots);
              d.iteration += 1;
              d.stage = "build";
              d.currentActivity = `Review found ${failedCount || 1} issue(s) — looping back to Builder (${d.iteration}/${d.maxIterations})…`;
              tl.push({
                at: new Date().toISOString(),
                stage: "review",
                message: `Review FAIL: ${parsed.summary} Returning to Builder (${d.iteration}/${d.maxIterations}).`,
              });
            });
            continue;
          }

          await updateRun(projectSlug, runId, (d, tl) => {
            d.activePid = null;
            d.checklistPassed = checklistPassed;
            d.checklistTotal = checklistTotal;
            if (reviewShots.length) d.screenshots = this.mergeScreenshots(d.screenshots, reviewShots);
            d.status = "blocked";
            d.currentActivity = null;
            d.blockerReason = `Review failed at max iterations (${d.maxIterations}): ${parsed.summary}`;
            tl.push({
              at: new Date().toISOString(),
              stage: "review",
              message: `Blocked: Review FAIL at max iterations (${parsed.summary}).`,
            });
          });
          return;
        }

        // Review PASSED! Apply one-way downgrade if Reviewer flagged larger/riskier diff
        let finalPolicy = currentPolicy;
        let finalScopeReason = run.scopeReason;
        let downgraded = false;
        if (parsed.downgradedToHumanReview && finalPolicy === "auto-merge" && run.mergeOverride !== "force-auto-merge") {
          finalPolicy = "human-review";
          finalScopeReason = parsed.downgradeReason || "Reviewer downgraded scope from auto-merge to human review.";
          downgraded = true;
        }

        const needsCi = this.projectNeedsCi(project);
        await updateRun(projectSlug, runId, (d, tl) => {
          d.activePid = null;
          d.checklistPassed = checklistPassed;
          d.checklistTotal = checklistTotal;
          if (reviewShots.length) d.screenshots = this.mergeScreenshots(d.screenshots, reviewShots);
          d.mergePolicy = finalPolicy;
          d.scopeReason = finalScopeReason;
          d.downgradedByReviewer = d.downgradedByReviewer || downgraded;
          d.stage = needsCi ? "ci" : "merge";
          d.currentActivity = needsCi
            ? "Waiting for GitHub CI to pass…"
            : finalPolicy === "auto-merge"
              ? "Merging changes…"
              : "Preparing PR for your review…";
          tl.push({
            at: new Date().toISOString(),
            stage: "review",
            message: `Review PASS: ${parsed.summary}${downgraded ? ` (downgraded to human review: ${finalScopeReason})` : ""}`,
          });
        });
        continue;
      }

      // ---------------- STAGE 5: GITHUB CI GATE ----------------
      if (run.stage === "ci") {
        if (!project.repo || !this.projectNeedsCi(project)) {
          await updateRun(projectSlug, runId, (d) => {
            d.stage = "merge";
            d.currentActivity = d.mergePolicy === "auto-merge" ? "Merging changes…" : "Preparing PR for your review…";
          });
          continue;
        }

        log("ci", "stage", `Waiting for GitHub CI (iteration ${run.iteration})…`);
        await updateRun(projectSlug, runId, (d) => {
          d.currentActivity = "Waiting for GitHub CI checks…";
        });

        const ciResult = await this.executeWaitCi({
          projectSlug,
          runId,
          iteration: run.iteration,
          projectRoot: project.path,
          worktree: run.worktree,
          repo: project.repo,
          branch: run.branch,
          baseRef: run.baseRef,
          baseBranch: project.config.baseBranch,
          taskTitle: run.taskTitle,
          pushedSha: run.ciPushedSha,
          env: secretEnv,
          secretValues,
          signal,
          onSpawn: (pid) => {
            void updateRun(projectSlug, runId, (d) => { d.activePid = pid; }, false);
          },
          onProgress: (msg) => {
            log("ci", "info", msg);
            void updateRun(projectSlug, runId, (d) => { d.currentActivity = msg; }, false);
          },
        });

        if (signal.aborted) return;

        log(
          "ci",
          "check",
          `GitHub CI: ${ciResult.passed ? "PASS" : "FAIL"} (${(ciResult.durationMs / 1000).toFixed(1)}s) — ${ciResult.summary}`,
        );

        if (!ciResult.passed) {
          if (run.iteration < run.maxIterations) {
            await updateRun(projectSlug, runId, (d, tl) => {
              d.activePid = null;
              d.iteration += 1;
              d.stage = "build";
              d.currentActivity = `GitHub CI failed (${ciResult.summary}) — looping back to Builder (${d.iteration}/${d.maxIterations})…`;
              tl.push({
                at: new Date().toISOString(),
                stage: "ci",
                message: `GitHub CI failed: ${ciResult.summary}. Returning to Builder (attempt ${d.iteration}/${d.maxIterations}).`,
              });
            });
            continue;
          }

          await updateRun(projectSlug, runId, (d, tl) => {
            d.activePid = null;
            d.status = "blocked";
            d.currentActivity = null;
            d.blockerReason = `GitHub CI failed at max iterations (${d.maxIterations}): ${ciResult.summary}`;
            tl.push({
              at: new Date().toISOString(),
              stage: "ci",
              message: `Blocked: GitHub CI failed at max iterations (${ciResult.summary}).`,
            });
          });
          return;
        }

        const policy: MergePolicy = run.mergePolicy ?? "human-review";
        await updateRun(projectSlug, runId, (d, tl) => {
          d.activePid = null;
          d.ciPushedSha = ciResult.headSha || d.ciPushedSha;
          d.stage = "merge";
          d.currentActivity = policy === "auto-merge" ? "Merging changes…" : "Preparing PR for your review…";
          tl.push({
            at: new Date().toISOString(),
            stage: "ci",
            message: `GitHub CI passed: ${ciResult.summary}.`,
          });
        });
        continue;
      }

      // ---------------- STAGE 6: MERGE / HUMAN REVIEW GATE ----------------
      if (run.stage === "merge") {
        const ahead = await commitsAhead(run.worktree, run.baseRef);
        if (ahead === 0) {
          await updateRun(projectSlug, runId, (d, tl) => {
            d.status = "blocked";
            d.currentActivity = null;
            d.blockerReason = "No commits were produced on the run branch.";
            tl.push({ at: new Date().toISOString(), stage: "merge", message: "Stopped: zero commits ahead of base branch." });
          });
          return;
        }

        const diffSummary = await computeDiffSummary(run.worktree, run.baseRef);
        const policy: MergePolicy = run.mergePolicy ?? "human-review";

        let latestChecks: CheckRunResult | null = null;
        let latestReview: ReviewResult | null = null;
        let latestCi: CiGateResult | null = null;
        const cPath = join(rDir, `checks-${run.iteration}.json`);
        const rvPath = join(rDir, `review-${run.iteration}.json`);
        const ciPath = join(rDir, `ci-${run.iteration}.json`);
        if (existsSync(cPath)) try { latestChecks = JSON.parse(readFileSync(cPath, "utf8")); } catch { /* ignore */ }
        if (existsSync(rvPath)) try { latestReview = JSON.parse(readFileSync(rvPath, "utf8")); } catch { /* ignore */ }
        if (existsSync(ciPath)) try { latestCi = JSON.parse(readFileSync(ciPath, "utf8")); } catch { /* ignore */ }

        if (project.repo) {
          // Publish visual check screenshots to orphan `factory-screenshots` branch (clean code diff!)
          let screenshots = run.screenshots;
          if (screenshots.length > 0) {
            screenshots = await publishScreenshotsToGithub(project.path, project.repo, project.slug, runId, screenshots);
          }

          const prBody = redact(
            buildPrBody({
              taskTitle: run.taskTitle,
              mode: run.mode,
              scopeReason: run.scopeReason,
              mergePolicy: policy,
              whatChanged: run.whatChanged,
              checks: latestChecks,
              review: latestReview,
              ci: latestCi,
              diff: diffSummary,
              screenshots,
              issueNumber: run.issueNumber,
            }),
          );

          const { prUrl, prNumber } = await this.executePushPr({
            repoPath: project.path,
            worktree: run.worktree,
            repoSlug: project.repo,
            branch: run.branch,
            baseBranch: project.config.baseBranch,
            title: run.taskTitle,
            body: prBody,
            draft: false,
          });

          if (policy === "auto-merge") {
            const mergeRes = await this.executeMergePr(project.repo, prNumber, run.issueNumber);
            if (!mergeRes.merged) {
              await updateRun(projectSlug, runId, (d, tl) => {
                d.prUrl = prUrl;
                d.prNumber = prNumber;
                d.diffSummary = diffSummary;
                d.screenshots = screenshots;
                d.status = "ready-for-review";
                d.currentActivity = null;
                d.scopeReason = `Auto-merge could not complete automatically (${mergeRes.error}) — ready for your merge.`;
                tl.push({ at: new Date().toISOString(), stage: "merge", message: `PR #${prNumber} opened; auto-merge fallback to human review.` });
              });
              await this.deps.updateTaskStatus(project.slug, task.slug, "review", runId);
              return;
            }

            await removeRunWorktree(project.path, run.worktree);
            await updateRun(projectSlug, runId, (d, tl) => {
              d.prUrl = prUrl;
              d.prNumber = prNumber;
              d.diffSummary = diffSummary;
              d.screenshots = screenshots;
              d.worktree = null;
              d.status = "done";
              d.mergedVia = "auto-merged";
              d.currentActivity = null;
              d.finishedAt = new Date().toISOString();
              tl.push({
                at: new Date().toISOString(),
                stage: "merge",
                message: mergeRes.autoMergeEnabled
                  ? `PR #${prNumber} opened with GitHub auto-merge enabled.`
                  : `PR #${prNumber} auto-merged and worktree cleaned up.`,
              });
            });
            await this.deps.updateTaskStatus(project.slug, task.slug, "done", runId);
            return;
          }

          // Human review required due to scope
          await updateRun(projectSlug, runId, (d, tl) => {
            d.prUrl = prUrl;
            d.prNumber = prNumber;
            d.diffSummary = diffSummary;
            d.screenshots = screenshots;
            d.status = "ready-for-review";
            d.currentActivity = null;
            tl.push({
              at: new Date().toISOString(),
              stage: "merge",
              message: `${latestCi && latestCi.passed && !latestCi.skipped ? "All checks, review & CI passed" : "All checks & review passed"} — PR #${prNumber} ready for your review (${d.scopeReason ?? "scope"}).`,
            });
          });
          await this.deps.updateTaskStatus(project.slug, task.slug, "review", runId);
          return;
        }

        // Local-only repository (no GitHub remote)
        if (policy === "auto-merge") {
          const localRes = await mergeLocalBranch(project.path, project.config.baseBranch, run.branch, `${run.taskTitle}`);
          if (!localRes.ok) {
            await updateRun(projectSlug, runId, (d, tl) => {
              d.diffSummary = diffSummary;
              d.status = "blocked";
              d.currentActivity = null;
              d.blockerReason = localRes.error ?? "Local merge conflict";
              tl.push({ at: new Date().toISOString(), stage: "merge", message: `Merge blocked: ${localRes.error}` });
            });
            return;
          }

          await removeRunWorktree(project.path, run.worktree);
          await updateRun(projectSlug, runId, (d, tl) => {
            d.diffSummary = diffSummary;
            d.worktree = null;
            d.status = "done";
            d.mergedVia = "auto-merged";
            d.currentActivity = null;
            d.finishedAt = new Date().toISOString();
            tl.push({
              at: new Date().toISOString(),
              stage: "merge",
              message: `Auto-merged into ${project.config.baseBranch} and cleaned up worktree.`,
            });
          });
          await this.deps.updateTaskStatus(project.slug, task.slug, "done", runId);
          return;
        }

        // Local repo + human-review
        await updateRun(projectSlug, runId, (d, tl) => {
          d.diffSummary = diffSummary;
          d.status = "ready-for-review";
          d.currentActivity = null;
          tl.push({
            at: new Date().toISOString(),
            stage: "merge",
            message: `All checks & review passed — waiting for your review before merging into ${project.config.baseBranch}.`,
          });
        });
        await this.deps.updateTaskStatus(project.slug, task.slug, "review", runId);
        return;
      }
    }
  }

  async answerQuestions(runId: string, answers: string): Promise<RunSummary> {
    const loc = findRunLocation(runId);
    if (!loc) throw new Error(`Run not found: ${runId}`);
    const updated = await updateRun(loc.projectSlug, loc.runId, (d, tl) => {
      if (d.status !== "needs-input") throw new Error("Run is not waiting for answers.");
      d.status = "running";
      d.questions = [];
      d.blockerReason = null;
      d.currentActivity = "Resuming Spec Writer with your answers…";
      tl.push({ at: new Date().toISOString(), stage: "spec", message: "Human answered spec questions — resuming." });
    });
    this.launchLoop(loc.projectSlug, loc.runId, { answeredQuestions: answers });
    return toRunSummary(updated);
  }

  async approveAndMerge(runId: string): Promise<RunSummary> {
    const loc = findRunLocation(runId);
    if (!loc) throw new Error(`Run not found: ${runId}`);
    const loaded = loadStoredRun(loc.projectSlug, loc.runId);
    if (!loaded) throw new Error(`Run not found: ${runId}`);
    const run = loaded.data;
    if (run.status !== "ready-for-review") throw new Error("Run is not ready for review.");
    const project = this.deps.getProject(run.project);
    if (!project) throw new Error(`Project not found: ${run.project}`);

    if (project.repo && run.prNumber) {
      const res = await this.executeMergePr(project.repo, run.prNumber, run.issueNumber);
      if (!res.merged) throw new Error(res.error ?? "Failed to merge PR");
    } else {
      const res = await mergeLocalBranch(project.path, project.config.baseBranch, run.branch, run.taskTitle);
      if (!res.ok) throw new Error(res.error ?? "Local merge failed");
    }

    await removeRunWorktree(project.path, run.worktree);
    const updated = await updateRun(loc.projectSlug, loc.runId, (d, tl) => {
      d.worktree = null;
      d.status = "done";
      d.mergedVia = "approved";
      d.currentActivity = null;
      d.finishedAt = new Date().toISOString();
      tl.push({ at: new Date().toISOString(), stage: "merge", message: "Approved by human and merged." });
    });
    await this.deps.updateTaskStatus(run.project, run.taskSlug, "done", runId);
    return toRunSummary(updated);
  }

  async requestChanges(runId: string, feedback: string): Promise<RunSummary> {
    const loc = findRunLocation(runId);
    if (!loc) throw new Error(`Run not found: ${runId}`);
    const updated = await updateRun(loc.projectSlug, loc.runId, (d, tl) => {
      if (d.status !== "ready-for-review" && d.status !== "blocked") {
        throw new Error("Run cannot accept change requests in its current state.");
      }
      d.userFeedback.push(feedback.trim());
      d.iteration += 1;
      if (d.iteration > d.maxIterations) d.maxIterations = d.iteration + 2;
      d.stage = "build";
      d.status = "running";
      d.blockerReason = null;
      d.currentActivity = "Applying your requested changes…";
      tl.push({ at: new Date().toISOString(), stage: "build", message: `Human requested changes: ${feedback.trim().slice(0, 120)}` });
    });
    await this.deps.updateTaskStatus(updated.project, updated.taskSlug, "active", runId);
    this.launchLoop(loc.projectSlug, loc.runId);
    return toRunSummary(updated);
  }

  async resumeRun(runId: string, guidance?: string): Promise<RunSummary> {
    const loc = findRunLocation(runId);
    if (!loc) throw new Error(`Run not found: ${runId}`);
    const updated = await updateRun(loc.projectSlug, loc.runId, (d, tl) => {
      if (d.status !== "interrupted" && d.status !== "blocked") {
        throw new Error(`Cannot resume run in status: ${d.status}`);
      }
      if (guidance?.trim()) {
        d.userFeedback.push(guidance.trim());
      }
      if (d.status === "blocked") {
        const hasGuidance = Boolean(guidance?.trim());
        if (d.stage === "spec") {
          // Retry Spec Writer without skipping straight to Build.
        } else if (hasGuidance) {
          if (d.stage !== "build" || d.iteration >= d.maxIterations) {
            d.iteration += 1;
            d.maxIterations = Math.max(d.maxIterations, d.iteration + 2);
          }
          d.stage = "build";
        } else if (d.stage === "review") {
          const completedReview = existsSync(join(runDir(loc.projectSlug, loc.runId), `review-${d.iteration}.json`));
          if (completedReview) {
            d.iteration += 1;
            d.maxIterations = Math.max(d.maxIterations, d.iteration + 2);
            d.stage = "build";
          }
          // Otherwise Reviewer failed before producing a verdict (e.g. rate limit/crash): retry Review directly.
        } else if (d.stage === "ci") {
          const completedCi = existsSync(join(runDir(loc.projectSlug, loc.runId), `ci-${d.iteration}.json`));
          if (completedCi) {
            d.iteration += 1;
            d.maxIterations = Math.max(d.maxIterations, d.iteration + 2);
            d.stage = "build";
          }
          // Otherwise CI gate failed before producing a result (e.g. transient API/crash): retry CI directly.
        } else if (d.stage === "build") {
          // Builder failed mid-stage (e.g. rate limit/crash): retry Build on the same iteration.
          d.maxIterations = Math.max(d.maxIterations, d.iteration);
        } else {
          d.iteration += 1;
          d.maxIterations = Math.max(d.maxIterations, d.iteration + 2);
          d.stage = "build";
        }
      }
      d.status = "running";
      d.blockerReason = null;
      d.currentActivity = `Resuming ${d.stage} stage…`;
      tl.push({
        at: new Date().toISOString(),
        stage: "system",
        message: `Resumed by human${guidance?.trim() ? ` with guidance` : ""}.`,
      });
    });
    this.launchLoop(loc.projectSlug, loc.runId);
    return toRunSummary(updated);
  }

  async cancelRun(runId: string): Promise<RunSummary> {
    const loc = findRunLocation(runId);
    if (!loc) throw new Error(`Run not found: ${runId}`);
    const ctrl = this.controllers.get(runId);
    if (ctrl) ctrl.abort();

    const loaded = loadStoredRun(loc.projectSlug, loc.runId);
    const project = loaded ? this.deps.getProject(loaded.data.project) : null;
    if (loaded?.data.worktree && project) {
      await removeRunWorktree(project.path, loaded.data.worktree).catch(() => {});
    }

    const updated = await updateRun(loc.projectSlug, loc.runId, (d, tl) => {
      d.status = "cancelled";
      d.activePid = null;
      d.worktree = null;
      d.currentActivity = null;
      d.finishedAt = new Date().toISOString();
      tl.push({ at: new Date().toISOString(), stage: "system", message: "Cancelled by human." });
    });
    await this.deps.updateTaskStatus(updated.project, updated.taskSlug, "backlog");
    return toRunSummary(updated);
  }
}
