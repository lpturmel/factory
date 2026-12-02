import { describe, expect, test } from "bun:test";
import { ago, agoText, checkMarks, clip, duration, harnessClass, pctTone, resetLabel, sameRunner, shortRunner, slugify, splitWhat, tokens, until, usd } from "../../src/data/format.ts";
import { describeRunner, parseRunner } from "../../src/shared/model.ts";
import { INBOX_FILTERS, inboxMatches } from "../../src/data/inbox.ts";
import { withMock } from "../../src/data/mode.ts";
import type { InboxItem } from "../../src/shared/model.ts";

const NOW = Date.parse("2026-12-01T15:00:00Z");
const before = (ms: number) => new Date(NOW - ms).toISOString();

describe("relative time", () => {
  test("ago", () => {
    expect(ago(before(3_000), NOW)).toBe("just now");
    expect(ago(before(45_000), NOW)).toBe("45s");
    expect(ago(before(12 * 60_000), NOW)).toBe("12m");
    expect(ago(before(2 * 3_600_000 + 5), NOW)).toBe("2h");
    expect(ago(before(30 * 3_600_000), NOW)).toBe("yesterday");
    expect(ago(before(3 * 86_400_000), NOW)).toBe("3d");
    expect(ago(before(40 * 86_400_000), NOW)).toMatch(/^[A-Z][a-z]{2} \d+$/);
    expect(ago(null, NOW)).toBe("—");
    expect(ago(NOW + 60_000, NOW)).toBe("just now");
  });
  test("agoText reads in a sentence", () => {
    expect(agoText(before(4 * 60_000), NOW)).toBe("4m ago");
    expect(agoText(before(1_000), NOW)).toBe("just now");
    expect(agoText(before(30 * 3_600_000), NOW)).toBe("yesterday");
  });
  test("duration", () => {
    expect(duration(9_000)).toBe("9s");
    expect(duration(41 * 60_000)).toBe("41m");
    expect(duration(65 * 60_000)).toBe("1h 05m");
    expect(duration(51 * 3_600_000)).toBe("2d 3h");
    expect(duration(-1)).toBe("—");
  });
  test("until and reset labels", () => {
    expect(until(NOW + 108 * 60_000, NOW)).toBe("in 1h 48m");
    expect(until(NOW - 1, NOW)).toBe("now");
    expect(resetLabel(new Date(NOW + 108 * 60_000).toISOString(), NOW)).toMatch(/^resets in 1h 48m · \d\d:\d\d$/);
    expect(resetLabel(new Date(NOW + 3 * 86_400_000).toISOString(), NOW)).toMatch(/^resets [A-Z][a-z]{2} \d\d:\d\d$/);
    expect(resetLabel(null, NOW)).toBe("");
  });
});

describe("runner labels", () => {
  test("shortRunner leaves out the default model", () => {
    expect(shortRunner(parseRunner("claude-code/opus/high")!)).toBe("Claude Code · opus · high");
    expect(shortRunner(parseRunner("codex/default/medium")!)).toBe("Codex · medium");
    expect(describeRunner(parseRunner("codex")!)).toBe("Codex · default model · high");
  });
  test("sameRunner", () => {
    expect(sameRunner(parseRunner("codex/default/high"), parseRunner("codex"))).toBe(true);
    expect(sameRunner(parseRunner("codex/default/high"), parseRunner("codex/default/low"))).toBe(false);
    expect(sameRunner(null, parseRunner("codex"))).toBe(false);
  });
});

