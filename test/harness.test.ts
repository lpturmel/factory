import { describe, expect, test } from "bun:test";
import { antigravityAdapter } from "../server/harness/antigravity.ts";
import { claudeAdapter } from "../server/harness/claude.ts";
import { codexAdapter } from "../server/harness/codex.ts";

describe("harness stream-json error parsing", () => {
  test("claudeAdapter marks is_error result as error and withholds done text", () => {
    const parse = claudeAdapter.createParser();
    const events = parse(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "You've hit your 5-hour limit · resets 2am (America/Toronto)",
        session_id: "sess-123",
      }),
    );

    expect(events).toEqual([
      { kind: "error", text: "You've hit your 5-hour limit · resets 2am (America/Toronto)" },
      { kind: "done", text: undefined, sessionId: "sess-123", isError: true },
    ]);
  });

  test("claudeAdapter emits done text on successful result", () => {
    const parse = claudeAdapter.createParser();
    const events = parse(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Verdict: PASS",
        session_id: "sess-123",
      }),
    );

    expect(events).toEqual([
      { kind: "done", text: "Verdict: PASS", sessionId: "sess-123", isError: false },
    ]);
  });

  test("antigravityAdapter marks non-SUCCESS result as error and withholds done text", () => {
    const parse = antigravityAdapter.createParser();
    const events = parse(
      JSON.stringify({
        event: "result",
        result: {
          status: "ERROR",
          conversation_id: "conv-1",
          error: { message: "Quota exceeded" },
          response: "Quota exceeded",
        },
      }),
    );

    expect(events).toEqual([
      { kind: "error", text: "Quota exceeded" },
      { kind: "done", text: undefined, sessionId: "conv-1", isError: true },
    ]);
  });

  test("codexAdapter distinguishes turn.failed from turn.completed", () => {
    const parse = codexAdapter.createParser();
    expect(parse(JSON.stringify({ type: "turn.failed", error: { message: "Rate limit reached" } }))).toEqual([
      { kind: "error", text: "Rate limit reached" },
      { kind: "done", isError: true },
    ]);

    parse(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done." } }));
    expect(parse(JSON.stringify({ type: "turn.completed" }))).toEqual([
      { kind: "done", text: "Done.", isError: false },
    ]);
  });
});
