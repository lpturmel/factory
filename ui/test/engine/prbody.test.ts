import { describe, expect, it } from "bun:test";
import { buildPrBody, PR_BODY_MAX, type PrBodyInput } from "../../server/engine/prbody.ts";

const base = (o: Partial<PrBodyInput> = {}): PrBodyInput => ({
  id: "run-1", task: "t", kind: "task", iteration: 2, checks: { passed: 3, total: 3 },
  status: { phase: "ready" }, outputs: [], checklist: [], diffStat: null, commits: null, ...o,
});

const SPEC = `## Summary\n\n- spec bullet\n\n## Verdict\n\nDecision: READY\nRisk: medium\n\n## Goal\n\nMake PRs useful.\n\n## Assumptions\n\n- assumed X\n\n## Out of scope\n\n- later Y\n`;
const BUILD = `## Summary\n\n- build bullet\n\n## Changes\n\n- a.ts → did A\n\n## Notes for the review\n\nLook at B.\n`;
const REVIEW = `## Summary\n\n- review bullet\n\n## Verdict\n\nVerdict: CHANGES\n\n## Notes for the builder\n\nFix C.\n`;

const idx = (s: string, x: string) => { const i = s.indexOf(x); expect(i).toBeGreaterThanOrEqual(0); return i; };

describe("buildPrBody", () => {
  it("orders status, attention, what changed, steps, footer", () => {
    const b = buildPrBody(base({
      outputs: [{ step: "01-spec.md", text: SPEC }, { step: "02-build.md", text: BUILD }],
      diffStat: " a.ts | 3 ++-\n 1 file changed, 2 insertions(+), 1 deletion(-)\n",
      commits: "abc123 Add A\n",
    }));
    expect(b.split("\n")[0]).toContain("ready for your review");
    const order = ["Status", "## Needs your attention", "## What changed", "## Steps", "Factory run `run-1`"].map((x) => idx(b, x));
    expect([...order].sort((a, c) => a - c)).toEqual(order);
    expect(b).toContain("Make PRs useful.");
    expect(b).toContain("a.ts → did A");
    expect(b).toContain("a.ts | 3 ++-");
    expect(b).toContain("1 file changed");
    expect(b).toContain("- abc123 Add A");
    expect(b).toContain("### 01-spec.md\n- spec bullet");
    expect(b).toContain("### 02-build.md\n- build bullet");
    expect(b).toContain("task `t` · task · 2 iteration(s) · checks 3/3");
  });

  it("closes the task's issue, right under the status line", () => {
    const b = buildPrBody(base({ issue: 12 }));
    expect(b.split("\n").slice(0, 3)).toEqual([expect.stringContaining("ready for your review"), "", "Closes #12"]);
    expect(buildPrBody(base())).not.toContain("Closes #");
  });

  it("an updating status names the step and iteration", () => {
    const b = buildPrBody(base({ status: { phase: "updating", step: "02-build.md", iteration: 3 } }));
    expect(b.split("\n")[0]).toContain("updating");
    expect(b.split("\n")[0]).toContain("02-build.md");
    expect(b.split("\n")[0]).toContain("iteration 3");
  });

  it("a building status says the draft is still in progress and names the step", () => {
    const b = buildPrBody(base({ status: { phase: "building", step: "03-review.md", iteration: 1 } }));
    const first = b.split("\n")[0];
    expect(first).toContain("draft, still building");
    expect(first).toContain("03-review.md");
    expect(first).toContain("iteration 1");
    expect(first).not.toContain("ready for your review");
  });

  it("blockers come before review notes, build notes, risk, assumptions and out of scope", () => {
    const b = buildPrBody(base({
      checks: { passed: 1, total: 3 },
      checklist: [{ text: "item ok", state: "pass", note: null }, { text: "item open", state: "fail", note: "missing" }],
      outputs: [{ step: "01-spec.md", text: SPEC }, { step: "02-build.md", text: BUILD }, { step: "03-review.md", text: REVIEW }],
    }));
    const att = b.slice(idx(b, "## Needs your attention"), idx(b, "## What changed"));
    const order = ["Checks failing: 1/3", "- [ ] item open — missing", "Fix C.", "Look at B.", "**Risk:** medium", "assumed X", "later Y"].map((x) => idx(att, x));
    expect([...order].sort((a, c) => a - c)).toEqual(order);
    expect(att).not.toContain("item ok");
    expect(att).toContain("Decisions made for you");
    expect(att).toContain("Follow-ups");
    expect(att).not.toContain("Nothing flagged.");
  });

  it("says Nothing flagged when nothing is, and skips a None section", () => {
    const b = buildPrBody(base({ outputs: [{ step: "02-build.md", text: "## Summary\n\n- x\n\n## Notes for the review\n\nNone.\n" }] }));
    expect(b).toContain("## Needs your attention\n\nNothing flagged.");
    expect(b).not.toContain("Builder's notes");
  });

  it("reads each section from the latest output that has it", () => {
    const old = "## Notes for the review\n\nold note\n";
    const neu = "## Notes for the review\n\nnew note\n";
    const b = buildPrBody(base({ outputs: [{ step: "a", text: old }, { step: "b", text: neu }, { step: "c", text: "## Summary\n\n- c\n" }] }));
    expect(b).toContain("new note");
    expect(b).not.toContain("old note");
  });

  it("caps files and commits with an 'and N more' line; null git output is left out", () => {
    const files = Array.from({ length: 60 }, (_, k) => ` f${k}.ts | 1 +`).join("\n") + "\n 60 files changed, 60 insertions(+)\n";
    const commits = Array.from({ length: 55 }, (_, k) => `c${k} commit ${k}`).join("\n");
    const b = buildPrBody(base({ diffStat: files, commits }));
    expect(b).toContain("f49.ts");
    expect(b).not.toContain("f50.ts");
    expect(b).toContain("and 10 more files");
    expect(b).toContain("60 files changed");
    expect(b).toContain("c49 commit 49");
    expect(b).not.toContain("c50 commit 50");
    expect(b).toContain("and 5 more commits");
    const none = buildPrBody(base());
    expect(none).not.toContain("**Files**");
    expect(none).not.toContain("**Commits**");
    expect(none).toContain("## What changed");
  });

  it("truncates at the cap on a line boundary with a final note", () => {
    const huge = "## Changes\n\n" + Array.from({ length: 5000 }, (_, k) => `- line ${k} ${"x".repeat(20)}`).join("\n");
    const b = buildPrBody(base({ outputs: [{ step: "build", text: huge }] }));
    expect(b.length).toBeLessThanOrEqual(PR_BODY_MAX);
    expect(b.trimEnd().split("\n").at(-1)).toContain("Truncated");
    expect(b).toContain("run-1");
    const before = b.split("\n\n_(Truncated")[0].split("\n").at(-1)!;
    expect(before).toMatch(/^- line \d+ x{20}$/);
  });
});
