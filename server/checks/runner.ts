import { join } from "node:path";
import type { CheckItemResult, CheckRunResult, NamedCheck } from "../../shared/types.ts";
import { localHost } from "../core/host.ts";
import { writeFileAtomic } from "../core/md.ts";
import { runDir, slugify } from "../core/paths.ts";
import { redactSecrets } from "../secrets/store.ts";
import { extractFailureExcerpt, stripAnsi } from "./excerpt.ts";

export interface RunChecksOptions {
  projectSlug: string;
  runId: string;
  iteration: number;
  projectRoot: string;
  worktree: string;
  baseRef: string;
  baseBranch: string;
  checks: NamedCheck[];
  env?: Record<string, string>;
  secretValues?: string[];
  timeoutMs?: number;
  idleMs?: number;
  signal?: AbortSignal;
  retry?: boolean;
  onCheckDone?: (item: CheckItemResult) => void;
}

/**
 * Runs every named check deterministically in the worktree, saves each check's raw log under
 * `~/.factory/runs/<project>/<run-id>/logs/`, persists `checks-<iter>.json`, and returns
 * structured pass/fail + concise failure excerpts for the UI and Builder retry loop.
 */
export async function runNamedChecks(opts: RunChecksOptions): Promise<CheckRunResult> {
  const dir = runDir(opts.projectSlug, opts.runId);
  const results: CheckItemResult[] = [];
  const timeoutMs = opts.timeoutMs ?? 60 * 60 * 1000;
  const env = {
    ...opts.env,
    FACTORY_PROJECT_ROOT: opts.projectRoot,
    FACTORY_WORKTREE: opts.worktree,
    FACTORY_OUT_DIR: dir,
    FACTORY_RUN_ID: opts.runId,
    FACTORY_BASE_REF: opts.baseRef,
    FACTORY_BASE_BRANCH: opts.baseBranch,
    FACTORY_STEP: "03-checks.md",
  };

  for (const check of opts.checks) {
    opts.signal?.throwIfAborted();
    const res = await localHost.exec(["bash", "-e", "-o", "pipefail", "-c", check.command], {
      cwd: opts.worktree,
      env,
      timeoutMs,
      idleMs: opts.idleMs,
      processGroup: true,
      signal: opts.signal,
    });
    const passed = res.exitCode === 0;
    const logRel = `logs/iter-${opts.iteration}-${slugify(check.name)}${opts.retry ? "-retry" : ""}.log`;
    const secretVals = opts.secretValues ?? [];
    const fullLog = redactSecrets(
      [
        `$ ${check.command}`,
        `# exit=${res.exitCode} duration=${res.durationMs}ms`,
        "",
        stripAnsi(res.stdout),
        res.stderr.trim() ? `\n--- stderr ---\n${stripAnsi(res.stderr)}` : "",
      ]
        .join("\n")
        .trimEnd() + "\n",
      secretVals,
    );

    writeFileAtomic(join(dir, logRel), fullLog);

    const item: CheckItemResult = {
      failure: passed ? undefined : classifyFailure(res.exitCode, res.stdout + "\n" + res.stderr),
      name: check.name,
      command: check.command,
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      excerpt: passed ? "" : redactSecrets(extractFailureExcerpt(res.stdout, res.stderr), secretVals),
      logFile: logRel,
    };
    results.push(item);
    opts.onCheckDone?.(item);
  }

  const checkRun: CheckRunResult = {
    iteration: opts.iteration,
    passed: results.every((r) => r.passed),
    ranAt: new Date().toISOString(),
    checks: results,
  };

  writeFileAtomic(join(dir, `checks-${opts.iteration}.json`), JSON.stringify(checkRun, null, 2));
  return checkRun;
}

export function classifyFailure(exit: number, output: string): CheckItemResult["failure"] {
  // A worker RPC timeout invalidates the suite even if Vitest also reports a slow test.
  // A test's own timeout without a worker failure remains a code failure.
  if (exit === 124 || /\[timed out after \d+ms\]|\[vitest-worker\]: Timeout calling "onTaskUpdate"/i.test(output)) return "timeout";
  if (exit === 126 || exit === 127 ||
      /FAILED: ensure_database_url|cannot connect to the docker daemon|docker: error response from daemon|could not create shared memory segment|no space left on device|command not found|\.factory\/scripts\/.*: No such file or directory|could not resolve host|authentication failed|bad credentials/i.test(output)) {
    return "infrastructure";
  }
  return "code";
}
