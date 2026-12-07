import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ReviewResult } from "../../shared/types.ts";
import type { RunChecksOptions } from "../checks/runner.ts";
import { localHost } from "../core/host.ts";
import { isWorktreeClean } from "../git/worktree.ts";
import { parseBuildWhatChanged, parseReviewOutput, parseSpecOutput } from "./parse.ts";

export class StageBlock extends Error {
  constructor(message: string, readonly retryAt?: number) { super(message); }
}

export function formatProblem(stage: "spec" | "build" | "review", text: string, goal: boolean, items: string[]) {
  if (stage === "spec") {
    const spec = parseSpecOutput(text);
    if (spec.verdict === "INVALID") return "Return one Verdict: READY or Verdict: NEEDS-INFO with numbered ## Questions for blockers.";
    if (goal && spec.verdict === "READY" && !spec.definitionOfDone.length)
      return "Provide a nonempty ## Definition of Done checklist for this goal.";
  } else if (stage === "build") {
    if ((text.match(/^Verdict:/gim) ?? []).length !== 1 || !/^Verdict:[ \t]*COMPLETE[ \t]*$/im.test(text) ||
        !/^## What changed\s*$/im.test(text) || !parseBuildWhatChanged(text).length)
      return "Finish outstanding work before returning Verdict: COMPLETE and ## What changed with bullets, or return Blocked: <reason>.";
  } else if (!parseReviewOutput(text, items).valid) {
    return "Return one PASS or FAIL verdict and findings with evidence. Cover each required ID exactly once. FAIL needs an unchecked actionable finding.";
  }
}

export function lastReview(dir: string, iteration: number): ReviewResult | undefined {
  for (let i = iteration - 1; i > 0; --i) {
    const path = join(dir, "review-" + i + ".json");
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  }
}

export function reviewContext(previous?: ReviewResult) {
  if (!previous?.head || !/^[a-f0-9]{40,64}$/.test(previous.head)) return "";
  return [
    "\n## Previous independent review",
    "Start with git diff " + previous.head + "..HEAD and resolve every open finding. Check interactions against the full diff. Reuse unchanged evidence only if still applicable. Reassess every criterion. If the baseline is unavailable, review the full diff.",
    ...previous.findings.map(f => (f.passed ? "Verified " : "Open ") + f.item + " — " + f.finding),
  ].join("\n");
}

// A pass lives only in the engine for this run. Never accept an agent's claim as a cache entry.
export async function checkKey(opts: RunChecksOptions) {
  if (!await isWorktreeClean(opts.worktree)) return;
  const refs = await localHost.exec(["git", "rev-parse", "HEAD^{tree}", opts.baseRef], { cwd: opts.worktree });
  if (refs.exitCode) return;
  const hash = createHash("sha256").update(JSON.stringify([refs.stdout, opts.baseRef, opts.checks, opts.env]));
  const scripts = join(opts.projectRoot, ".factory", "scripts");
  if (existsSync(scripts)) {
    for (const file of readdirSync(scripts, { recursive: true, withFileTypes: true })) {
      if (file.isSymbolicLink()) return;
      if (file.isFile()) {
        const path = join(file.parentPath, file.name);
        hash.update(path).update(readFileSync(path));
      }
    }
  }
  return hash.digest("hex");
}

// Claude can return only a local reset clock. Do not guess a timezone or a weekly reset.
export function quotaReset(message: string, now = Date.now()) {
  const match = /5-hour limit.*resets (\d{1,2})(?::(\d{2}))?\s*(am|pm) \(([^)]+)\)/i.exec(message);
  if (!match || +match[1] < 1 || +match[1] > 12 || +(match[2] ?? 0) >= 60) return;
  const hour = +match[1] % 12 + (match[3].toLowerCase() === "pm" ? 12 : 0);
  try {
    const clock = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: match[4],
    });
    const target = String(hour).padStart(2, "0") + ":" + (match[2] ?? "00");
    for (let t = now - now % 60000 + 60000; t <= now + 6 * 3600000; t += 60000) {
      if (clock.format(t) === target) return t;
    }
  } catch { /* Unrecognized provider timezone: leave the run resumable. */ }
}
