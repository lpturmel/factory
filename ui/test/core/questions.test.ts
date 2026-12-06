import { describe, expect, test } from "bun:test";
import {
  answeredCount, emptyAnswers, formatQuestionAnswers, parseOption, parseQuestions, resolvedAnswer,
} from "../../src/shared/questions.ts";

describe("parseOption", () => {
  test("splits bold-colon-inside, bold-dash, plain em-dash, hyphen and plain labels", () => {
    expect(parseOption("**Option A (Recommended):** Local files — zero deps")).toEqual({
      label: "Option A (Recommended)",
      description: "Local files — zero deps",
    });
    expect(parseOption("**Redis token bucket** — exact global counts")).toEqual({
      label: "Redis token bucket",
      description: "exact global counts",
    });
    expect(parseOption("**Soft limit**: log only without blocking")).toEqual({
      label: "Soft limit",
      description: "log only without blocking",
    });
    expect(parseOption("Return 429 — standard HTTP throttling")).toEqual({
      label: "Return 429",
      description: "standard HTTP throttling",
    });
    expect(parseOption("Keep existing behavior - safest default")).toEqual({
      label: "Keep existing behavior",
      description: "safest default",
    });
    expect(parseOption("Yes, hide the badge")).toEqual({
      label: "Yes, hide the badge",
      description: null,
    });
  });
});

describe("parseQuestions", () => {
  test("parses numbered questions with indented option bullets and context", () => {
    const md = [
      "## Summary",
      "",
      "- Needs two decisions",
      "",
      "## Verdict",
      "",
      "Decision: NEEDS-INFO",
      "",
      "## Questions",
      "",
      "1. **Where should notifications be stored?**",
      "   Existing settings live as markdown files.",
      "   - **Local markdown files (Recommended)** — matches the rest of the app",
      "   - **SQLite** — faster queries, adds a dependency",
      "",
      "2. **Should muted projects show a badge?**",
      "   - Yes, show a muted count",
      "   - No, hide it completely",
      "",
      "## Out of scope",
      "",
      "- Push notifications",
    ].join("\n");

    expect(parseQuestions(md)).toEqual([
      {
        question: "Where should notifications be stored?",
        context: "Existing settings live as markdown files.",
        options: [
          { label: "Local markdown files (Recommended)", description: "matches the rest of the app" },
          { label: "SQLite", description: "faster queries, adds a dependency" },
        ],
      },
      {
        question: "Should muted projects show a badge?",
        options: [
          { label: "Yes, show a muted count", description: null },
          { label: "No, hide it completely", description: null },
        ],
      },
    ]);
  });

  test("keeps ### subheadings inside ## Questions", () => {
    const md = [
      "## Questions",
      "",
      "### 1. Which auth mode?",
      "Routes currently accept run tokens.",
      "- **HMAC only** — standard GitHub webhooks",
      "- **HMAC or run token** — easier local testing",
      "",
      "### 2. Retention window?",
      "1. 7 days",
      "2. 30 days",
      "",
      "## Assumptions",
      "- none",
    ].join("\n");

    expect(parseQuestions(md)).toEqual([
      {
        question: "Which auth mode?",
        context: "Routes currently accept run tokens.",
        options: [
          { label: "HMAC only", description: "standard GitHub webhooks" },
          { label: "HMAC or run token", description: "easier local testing" },
        ],
      },
      {
        question: "Retention window?",
        options: [
          { label: "7 days", description: null },
          { label: "30 days", description: null },
        ],
      },
    ]);
  });

  test("handles **Question 1:**, Q1:, unindented bullets, and inline options", () => {
    const md = [
      "## Open questions",
      "",
      "**Question 1:** Default theme for new installs? (Options: Dark, Light, System)",
      "",
      "**Q2**: Retry timeout?",
      "Options: 30s / 60s / 5m",
      "",
      "**3.** Custom webhook URL to target?",
    ].join("\n");

    expect(parseQuestions(md)).toEqual([
      {
        question: "Default theme for new installs?",
        options: [
          { label: "Dark", description: null },
          { label: "Light", description: null },
          { label: "System", description: null },
        ],
      },
      {
        question: "Retry timeout?",
        options: [
          { label: "30s", description: null },
          { label: "60s", description: null },
          { label: "5m", description: null },
        ],
      },
      {
        question: "Custom webhook URL to target?",
        options: [],
      },
    ]);
  });

  test("handles top-level bullet questions with indented option sub-bullets", () => {
    const md = [
      "## Questions",
      "",
      "- Should drafts auto-expire?",
      "  - Yes, after 30 days",
      "  - No, keep forever",
      "- Which port should the preview server bind?",
    ].join("\n");

    expect(parseQuestions(md)).toEqual([
      {
        question: "Should drafts auto-expire?",
        options: [
          { label: "Yes, after 30 days", description: null },
          { label: "No, keep forever", description: null },
        ],
      },
      {
        question: "Which port should the preview server bind?",
        options: [],
      },
    ]);
  });

  test("handles single prose question followed by options", () => {
    const md = [
      "## Questions",
      "",
      "Which storage backend should this use?",
      "",
      "- Local files — zero deps",
      "- SQLite — indexed lookups",
    ].join("\n");

    expect(parseQuestions(md)).toEqual([
      {
        question: "Which storage backend should this use?",
        options: [
          { label: "Local files", description: "zero deps" },
          { label: "SQLite", description: "indexed lookups" },
        ],
      },
    ]);
  });

  test("returns empty for absent or placeholder sections", () => {
    expect(parseQuestions("## Summary\n\n- Ready\n")).toEqual([]);
    expect(parseQuestions("## Questions\n\nNone.\n")).toEqual([]);
    expect(parseQuestions("## Questions\n\n- N/A\n")).toEqual([]);
    expect(parseQuestions("## Questions\n\n<NEEDS-INFO only: up to three specific questions>\n")).toEqual([]);
  });

  test("preserves leading numbers that are part of the question text", () => {
    const md = "## Questions\n\n### 30 days or 90 days for log retention?\n- 30 days\n- 90 days\n";
    expect(parseQuestions(md)[0]?.question).toBe("30 days or 90 days for log retention?");
  });
});