describe("numbers and text", () => {
  test("tokens and money", () => {
    expect(tokens(1_900_000)).toBe("1.9M");
    expect(tokens(3_000_000)).toBe("3M");
    expect(tokens(820_400)).toBe("820k");
    expect(tokens(312)).toBe("312");
    expect(tokens(null)).toBe("—");
    expect(usd(4.123)).toBe("$4.12");
    expect(usd(null)).toBe("—");
  });
  test("usage thresholds", () => {
    expect(pctTone(87)).toBe("attn");
    expect(pctTone(85)).toBe("attn");
    expect(pctTone(62)).toBe("warn");
    expect(pctTone(18)).toBe("ok");
    expect(pctTone(null)).toBe("mute");
  });
  test("slugify and splitWhat", () => {
    expect(slugify("Remote runner over SSH!")).toBe("remote-runner-over-ssh");
    expect(slugify("  --  ")).toBe("task");
    expect(splitWhat("Title line\n\nBody here.\nMore.")).toEqual({ title: "Title line", body: "Body here.\nMore." });
    const long = splitWhat("x".repeat(150));
    expect(long.title.length).toBeLessThanOrEqual(120);
    expect(long.body).toContain("x".repeat(150));
  });
  test("withMock keeps the flag in links", () => {
    expect(withMock("/p/factory")).toBe("/p/factory?mock");
    expect(withMock("/runs?state=active")).toBe("/runs?state=active&mock");
    expect(withMock("/p/x?mock")).toBe("/p/x?mock");
    expect(withMock("/inbox#top")).toBe("/inbox?mock#top");
  });
});

describe("inbox filter", () => {
  const item = (o: Partial<InboxItem>): InboxItem => ({
    id: "1", kind: "comment", repo: "a/b", ref: "#1", url: "", author: "x", title: "t", excerpt: "", body: "", thread: [], unread: false, done: false,
    project: null, task: null, run: null, updated_at: "2026-12-01T10:00:00Z", ...o,
  });
  test("kinds map to filters and done items hide everywhere but Done", () => {
    expect(inboxMatches(item({ kind: "approved" }), "reviews")).toBe(true);
    expect(inboxMatches(item({ kind: "review" }), "comments")).toBe(false);
    expect(inboxMatches(item({ unread: true }), "unread")).toBe(true);
    expect(inboxMatches(item({ done: true }), "all")).toBe(false);
    expect(inboxMatches(item({ done: true }), "done")).toBe(true);
    expect(inboxMatches(item({ kind: "ci" }), "ci")).toBe(true);
    expect(INBOX_FILTERS.map((f) => f.key)).toContain("mentions");
  });
});

describe("clip", () => {
  test("short text is untouched, whitespace collapsed", () => {
    expect(clip("hello  world\n", 20)).toBe("hello world");
  });
  test("long text is cut on a word boundary with an ellipsis", () => {
    const s = clip("the quick brown fox jumps over the lazy dog", 20);
    expect(s).toBe("the quick brown fox…");
    expect(s.length).toBeLessThanOrEqual(20);
  });
  test("an unbroken token is hard-cut", () => {
    const s = clip("x".repeat(300), 90);
    expect(s.length).toBe(90);
    expect(s.endsWith("…")).toBe(true);
  });
});

describe("harness identity and checklist marks", () => {
  test("harnessClass maps known harnesses to their colour class, unknown ones to none", () => {
    expect(harnessClass("claude-code")).toBe("h-cc");
    expect(harnessClass("codex")).toBe("h-cx");
    expect(harnessClass("antigravity")).toBe("h-ag");
    expect(harnessClass("gemini")).toBeNull();
    expect(harnessClass(null)).toBeNull();
  });
  test("checkMarks turns markdown task boxes into mono marks", () => {
    const html = '<ul><li><input checked="" disabled="" type="checkbox"> done</li><li><input disabled="" type="checkbox"> open</li></ul>';
    const out = checkMarks(html);
    expect(out).not.toContain("<input");
    expect(out).toContain('<span class="md-check on" role="img" aria-label="done">[x]</span> done');
    expect(out).toContain('<span class="md-check" role="img" aria-label="not done">[ ]</span> open');
    expect(checkMarks('<input type="text">')).toBe('<input type="text">');
  });

  test("checkMarks reads the checked attribute only, not the word elsewhere in the tag", () => {
    expect(checkMarks('<input type="checkbox" aria-label="unchecked">')).toContain("[ ]");
    expect(checkMarks('<input type="checkbox" aria-label="checked">')).toContain("[ ]");
    expect(checkMarks('<input type="checkbox" checked>')).toContain("[x]");
    expect(checkMarks('<input type="checkbox" checked/>')).toContain("[x]");
  });
});
