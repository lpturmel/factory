import { join } from "node:path";
import type { CheckItemResult, CheckRunResult, NamedCheck } from "../../shared/types.ts";
import { localHost } from "../core/host.ts";
import { writeFileAtomic } from "../core/md.ts";
import { runDir, slugify } from "../core/paths.ts";
import { extractFailureExcerpt, stripAnsi } from "./excerpt.ts";

export interface RunChecksOptions {
  projectSlug: string;
  runId: string;
  iteration: number;
  worktree: string;
  checks: NamedCheck[];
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

  for (const check of opts.checks) {
    const res = await localHost.exec(["bash", "-e", "-o", "pipefail", "-c", check.command], {
      cwd: opts.worktree,
      timeoutMs,
    });
    const passed = res.exitCode === 0;
    const logRel = `logs/iter-${opts.iteration}-${slugify(check.name)}.log`;
    const fullLog = [
      `$ ${check.command}`,
      `# exit=${res.exitCode} duration=${res.durationMs}ms`,
      "",
      stripAnsi(res.stdout),
      res.stderr.trim() ? `\n--- stderr ---\n${stripAnsi(res.stderr)}` : "",
    ]
      .join("\n")
      .trimEnd() + "\n";

    writeFileAtomic(join(dir, logRel), fullLog);

    const item: CheckItemResult = {
      name: check.name,
      command: check.command,
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      excerpt: passed ? "" : extractFailureExcerpt(res.stdout, res.stderr),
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