describe("formatQuestionAnswers", () => {
  const qs = [
    {
      question: "Storage backend?",
      options: [
        { label: "Markdown", description: "matches the rest of the app" },
        { label: "SQLite", description: "faster queries" },
      ],
    },
    {
      question: "Custom header name?",
      options: [],
    },
  ];

  test("formats picked option and custom answer", () => {
    const ans = emptyAnswers(qs);
    expect(answeredCount(qs, ans)).toBe(0);
    expect(formatQuestionAnswers(qs, ans)).toBe("");

    ans[0] = { choice: 0, custom: "" };
    ans[1] = { choice: "other", custom: "X-Factory-Key" };
    expect(answeredCount(qs, ans)).toBe(2);
    expect(resolvedAnswer(qs[0], ans[0])).toBe("Markdown — matches the rest of the app");
    expect(resolvedAnswer(qs[1], ans[1])).toBe("X-Factory-Key");

    const text = formatQuestionAnswers(qs, ans);
    expect(text).toContain("1. **Storage backend?**");
    expect(text).toContain("Markdown — matches the rest of the app");
    expect(text).toContain("2. **Custom header name?**");
    expect(text).toContain("X-Factory-Key");
    expect(text).not.toContain("unanswered");
  });

  test("supports choosing Other on an optioned question and notes partial answers", () => {
    const ans = emptyAnswers(qs);
    ans[0] = { choice: "other", custom: "Use Redis instead" };
    expect(answeredCount(qs, ans)).toBe(1);
    const text = formatQuestionAnswers(qs, ans);
    expect(text).toContain("Use Redis instead");
    expect(text).toContain("For any unanswered question above, pick the safest conservative default");
  });

  test("formats a single question compactly", () => {
    const one = [qs[0]];
    const text = formatQuestionAnswers(one, [{ choice: 1, custom: "" }]);
    expect(text).toBe("**Question:** Storage backend?\n**Answer:** SQLite — faster queries");
  });
});
