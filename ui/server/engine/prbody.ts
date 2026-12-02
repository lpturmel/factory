// The PR description: a short brief for the human reviewer. What needs their attention comes first
// (blockers, then important notes), then what changed, then each step's summary, then the run facts.
// Pure: the engine gathers the inputs (outputs, checklist, git diff stat and log) and redacts the result.
import type { CheckItem } from "../../src/shared/model.ts";
import { sectionBody } from "./lanes.ts";
import { summaryBullets } from "./parse.ts";

export const PR_BODY_MAX = 60_000;
const LIST_CAP = 50;

export type PrStatus =
  | { phase: "ready" }
  | { phase: "updating"; step: string | null; iteration: number }
  /** The draft PR the engine opens while the run still builds, before it ever reached merge. */
  | { phase: "building"; step: string | null; iteration: number };

export interface PrBodyInput {
  id: string;
  task: string;
  kind: string;
  iteration: number;
  checks: { passed: number; total: number } | null;
  status: PrStatus;
  /** Latest non-invalid output of each step, in run order. */
  outputs: { step: string; text: string }[];
  checklist: CheckItem[];
  /** `git diff --stat base...HEAD` output, or null when git failed. */
  diffStat: string | null;
  /** `git log --oneline base..HEAD` output, or null when git failed. */
  commits: string | null;
  /** The repo's issue the task came from (`source: gh#N`): the PR closes it on merge. */
  issue?: number | null;
}

/** A section's body from the latest output that has it; "" when absent, empty or just "None". */
function latestSection(outputs: PrBodyInput["outputs"], heading: string): string {
  for (let i = outputs.length - 1; i >= 0; i--) {
    const b = sectionBody(outputs[i].text, heading);
    if (b) return /^(none|n\/a|-)\.?$/i.test(b.trim()) ? "" : b;
  }
  return "";
}

/** The first `Risk:` line's value from the latest output that has one. */
function latestRisk(outputs: PrBodyInput["outputs"]): string {
  for (let i = outputs.length - 1; i >= 0; i--) {
    const m = /^\s*[-*]?\s*\**\s*Risk\s*\**\s*:\s*\**\s*(\S[^\n]*?)\**\s*$/im.exec(outputs[i].text);
    if (m) return m[1].trim();
  }
  return "";
}

/** Caps a list of lines, adding "and N more" when it is cut. */
function capLines(lines: string[], noun: string): string[] {
  if (lines.length <= LIST_CAP) return lines;
  return [...lines.slice(0, LIST_CAP), `… and ${lines.length - LIST_CAP} more ${noun}`];
}

export function buildPrBody(i: PrBodyInput): string {
  const out: string[] = [];
  const where = (st: { step: string | null; iteration: number }) => `${st.step ? `step \`${st.step}\`` : "all steps done, about to merge"}, iteration ${st.iteration}`;
  out.push(i.status.phase === "ready"
    ? "**Status: ready for your review.** Every step passed; this is what the run did."
    : i.status.phase === "building"
      ? `**Status: draft, still building.** The run is at work (${where(i.status)}); its commits are pushed after each step and this description is refreshed as it goes. The PR is marked ready when every step has passed.`
      : `**Status: updating.** The run is working again (${where(i.status)}); this description is refreshed as it goes, and the diff updates at the next merge.`);
  out.push("");
  if (i.issue) out.push(`Closes #${i.issue}`, "");

  // ---- Needs your attention: blockers first, then important things.
  out.push("## Needs your attention", "");
  const attention: string[] = [];
  const blockers: string[] = [];
  for (const c of i.checklist) if (c.state !== "pass") blockers.push(`- [ ] ${c.text}${c.note ? ` — ${c.note}` : ""}`);
  if (i.checks && i.checks.passed < i.checks.total) blockers.unshift(`- Checks failing: ${i.checks.passed}/${i.checks.total} passed`);
  if (blockers.length) attention.push("**Blockers**", "", ...blockers, "");
  const add = (title: string, body: string) => { if (body) attention.push(`**${title}**`, "", body, ""); };
  add("Review notes for the builder", latestSection(i.outputs, "Notes for the builder"));
  add("Builder's notes for the review", latestSection(i.outputs, "Notes for the review"));
  const risk = latestRisk(i.outputs);
  if (risk) attention.push(`**Risk:** ${risk}`, "");
  add("Decisions made for you (spec assumptions)", latestSection(i.outputs, "Assumptions"));
  add("Follow-ups (out of scope)", latestSection(i.outputs, "Out of scope"));
  if (attention.length) out.push(...attention);
  else out.push("Nothing flagged.", "");

  // ---- What changed.
  out.push("## What changed", "");
  const goal = latestSection(i.outputs, "Goal");
  if (goal) out.push("**Goal**", "", goal, "");
  const changes = latestSection(i.outputs, "Changes");
  if (changes) out.push("**Changes**", "", changes, "");
  if (i.diffStat != null) {
    const lines = i.diffStat.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
    // The last line of --stat is the "N files changed" total; keep it after the capped file list.
    const total = lines.length && /files? changed/.test(lines.at(-1)!) ? lines.pop()! : null;
    const files = capLines(lines.map((l) => l.trim()), "files");
    if (files.length || total) out.push("**Files**", "", "```", ...files, ...(total ? [total.trim()] : []), "```", "");
  }
  if (i.commits != null) {
    const lines = capLines(i.commits.split("\n").map((l) => l.trim()).filter(Boolean), "commits");
    if (lines.length) out.push("**Commits**", "", ...lines.map((l) => (l.startsWith("…") ? l : `- ${l}`)), "");
  }

  // ---- Steps: each step's latest summary, in run order.
  const steps: string[] = [];
  for (const o of i.outputs) {
    const b = summaryBullets(o.text);
    if (b.length) steps.push(`### ${o.step}`, ...b.map((x) => `- ${x}`), "");
  }
  if (steps.length) out.push("## Steps", "", ...steps);

  // ---- Footer: the run facts.
  const facts = [`Factory run \`${i.id}\``];
  if (i.task) facts.push(`task \`${i.task}\``);
  if (i.kind) facts.push(i.kind);
  facts.push(`${i.iteration} iteration(s)`);
  if (i.checks) facts.push(`checks ${i.checks.passed}/${i.checks.total}`);
  out.push("---", "", facts.join(" · "));

  return cap(out.join("\n"), i.id);
}

/** Cuts at a line boundary under PR_BODY_MAX, with a final line saying so. */
function cap(body: string, id: string): string {
  if (body.length <= PR_BODY_MAX) return body;
  const note = `\n\n_(Truncated: the full outputs are in factory run \`${id}\`.)_`;
  const cut = body.slice(0, PR_BODY_MAX - note.length);
  const nl = cut.lastIndexOf("\n");
  return (nl > 0 ? cut.slice(0, nl) : cut) + note;
}
