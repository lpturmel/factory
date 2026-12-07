import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CiGateResult, CiWorkflowRunSummary } from "../../shared/types.ts";
import { localHost, type ExecOptions, type ExecResult } from "../core/host.ts";
import { writeFileAtomic } from "../core/md.ts";
import { runDir } from "../core/paths.ts";
import { redactSecrets } from "../secrets/store.ts";
import { extractFailureExcerpt, stripAnsi } from "./excerpt.ts";

export type CiGateMode = "script" | "github";
export type CiExec = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface StartCiOptions {
  projectSlug: string;
  runId: string;
  iteration: number;
  projectRoot: string;
  worktree: string;
  repo: string;
  branch: string;
  baseRef: string;
  baseBranch: string;
  taskTitle: string;
  env?: Record<string, string>;
  secretValues?: string[];
  signal?: AbortSignal;
  pushTimeoutMs?: number;
  onSpawn?: (pid: number) => void;
  exec?: CiExec;
}

export interface StartCiResult {
  mergeConflict?: boolean;
  passed: boolean;
  mode: CiGateMode;
  headSha: string;
  prUrl: string | null;
  prNumber: number | null;
  summary: string;
  excerpt: string;
  logFile: string;
  durationMs: number;
}

export interface WaitCiOptions extends StartCiOptions {
  pushedSha?: string | null;
  waitTimeoutMs?: number;
  pollMs?: number;
  settleMs?: number;
  onProgress?: (message: string) => void;
}

interface GhWorkflowRun {
  databaseId: number;
  workflowName: string;
  status: string;
  conclusion: string | null;
  url: string;
  attempt: number;
}

const DEFAULT_PUSH_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_WAIT_TIMEOUT_MS = 180 * 60 * 1000;
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_SETTLE_MS = 90_000;

