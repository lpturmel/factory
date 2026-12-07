import { expect, test } from "bun:test";
import { localHost } from "../server/core/host.ts";
import { quotaReset } from "../server/engine/recovery.ts";
import { parseReviewOutput, parseSpecOutput } from "../server/engine/parse.ts";

test("billing: convert the actual quota message using the provider timezone", () => {
  const now = Date.parse("2026-12-06T06:30:49Z");
  expect(quotaReset("You've hit your 5-hour limit · resets 2am (America/Toronto)", now))
    .toBe(Date.parse("2026-12-06T07:00:00Z"));
  expect(quotaReset("You've hit your 5-hour limit", now)).toBeUndefined();
});

test("ambiguous or unanswerable specs cannot silently become READY", () => {
  for (const text of ["Verdict: NEEDS-INFO", "Verdict: READY\nVerdict: NEEDS-INFO", "Verdict: READY\n## Questions\n1. Blocker?"]) {
    expect(parseSpecOutput(text).verdict).toBe("INVALID");
  }
});

test("duplicate evidence, empty findings and invalid verdicts cannot approve a goal", () => {
  for (const reply of [
    "Verdict: PASS\n- [x] A — yes\n- [x] A — yes",
    "Verdict: PASS\n- [x] G1 — yes\n- [x] G1 — yes",
    "Verdict: PASS\n- [x] G1 — yes\n- [x] G3 — yes",
    "Verdict: PASS\n- [x] G1\n- [x] G2",
    "Verdict: PASS\nVerdict: FAIL\n- [x] G1 — yes\n- [x] G2 — yes",
  ]) expect(parseReviewOutput(reply, ["A", "B"]).valid).toBe(false);
});

test("active output resets idle deadline, silent check children are terminated", async () => {
  const opts = { idleMs: 350, timeoutMs: 3000, processGroup: true };
  const active = await localHost.exec(["bash", "-c", "for i in 1 2 3 4 5; do echo progress >&2; sleep 0.1; done"], opts);
  expect(active.exitCode).toBe(0);
  const silent = await localHost.exec(["bash", "-c", "sleep 10 & wait"], opts);
  expect(silent.exitCode).toBe(124);
  expect(silent.durationMs).toBeLessThan(2500);
});
