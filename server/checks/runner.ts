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
  const timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000;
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
    const res = await localHost.exec(["bash", "-e", "-o", "pipefail", "-c", check.command], {
      cwd: opts.worktree,
      env,
      timeoutMs,
    });
    const passed = res.exitCode === 0;
    const logRel = `logs/iter-${opts.iteration}-${slugify(check.name)}.log`;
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