export function hasCiGate(projectPath: string, repo: string | null): CiGateMode | null {
  if (!repo) return null;
  if (existsSync(join(projectPath, ".factory", "scripts", "ci.sh"))) {
    return "script";
  }
  const workflowsDir = join(projectPath, ".github", "workflows");
  if (existsSync(workflowsDir)) {
    try {
      const files = readdirSync(workflowsDir);
      if (files.some((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
        return "github";
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function okCiConclusion(conclusion: string | null | undefined): boolean {
  const norm = (conclusion ?? "").toLowerCase();
  return norm === "success" || norm === "skipped" || norm === "neutral";
}

export function isDeterministicCiFailure(log: string): boolean {
  return /error\[E\d{4}\]|error TS\d+|^Diff in |\d+ problems? \([1-9]\d* errors?|is routed in backend\/src\/router\.rs but has no row|has a coverage row but is not routed/m.test(
    log,
  );
}

export function parseScriptCiRuns(stdout: string): CiWorkflowRunSummary[] {
  const out: CiWorkflowRunSummary[] = [];
  for (const line of stripAnsi(stdout).split(/\r?\n/)) {
    const m = /^\s{2}(.+?):\s+([a-zA-Z_-]+),\s+attempt\s+(\d+)\s+\((https?:\/\/[^)]+)\)\s*$/.exec(line);
    if (m) {
      out.push({
        name: m[1].trim(),
        conclusion: m[2].trim(),
        attempt: Number(m[3]),
        url: m[4].trim(),
      });
    }
  }
  return out;
}

function buildCiEnv(opts: StartCiOptions, stepName: string): Record<string, string> {
  return {
    ...(opts.env ?? {}),
    FACTORY_PROJECT_ROOT: opts.projectRoot,
    FACTORY_WORKTREE: opts.worktree,
    FACTORY_OUT_DIR: runDir(opts.projectSlug, opts.runId),
    FACTORY_RUN_ID: opts.runId,
    FACTORY_BASE_REF: opts.baseRef,
    FACTORY_BASE_BRANCH: opts.baseBranch,
    FACTORY_BRANCH: opts.branch,
    FACTORY_TASK_TITLE: opts.taskTitle,
    FACTORY_REPO: opts.repo,
    FACTORY_STEP: stepName,
  };
}

async function readHeadSha(exec: CiExec, worktree: string): Promise<string> {
  const res = await exec(["git", "rev-parse", "HEAD"], { cwd: worktree });
  return res.exitCode === 0 ? res.stdout.trim() : "";
}

async function lookupOpenPr(
  exec: CiExec,
  repo: string,
  branch: string,
  worktree: string,
): Promise<{ prUrl: string | null; prNumber: number | null }> {
  const res = await exec(
    ["gh", "pr", "view", branch, "--repo", repo, "--json", "number,url,state"],
    { cwd: worktree },
  );
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return { prUrl: null, prNumber: null };
  }
  try {
    const parsed = JSON.parse(res.stdout) as { number?: number; url?: string; state?: string };
    if (parsed.state === "OPEN" && parsed.url && typeof parsed.number === "number") {
      return { prUrl: parsed.url, prNumber: parsed.number };
    }
  } catch {
    // ignore
  }
  return { prUrl: null, prNumber: null };
}

function parsePrFromText(text: string): { prUrl: string | null; prNumber: number | null } {
  const m = /(https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/(\d+))/.exec(text);
  if (!m) return { prUrl: null, prNumber: null };
  return { prUrl: m[1], prNumber: Number(m[2]) };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function writeCiLog(
  projectSlug: string,
  runId: string,
  logRel: string,
  content: string,
  secretValues: string[],
): void {
  const dir = runDir(projectSlug, runId);
  writeFileAtomic(join(dir, logRel), redactSecrets(content, secretValues));
}

function persistCiResult(projectSlug: string, runId: string, result: CiGateResult): CiGateResult {
  const dir = runDir(projectSlug, runId);
  writeFileAtomic(join(dir, `ci-${result.iteration}.json`), JSON.stringify(result, null, 2));
  return result;
}

/**
 * Starts GitHub CI before Review by pushing the run branch and opening/updating a draft PR
 * (or running `.factory/scripts/ci.sh push` when the repo defines one).
 */
export async function startCiGate(opts: StartCiOptions): Promise<StartCiResult> {
  const exec = opts.exec ?? ((argv, o) => localHost.exec(argv, o));
  const mode = hasCiGate(opts.projectRoot, opts.repo) ?? "github";
  const secretVals = opts.secretValues ?? [];
  const logRel = `logs/iter-${opts.iteration}-ci-push.log`;
  const started = Date.now();
  const headSha = await readHeadSha(exec, opts.worktree);

  if (mode === "script") {
    const cmd = 'bash "$FACTORY_PROJECT_ROOT/.factory/scripts/ci.sh" push';
    const res = await exec(["bash", "-e", "-o", "pipefail", "-c", cmd], {
      cwd: opts.worktree,
      env: buildCiEnv(opts, "04-push.md"),
      timeoutMs: opts.pushTimeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS,
      signal: opts.signal,
      onSpawn: opts.onSpawn,
    });
    const fullLog = [
      `$ ${cmd}`,
      `# exit=${res.exitCode} duration=${res.durationMs}ms`,
      "",
      stripAnsi(res.stdout),
      res.stderr.trim() ? `\n--- stderr ---\n${stripAnsi(res.stderr)}` : "",
    ]
      .join("\n")
      .trimEnd() + "\n";
    writeCiLog(opts.projectSlug, opts.runId, logRel, fullLog, secretVals);

    let pr = parsePrFromText(`${res.stdout}\n${res.stderr}`);
    if (!pr.prUrl) {
      pr = await lookupOpenPr(exec, opts.repo, opts.branch, opts.worktree);
    }

    const passed = res.exitCode === 0;
    // Platform's push script checks mergeability after successfully creating a draft.
    const mergeConflict = !passed && /the pull request for [^\r\n]+ conflicts with its base\b/i.test(fullLog);
    const excerpt = passed ? "" : redactSecrets(extractFailureExcerpt(res.stdout, res.stderr), secretVals);
    return {
      passed,
      mode,
      headSha,
      prUrl: pr.prUrl,
      prNumber: pr.prNumber,
      mergeConflict,
      summary: mergeConflict ? "PR has merge conflicts with base branch" : passed ? `Pushed ${headSha.slice(0, 7)} and started GitHub CI` : `CI push failed (exit ${res.exitCode})`,
      excerpt,
      logFile: logRel,
      durationMs: Date.now() - started,
    };
  }

  // Generic GitHub Actions mode: push branch, ensure draft PR exists, verify mergeability.
  const logLines: string[] = [];
  const push = await exec(["git", "push", "--force-with-lease", "-u", "origin", opts.branch], {
    cwd: opts.worktree,
    timeoutMs: opts.pushTimeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS,
    signal: opts.signal,
    onSpawn: opts.onSpawn,
  });
  logLines.push(`$ git push --force-with-lease -u origin ${opts.branch}`, stripAnsi(push.stdout), stripAnsi(push.stderr));
  if (push.exitCode !== 0) {
    writeCiLog(opts.projectSlug, opts.runId, logRel, logLines.join("\n") + "\n", secretVals);
    return {
      passed: false,
      mode,
      headSha,
      prUrl: null,
      prNumber: null,
      summary: `git push failed (exit ${push.exitCode})`,
      excerpt: redactSecrets(extractFailureExcerpt(push.stdout, push.stderr), secretVals),
      logFile: logRel,
      durationMs: Date.now() - started,
    };
  }

  let pr = await lookupOpenPr(exec, opts.repo, opts.branch, opts.worktree);
  if (!pr.prUrl) {
    const draftBody = `Factory run \`${opts.runId}\`. Draft while Factory verifies review and GitHub CI; it will be marked ready once all checks pass.`;
    const created = await exec(
      [
        "gh",
        "pr",
        "create",
        "--draft",
        "--repo",
        opts.repo,
        "--base",
        opts.baseBranch,
        "--head",
        opts.branch,
        "--title",
        opts.taskTitle,
        "--body",
        draftBody,
      ],
      { cwd: opts.worktree, signal: opts.signal, onSpawn: opts.onSpawn },
    );
    logLines.push(`$ gh pr create --draft --repo ${opts.repo}`, stripAnsi(created.stdout), stripAnsi(created.stderr));
    if (created.exitCode !== 0) {
      writeCiLog(opts.projectSlug, opts.runId, logRel, logLines.join("\n") + "\n", secretVals);
      return {
        passed: false,
        mode,
        headSha,
        prUrl: null,
        prNumber: null,
        summary: `Failed to open draft PR (exit ${created.exitCode})`,
        excerpt: redactSecrets(extractFailureExcerpt(created.stdout, created.stderr), secretVals),
        logFile: logRel,
        durationMs: Date.now() - started,
      };
    }
    pr = parsePrFromText(`${created.stdout}\n${created.stderr}`);
  }

  // Check for merge conflicts (GitHub runs no pull_request workflows for conflicting PRs).
  for (let i = 0; i < 5; i++) {
    if (opts.signal?.aborted) break;
    const mRes = await exec(
      ["gh", "pr", "view", opts.branch, "--repo", opts.repo, "--json", "mergeable", "-q", ".mergeable"],
      { cwd: opts.worktree, signal: opts.signal },
    );
    const mergeable = mRes.stdout.trim();
    logLines.push(`mergeable=${mergeable || "UNKNOWN"}`);
    if (mergeable === "MERGEABLE") break;
    if (mergeable === "CONFLICTING") {
      const msg = `PR for ${opts.branch} conflicts with ${opts.baseBranch}, so GitHub will not run pull_request CI. Merge origin/${opts.baseBranch} into the branch and resolve conflicts.`;
      logLines.push(msg);
      writeCiLog(opts.projectSlug, opts.runId, logRel, logLines.join("\n") + "\n", secretVals);
      return {
        passed: false,
        mode,
        headSha,
        prUrl: pr.prUrl,
        prNumber: pr.prNumber,
        mergeConflict: true,
        summary: "PR has merge conflicts with base branch",
        excerpt: msg,
        logFile: logRel,
        durationMs: Date.now() - started,
      };
    }
    if (i < 4) await sleepAbortable(3_000, opts.signal);
  }

  writeCiLog(opts.projectSlug, opts.runId, logRel, logLines.join("\n") + "\n", secretVals);
  return {
    passed: true,
    mode,
    headSha,
    prUrl: pr.prUrl,
    prNumber: pr.prNumber,
    summary: `Pushed ${headSha.slice(0, 7)}${pr.prNumber ? ` (draft PR #${pr.prNumber})` : ""}`,
    excerpt: "",
    logFile: logRel,
    durationMs: Date.now() - started,
  };
}

/**
 * Waits for GitHub CI to pass for the exact HEAD commit before merging or requesting human review.
 * Persists `ci-<iteration>.json` and `logs/iter-<iteration>-ci.log`.
 */
export async function waitCiGate(opts: WaitCiOptions): Promise<CiGateResult> {
  const exec = opts.exec ?? ((argv, o) => localHost.exec(argv, o));
  const mode = hasCiGate(opts.projectRoot, opts.repo) ?? "github";
  const secretVals = opts.secretValues ?? [];
  const logRel = `logs/iter-${opts.iteration}-ci.log`;
  const started = Date.now();
  const headSha = await readHeadSha(exec, opts.worktree);

  // Guard: worktree must be clean so CI judges the exact commit that will merge.
  const dirty = await exec(["git", "status", "--porcelain"], { cwd: opts.worktree });
  if (dirty.exitCode === 0 && dirty.stdout.trim()) {
    const msg = `Worktree has uncommitted changes before CI gate:\n${dirty.stdout.trim()}`;
    writeCiLog(opts.projectSlug, opts.runId, logRel, msg + "\n", secretVals);
    return persistCiResult(opts.projectSlug, opts.runId, {
      iteration: opts.iteration,
      passed: false,
      mode,
      headSha,
      summary: "Worktree has uncommitted changes",
      excerpt: msg,
      logFile: logRel,
      durationMs: Date.now() - started,
      ranAt: new Date().toISOString(),
    });
  }

  // Ensure HEAD is pushed (handles resuming straight into `ci` after a restart or skipped push).
  if (!opts.pushedSha || opts.pushedSha !== headSha) {
    const remoteRes = await exec(["git", "ls-remote", "origin", `refs/heads/${opts.branch}`], {
      cwd: opts.worktree,
      signal: opts.signal,
    });
    const remoteSha = remoteRes.stdout.trim().split(/\s+/)[0] ?? "";
    if (remoteSha !== headSha) {
      opts.onProgress?.(`Pushing ${headSha.slice(0, 7)} and starting GitHub CI…`);
      const pushed = await startCiGate(opts);
      if (!pushed.passed) {
        return persistCiResult(opts.projectSlug, opts.runId, {
          iteration: opts.iteration,
          passed: false,
          mode,
          headSha,
          summary: pushed.summary,
          excerpt: pushed.excerpt,
          logFile: pushed.logFile,
          durationMs: Date.now() - started,
          ranAt: new Date().toISOString(),
        });
      }
    }
  }

  if (mode === "script") {
    opts.onProgress?.(`Waiting for GitHub CI on ${headSha.slice(0, 7)} (ci.sh wait)…`);
    const cmd = 'bash "$FACTORY_PROJECT_ROOT/.factory/scripts/ci.sh" wait';
    const res = await exec(["bash", "-e", "-o", "pipefail", "-c", cmd], {
      cwd: opts.worktree,
      env: buildCiEnv(opts, "06-ci.md"),
      timeoutMs: opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
      signal: opts.signal,
      onSpawn: opts.onSpawn,
    });
    const fullLog = [
      `$ ${cmd}`,
      `# exit=${res.exitCode} duration=${res.durationMs}ms`,
      "",
      stripAnsi(res.stdout),
      res.stderr.trim() ? `\n--- stderr ---\n${stripAnsi(res.stderr)}` : "",
    ]
      .join("\n")
      .trimEnd() + "\n";
    writeCiLog(opts.projectSlug, opts.runId, logRel, fullLog, secretVals);

    const passed = res.exitCode === 0;
    const runs = parseScriptCiRuns(res.stdout);
    const excerpt = passed ? "" : redactSecrets(extractFailureExcerpt(res.stdout, res.stderr), secretVals);
    const summary = passed
      ? runs.length
        ? `${runs.length} workflow run(s) passed on ${headSha.slice(0, 7)}`
        : `CI passed for ${headSha.slice(0, 7)}`
      : `GitHub CI failed (exit ${res.exitCode})`;

    return persistCiResult(opts.projectSlug, opts.runId, {
      iteration: opts.iteration,
      passed,
      mode,
      headSha,
      summary,
      excerpt,
      logFile: logRel,
      durationMs: Date.now() - started,
      ranAt: new Date().toISOString(),
      runs: runs.length ? runs : undefined,
    });
  }

  // Generic GitHub Actions watcher: poll pull_request runs for HEAD until stable & green.
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
  const deadline = started + (opts.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
  const retried = new Map<number, number>();
  const flaked = new Set<number>();
  const logLines: string[] = [`Waiting for GitHub Actions pull_request runs on ${opts.repo}@${headSha}`];
  let prevSnapshot = "";
  let stableSince: number | null = null;

  while (!opts.signal?.aborted) {
    if (Date.now() > deadline) {
      const msg = `Timed out waiting for GitHub CI on ${headSha.slice(0, 7)}`;
      logLines.push(msg);
      writeCiLog(opts.projectSlug, opts.runId, logRel, logLines.join("\n") + "\n", secretVals);
      return persistCiResult(opts.projectSlug, opts.runId, {
        iteration: opts.iteration,
        passed: false,
        mode,
        headSha,
        summary: msg,
        excerpt: msg,
        logFile: logRel,
        durationMs: Date.now() - started,
        ranAt: new Date().toISOString(),
      });
    }

    const listRes = await exec(
      [
        "gh",
        "run",
        "list",
        "--repo",
        opts.repo,
        "--commit",
        headSha,
        "--event",
        "pull_request",
        "--limit",
        "100",
        "--json",
        "databaseId,workflowName,status,conclusion,url,attempt",
      ],
      { cwd: opts.worktree, signal: opts.signal },
    );
    if (listRes.exitCode !== 0) {
      logLines.push(`gh run list failed (exit ${listRes.exitCode}); retrying…`);
      await sleepAbortable(pollMs, opts.signal);
      continue;
    }

    let runs: GhWorkflowRun[] = [];
    try {
      runs = JSON.parse(listRes.stdout || "[]") as GhWorkflowRun[];
    } catch {
      logLines.push("Could not parse gh run list JSON; retrying…");
      await sleepAbortable(pollMs, opts.signal);
      continue;
    }

    let pending = 0;
    for (const r of runs) {
      if (r.status !== "completed") {
        pending++;
        continue;
      }
      if (okCiConclusion(r.conclusion)) {
        const retriedAttempt = retried.get(r.databaseId);
        if (retriedAttempt !== undefined) {
          if (r.attempt <= retriedAttempt) {
            pending++;
            continue;
          }
          if (!flaked.has(r.databaseId)) {
            flaked.add(r.databaseId);
            const note = `FLAKE: ${r.workflowName} failed on attempt ${retriedAttempt}, then passed on attempt ${r.attempt} (${r.url})`;
            logLines.push(note);
            opts.onProgress?.(note);
          }
        }
        continue;
      }

      // Failed completed run
      const prevAttempt = retried.get(r.databaseId);
      if (prevAttempt !== undefined && r.attempt <= prevAttempt) {
        pending++;
        continue;
      }

      const failLogRes = await exec(
        ["gh", "run", "view", String(r.databaseId), "--repo", opts.repo, "--log-failed"],
        { cwd: opts.worktree, signal: opts.signal },
      );
      const rawFailLog = stripAnsi(failLogRes.stdout || failLogRes.stderr || "");
      const excerpt = redactSecrets(extractFailureExcerpt(rawFailLog, ""), secretVals);

      if (prevAttempt === undefined && !isDeterministicCiFailure(rawFailLog)) {
        const rerunRes = await exec(
          ["gh", "run", "rerun", String(r.databaseId), "--repo", opts.repo, "--failed"],
          { cwd: opts.worktree, signal: opts.signal },
        );
        if (rerunRes.exitCode === 0) {
          retried.set(r.databaseId, r.attempt);
          const msg = `${r.workflowName} ${r.conclusion} on attempt ${r.attempt}; re-running failed jobs once (${r.url})`;
          logLines.push(msg);
          opts.onProgress?.(msg);
          pending++;
          continue;
        }
      }

      const failHeadline =
        prevAttempt !== undefined
          ? `${r.workflowName} ${r.conclusion} again on re-run (attempt ${r.attempt}): ${r.url}`
          : `${r.workflowName} ${r.conclusion}: ${r.url}`;
      logLines.push(failHeadline, "", rawFailLog);
      writeCiLog(opts.projectSlug, opts.runId, logRel, logLines.join("\n") + "\n", secretVals);

      return persistCiResult(opts.projectSlug, opts.runId, {
        iteration: opts.iteration,
        passed: false,
        mode,
        headSha,
        summary: `${r.workflowName} ${r.conclusion ?? "failed"}`,
        excerpt: `${failHeadline}\n${excerpt}`.trim(),
        logFile: logRel,
        durationMs: Date.now() - started,
        ranAt: new Date().toISOString(),
        runs: runs.map((x) => ({
          name: x.workflowName,
          conclusion: x.conclusion ?? x.status,
          url: x.url,
          attempt: x.attempt,
        })),
      });
    }

    const snapshot = runs
      .map((r) => `${r.databaseId}:${r.status}:${r.conclusion ?? ""}:${r.attempt}`)
      .sort()
      .join("|");

    if (pending === 0 && snapshot === prevSnapshot) {
      if (stableSince === null) stableSince = Date.now();
      if (Date.now() - started >= settleMs && Date.now() - stableSince >= Math.min(settleMs, pollMs)) {
        for (const r of runs) {
          logLines.push(`  ${r.workflowName}: ${r.conclusion ?? r.status}, attempt ${r.attempt} (${r.url})`);
        }
        writeCiLog(opts.projectSlug, opts.runId, logRel, logLines.join("\n") + "\n", secretVals);
        return persistCiResult(opts.projectSlug, opts.runId, {
          iteration: opts.iteration,
          passed: true,
          mode,
          headSha,
          summary: runs.length
            ? `${runs.length} workflow run(s) passed on ${headSha.slice(0, 7)}`
            : `No pull_request workflows triggered for ${headSha.slice(0, 7)}`,
          excerpt: "",
          logFile: logRel,
          durationMs: Date.now() - started,
          ranAt: new Date().toISOString(),
          runs: runs.map((x) => ({
            name: x.workflowName,
            conclusion: x.conclusion ?? x.status,
            url: x.url,
            attempt: x.attempt,
          })),
        });
      }
    } else {
      stableSince = null;
      if (pending > 0) {
        opts.onProgress?.(`Waiting on ${pending} GitHub CI workflow(s) for ${headSha.slice(0, 7)}…`);
      }
    }

    prevSnapshot = snapshot;
    await sleepAbortable(pollMs, opts.signal);
  }

  // Aborted
  return {
    iteration: opts.iteration,
    passed: false,
    mode,
    headSha,
    summary: "CI wait aborted",
    excerpt: "",
    logFile: logRel,
    durationMs: Date.now() - started,
    ranAt: new Date().toISOString(),
  };
}
