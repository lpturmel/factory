import { describe, expect, test } from "bun:test";
import { parseBuildWhatChanged, parseReviewOutput, parseSpecOutput } from "../server/engine/parse.ts";
import { extractTaskProposals } from "../server/projects/chat.ts";

describe("spec output parsing", () => {
  test("parses READY + auto-merge + scope reason", () => {
    const raw = [
      "Verdict: READY",
      "Merge: auto-merge",
      "Scope-Reason: Isolated typo fix in README.",
      "",
      "## Plan",
      "- Fix spelling in README.md",
    ].join("\n");
    const parsed = parseSpecOutput(raw);
    expect(parsed.verdict).toBe("READY");
    expect(parsed.mergePolicy).toBe("auto-merge");
    expect(parsed.scopeReason).toBe("Isolated typo fix in README.");
    expect(parsed.questions).toEqual([]);
  });

  test("parses NEEDS-INFO with structured clickable questions", () => {
    const raw = [
      "Verdict: NEEDS-INFO",
      "Merge: human-review",
      "Scope-Reason: Changes pricing model.",
      "",
      "## Questions",
      "1. Which billing interval should be default?",
      "- Monthly",
      "- Annual (Recommended)",
      "2. Should existing users be grandfathered?",
      "- Yes",
      "- No",
    ].join("\n");
    const parsed = parseSpecOutput(raw);
    expect(parsed.verdict).toBe("NEEDS-INFO");
    expect(parsed.questions.length).toBe(2);
    expect(parsed.questions[0].options).toEqual(["Monthly", "Annual (Recommended)"]);
  });
});

describe("review & build parsing", () => {
  test("enforces all required Goal Loop items passed", () => {
    const raw = [
      "Verdict: PASS",
      "Summary: Looks mostly good.",
      "Scope-Downgrade: none",
      "",
      "## Findings",
      "- [x] All checks pass — typecheck and tests green",
      "- [ ] Visual check verified — mobile header overflows at 390px",
    ].join("\n");
    const parsed = parseReviewOutput(raw, ["All checks pass", "Visual check verified"]);
    expect(parsed.verdict).toBe("FAIL");
    expect(parsed.findings).toHaveLength(2);
    expect(parsed.findings[1].passed).toBe(false);
    expect(parsed.findings[1].finding).toContain("390px");
  });

  test("parses one-way scope downgrade from reviewer", () => {
    const raw = [
      "Verdict: PASS",
      "Summary: All tests and review checks pass.",
      "Scope-Downgrade: Actual diff refactored session auth middleware across 5 files.",
      "",
      "## Findings",
      "- [x] Spec adherence — matches spec cleanly",
    ].join("\n");
    const parsed = parseReviewOutput(raw);
    expect(parsed.verdict).toBe("PASS");
    expect(parsed.downgradedToHumanReview).toBe(true);
    expect(parsed.downgradeReason).toContain("session auth middleware");
  });

  test("parses build What changed bullets", () => {
    const bullets = parseBuildWhatChanged("## What changed\n- Added dark mode toggle\n- Added unit tests\n");
    expect(bullets).toEqual(["Added dark mode toggle", "Added unit tests"]);
  });

  test("does not report '0 issue(s) found' on unparseable or incomplete review output", () => {
    const unparseable = parseReviewOutput("Some unexpected non-review output", ["Check A", "Check B"]);
    expect(unparseable.verdict).toBe("FAIL");
    expect(unparseable.summary).not.toContain("0 issue(s)");
    expect(unparseable.summary).toContain("could not be parsed");

    const incomplete = parseReviewOutput("Verdict: PASS\n- [x] Check A — ok", ["Check A", "Check B"]);
    expect(incomplete.verdict).toBe("FAIL");
    expect(incomplete.summary).toContain("1/2 required Definition of Done");
  });
});

describe("Ask Agent proposal extraction", () => {
  test("extracts factory-task JSON blocks cleanly", () => {
    const reply = [
      "I inspected the repo and broke this into two tasks:",
      "```factory-task",
      JSON.stringify({
        title: "Add keyboard shortcuts to lightbox",
        body: "Handle Escape and Arrow keys in VisualGallery.tsx",
        mode: "normal",
        doneWhen: [],
      }),
      "```",
      "Let me know if you want to adjust either one.",
    ].join("\n");
    const { cleanText, proposals } = extractTaskProposals(reply);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].title).toBe("Add keyboard shortcuts to lightbox");
    expect(proposals[0].mode).toBe("normal");
    expect(cleanText).not.toContain("factory-task");
  });
});
