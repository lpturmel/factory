import { describe, expect, test } from "bun:test";
import type { RunSummary, Step, Task, TaskStatus } from "../../src/shared/model.ts";
import { HEADLINE_MAX, applyMove, cardDraft, cardEditPatch, draftDirty, attention, cardHarness, cardProgress, cardTone, groupColumns, keyboardMove, liveTile, matchesFilter, prPanel } from "../../src/data/board.ts";

const task = (slug: string, status: TaskStatus, order: number, extra: Partial<Task> = {}): Task => ({
  slug, project: "p", file: `.factory/backlog/${slug}.md`, title: slug.toUpperCase(), status, kind: "task", order, runner: null, secrets: [],
  source: null, sourceUrl: null, author: null, body: "", doneWhen: [], run: null, updated_at: "2026-12-01T10:00:00Z", schedule: null, ...extra,
});

const run = (o: Partial<RunSummary> = {}): RunSummary => ({
  id: "r1", project: "p", task: "a", title: "A", kind: "task", state: "running", runner: { harness: "codex", model: "default", effort: "high" },
  host: "local", step: "02-build.md", iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
  started_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:05:00Z", finished_at: null, note: "Building", ...o,
});

const step = (file: string, when: Step["when"] = "always", kind: Step["kind"] = "agent"): Step => ({
  file, name: file.replace(/^\d+-/, "").replace(/\.md$/, ""), kind, role: "r", runner: "inherit", writes: null, verdict: [], on_fail: null, skills: [], secrets: [], when, body: "",
});

const board = () => [
  task("a", "backlog", 0), task("b", "backlog", 1), task("c", "backlog", 2, { kind: "goal" }),
  task("d", "doing", 0), task("e", "doing", 1, { kind: "goal" }),
  task("f", "ideas", 0),
];

const order = (ts: Task[], s: TaskStatus) => ts.filter((t) => t.status === s).sort((x, y) => x.order - y.order).map((t) => t.slug);

describe("columns and filter", () => {
  test("groups by status and sorts by order, then title", () => {
    const cols = groupColumns([task("z", "done", 1), task("y", "done", 0), task("x", "done", 1)]);
    expect(cols.done.map((t) => t.slug)).toEqual(["y", "x", "z"]);
    expect(cols.ideas).toEqual([]);
  });
  test("filter keeps tasks or goal loops", () => {
    const b = board();
    expect(groupColumns(b, "goal").backlog.map((t) => t.slug)).toEqual(["c"]);
    expect(groupColumns(b, "task").doing.map((t) => t.slug)).toEqual(["d"]);
    expect(groupColumns(b, "all").backlog).toHaveLength(3);
    expect(matchesFilter(b[2], "task")).toBe(false);
  });
});

describe("applyMove", () => {
  test("reorders within a column and renumbers it", () => {
    const res = applyMove(board(), { slug: "c", status: "backlog", before: "a" })!;
    expect(res.changed).toBe(true);
    expect(res.patch).toEqual({ status: "backlog", order: 0 });
    expect(order(res.tasks, "backlog")).toEqual(["c", "a", "b"]);
    expect(res.tasks.filter((t) => t.status === "backlog").map((t) => t.order).sort()).toEqual([0, 1, 2]);
  });
  test("moves across columns, to a position, and closes the gap behind it", () => {
    const res = applyMove(board(), { slug: "a", status: "doing", before: "e" })!;
    expect(res.patch).toEqual({ status: "doing", order: 1 });
    expect(order(res.tasks, "doing")).toEqual(["d", "a", "e"]);
    expect(order(res.tasks, "backlog")).toEqual(["b", "c"]);
    expect(res.tasks.find((t) => t.slug === "b")!.order).toBe(0);
  });
  test("null `before` appends to the column", () => {
    const res = applyMove(board(), { slug: "f", status: "backlog", before: null })!;
    expect(res.patch).toEqual({ status: "backlog", order: 3 });
    expect(order(res.tasks, "ideas")).toEqual([]);
  });
  test("dropping a card where it already is changes nothing", () => {
    const b = board();
    const res = applyMove(b, { slug: "a", status: "backlog", before: "b" })!;
    expect(res.changed).toBe(false);
    expect(res.tasks).toBe(b);
  });
  test("untouched cards keep their identity, so the UI does not re-render them", () => {
    const b = board();
    const res = applyMove(b, { slug: "a", status: "doing", before: null })!;
    expect(res.tasks.find((t) => t.slug === "f")).toBe(b.find((t) => t.slug === "f"));
    expect(res.tasks.find((t) => t.slug === "d")).toBe(b.find((t) => t.slug === "d"));
    expect(res.tasks.find((t) => t.slug === "a")).not.toBe(b[0]);
  });
  test("the input list is never mutated (rollback restores it as is)", () => {
    const b = board();
    const snap = JSON.stringify(b);
    applyMove(b, { slug: "e", status: "ideas", before: "f" });
    expect(JSON.stringify(b)).toBe(snap);
  });
  test("unknown card", () => {
    expect(applyMove(board(), { slug: "nope", status: "done", before: null })).toBeNull();
  });
});

describe("keyboardMove", () => {
  test("up and down swap with the visible neighbour", () => {
    expect(keyboardMove(board(), "b", "up")).toEqual({ slug: "b", status: "backlog", before: "a" });
    expect(keyboardMove(board(), "a", "down")).toEqual({ slug: "a", status: "backlog", before: "c" });
    expect(keyboardMove(board(), "b", "down")).toEqual({ slug: "b", status: "backlog", before: null });
    expect(keyboardMove(board(), "a", "up")).toBeNull();
    expect(keyboardMove(board(), "c", "down")).toBeNull();
  });
  test("left and right go to the neighbouring column, keeping the row", () => {
    expect(keyboardMove(board(), "b", "right")).toEqual({ slug: "b", status: "doing", before: "e" });
    expect(keyboardMove(board(), "c", "right")).toEqual({ slug: "c", status: "doing", before: null });
    expect(keyboardMove(board(), "f", "left")).toBeNull();
    expect(keyboardMove([task("x", "done", 0)], "x", "right")).toBeNull();
  });
  test("respects the filter: moves among visible cards only", () => {
    // Goal-only view: backlog shows [c], doing shows [e].
    expect(keyboardMove(board(), "c", "up", "goal")).toBeNull();
    expect(keyboardMove(board(), "c", "right", "goal")).toEqual({ slug: "c", status: "doing", before: "e" });
  });
  test("a keyboard move applies like a drag", () => {
    const b = board();
    const res = applyMove(b, keyboardMove(b, "b", "up")!)!;
    expect(order(res.tasks, "backlog")).toEqual(["b", "a", "c"]);
  });
});

describe("card state", () => {
  const steps = [step("01-spec.md"), step("02-build.md"), step("03-review.md"), step("04-approve.md", "always", "human")];
  test("tone follows the run", () => {
    expect(cardTone(task("a", "doing", 0, { run: run() }))).toBe("running");
    expect(cardTone(task("a", "doing", 0, { run: run({ state: "waiting-secrets", waiting_on: { secrets: ["X"] } }) }))).toBe("blocked");
    expect(cardTone(task("a", "review", 0, { run: run({ state: "needs-you", waiting_on: { human: "approve" } }) }))).toBe("ready");
    expect(cardTone(task("a", "doing", 0, { run: run({ state: "needs-you", waiting_on: null }) }))).toBe("blocked");
    expect(cardTone(task("a", "done", 0))).toBe("done");
    expect(cardTone(task("a", "backlog", 0))).toBe("idle");
  });
  test("stage pips for a task run", () => {
    const p = cardProgress(task("a", "doing", 0, { run: run({ step: "02-build.md" }) }), steps)!;
    expect(p.mode).toBe("steps");
    expect(p.segs).toEqual(["done", "live", "todo", "todo"]);
    expect(p.label).toBe("build");
    expect(p.count).toBe("1/4");
  });
  test("a blocked run marks its current pip", () => {
    const p = cardProgress(task("a", "doing", 0, { run: run({ step: "01-spec.md", state: "waiting-secrets", waiting_on: { secrets: ["X"] } }) }), steps)!;
    expect(p.segs.slice(0, 2)).toEqual(["blocked", "todo"]);
  });
  test("goal loops show checks, skipping task-only steps", () => {
    const t = task("g", "doing", 0, { kind: "goal", doneWhen: ["a", "b", "c"], run: run({ kind: "goal", checks: { passed: 7, total: 10 }, iteration: 3 }) });
    const p = cardProgress(t, steps)!;
    expect(p.mode).toBe("checks");
    expect(p.segs.filter((s) => s === "done")).toHaveLength(7);
    expect(p.segs[7]).toBe("live");
    expect(p.count).toBe("7/10");
    expect(p.label).toContain("iteration 3");
  });
  test("an undispatched goal shows its Done-when count", () => {
    const p = cardProgress(task("g", "backlog", 0, { kind: "goal", doneWhen: ["a", "b"] }), steps)!;
    expect(p.count).toBe("0/2");
  });
  test("nothing to show for an idle task", () => {
    expect(cardProgress(task("a", "backlog", 0), steps)).toBeNull();
  });
});

describe("attention", () => {
  const ny = (note: string, o: Partial<RunSummary> = {}) => attention(run({ state: "needs-you", note, ...o }));

  test("null unless the run waits on the user", () => {
    expect(attention(null)).toBeNull();
    expect(attention(run({ state: "running" }))).toBeNull();
    expect(attention(run({ state: "done", note: "merged PR #3 (squash)" }))).toBeNull();
    expect(attention(run({ state: "paused", note: "paused" }))).toBeNull();
  });

  test("approval", () => {
    expect(ny("waiting for your approval (04-approve.md)", { waiting_on: { human: "approve" } }))
      .toEqual({ headline: "Ready for your approval", detail: null, action: "approve" });
  });

  test("questions", () => {
    expect(ny("01-spec.md said NEEDS-INFO", { step: "01-spec.md", waiting_on: { questions: 1 } }))
      .toEqual({ headline: "spec has 1 question", detail: "01-spec.md said NEEDS-INFO", action: "answer" });
    expect(ny("01-spec.md said NEEDS-INFO", { step: "01-spec.md", waiting_on: { questions: 3 } }))
      .toEqual({ headline: "spec has 3 questions", detail: "01-spec.md said NEEDS-INFO", action: "answer" });
  });

  test("secrets, one and two", () => {
    const one = attention(run({ state: "waiting-secrets", waiting_on: { secrets: ["GITHUB_TOKEN"] }, note: "waiting for secrets: GITHUB_TOKEN" }));
    expect(one).toEqual({ headline: "Needs secret GITHUB_TOKEN", detail: null, action: "secrets" });
    const two = attention(run({ state: "waiting-secrets", waiting_on: { secrets: ["A", "B"] }, note: "waiting for secrets: A, B" }));
    expect(two?.headline).toBe("Needs secrets A, B");
    expect(two?.action).toBe("secrets");
    const many = attention(run({ state: "waiting-secrets", waiting_on: { secrets: Array.from({ length: 12 }, (_, i) => `SOME_LONG_SECRET_${i}`) }, note: "x" }));
    expect(many!.headline.length).toBeLessThanOrEqual(HEADLINE_MAX);
  });

  test("engine notes get short headlines and keep the full note as detail", () => {
    const cases: [string, string][] = [
      ["out of iterations (4/4): 03-review.md said CHANGES", "Out of iterations (4/4)"],
      ["budget of $5 reached ($5.12 spent); resume to continue without a budget", "Budget reached"],
      ["merge conflict with main: ui/a.ts, ui/b.ts", "Merge conflict with main"],
      ["merge conflict with origin/main", "Merge conflict with origin/main"],
      ["push failed: remote rejected", "Couldn't push or open the PR"],
      ["gh pr create failed: no auth", "Couldn't push or open the PR"],
      ["gh pr ready #4 failed: nope", "Couldn't push or open the PR"],
      ["PR #4 open; gh pr merge --squash failed: checks pending", "Couldn't push or open the PR"],
      ["PR #4 open; auto-merge failed: not allowed", "Couldn't push or open the PR"],
      ["interrupted by an app restart; resume to continue", "Interrupted by an app restart"],
      ["01-spec.md said NEEDS-INFO", "spec said NEEDS-INFO"],
      ["secret denied: STRIPE_KEY", "Secret denied: STRIPE_KEY"],
    ];
    for (const [note, headline] of cases) {
      const a = ny(note);
      expect(a?.headline).toBe(headline);
      expect(a?.action).toBe("resume");
      expect(a?.headline.length).toBeLessThanOrEqual(HEADLINE_MAX);
    }
    expect(ny("out of iterations (4/4): x")?.detail).toBe("out of iterations (4/4): x");
  });

  test("an unknown long note is cut to its first clause on a word boundary", () => {
    const note = Array.from({ length: 100 }, (_, i) => `word${i}`).join(" ");
    const a = ny(note)!;
    expect(a.headline.length).toBeLessThanOrEqual(HEADLINE_MAX);
    expect(a.headline.endsWith("…")).toBe(true);
    expect(note.startsWith(a.headline.slice(0, -1).toLowerCase())).toBe(true);
    expect(note.charAt(a.headline.length - 1)).toBe(" ");
    expect(a.detail).toBe(note);
    expect(a.action).toBe("resume");
    expect(ny("could not create the worktree: EEXIST")?.headline).toBe("Could not create the worktree");
  });

  test("a short unknown note has no detail", () => {
    expect(ny("the run's worktree is gone")).toEqual({ headline: "The run's worktree is gone", detail: null, action: "resume" });
  });
});

describe("run page PR panel", () => {
  const OPENS = { note: "Opens when the run reaches merge." };
  test("shows the PR link once the run has one", () => {
    expect(prPanel(run({ pr: { number: 44, url: "https://github.com/o/r/pull/44" } }), "pr")).toEqual({ url: "https://github.com/o/r/pull/44", number: 44 });
    expect(prPanel(run({ state: "done", pr: { number: 7, url: "https://github.com/o/r/pull/7" } }), undefined)).toEqual({ url: "https://github.com/o/r/pull/7", number: 7 });
  });
  test("before the PR exists it says when it will open", () => {
    for (const m of ["pr", "pr-auto", "pr-merge", undefined] as const) expect(prPanel(run(), m)).toEqual(OPENS);
    expect(prPanel(run({ state: "queued" }), "pr")).toEqual(OPENS);
    expect(prPanel(run({ state: "needs-you" }), "pr-auto")).toEqual(OPENS);
  });
  test("local merge projects never get a PR", () => {
    expect(prPanel(run(), "local")).toEqual({ note: "This project merges locally; no pull request." });
  });
  test("a failed or cancelled run without a PR says none was opened", () => {
    expect(prPanel(run({ state: "failed" }), "pr")).toEqual({ note: "No pull request was opened." });
    expect(prPanel(run({ state: "cancelled" }), undefined)).toEqual({ note: "No pull request was opened." });
  });
  test("an unsafe PR URL is never linked", () => {
    expect(prPanel(run({ pr: { number: 1, url: "javascript:alert(1)" } }), "pr")).toEqual(OPENS);
  });
});

describe("card harness and live tiles", () => {
  const cc = { harness: "claude-code" as const, model: "opus", effort: "high" as const };
  const ag = { harness: "antigravity" as const, model: "default", effort: "high" as const };
  test("the card harness falls back from the run to the card runner to the project default", () => {
    expect(cardHarness(task("a", "doing", 0, { runner: cc, run: run() }), ag)).toBe("codex");
    expect(cardHarness(task("a", "backlog", 0, { runner: cc }), ag)).toBe("claude-code");
    expect(cardHarness(task("a", "backlog", 0), ag)).toBe("antigravity");
    expect(cardHarness(task("a", "backlog", 0), null)).toBeNull();
  });
  test("a live tile gets the ember edge only when it awaits approval; a secret wait only pings", () => {
    expect(liveTile(run({ state: "needs-you", waiting_on: { human: "04-approve.md" } }))).toEqual({ needs: true, edge: true });
    expect(liveTile(run({ state: "waiting-secrets", waiting_on: { secrets: ["KEY"] } }))).toEqual({ needs: true, edge: false });
    expect(liveTile(run({ state: "needs-you", waiting_on: { human: "x", secrets: ["KEY"] } }))).toEqual({ needs: true, edge: false });
    expect(liveTile(run())).toEqual({ needs: false, edge: false });
  });
});

describe("card edits", () => {
  const card = () => task("a", "backlog", 0, { title: "Old title", body: "Line one\n", kind: "task" });

  test("cardDraft seeds title, kind and body", () => {
    expect(cardDraft(card())).toEqual({ title: "Old title", kind: "task", body: "Line one\n" });
  });
  test("no change gives no patch and no error", () => {
    expect(cardEditPatch(card(), cardDraft(card()))).toEqual({ patch: null, error: null });
  });
  test("only the changed fields are in the patch", () => {
    const t = card(), d = cardDraft(t);
    expect(cardEditPatch(t, { ...d, title: "New" }).patch).toEqual({ title: "New" });
    expect(cardEditPatch(t, { ...d, body: "Other" }).patch).toEqual({ body: "Other" });
    expect(cardEditPatch(t, { ...d, kind: "goal" }).patch).toEqual({ kind: "goal" });
    expect(cardEditPatch(t, { title: "New", kind: "goal", body: "Other" }).patch).toEqual({ title: "New", kind: "goal", body: "Other" });
  });
  test("the title is trimmed and its whitespace collapsed", () => {
    const t = card();
    expect(cardEditPatch(t, { ...cardDraft(t), title: "  New   title " }).patch).toEqual({ title: "New title" });
  });
  test("a title unchanged after normalizing gives no patch", () => {
    const t = card();
    expect(cardEditPatch(t, { ...cardDraft(t), title: "  Old \t title  " })).toEqual({ patch: null, error: null });
  });
  test("an empty or whitespace-only title is refused", () => {
    const t = card();
    for (const title of ["", "   \n "]) {
      const r = cardEditPatch(t, { ...cardDraft(t), title });
      expect(r.patch).toBeNull();
      expect(r.error).toBe("Give the card a title.");
    }
  });
  test("a title over 300 characters is refused", () => {
    const t = card();
    const r = cardEditPatch(t, { ...cardDraft(t), title: "x".repeat(301) });
    expect(r.patch).toBeNull();
    expect(r.error).toContain("300");
    expect(cardEditPatch(t, { ...cardDraft(t), title: "x".repeat(300) }).patch).toEqual({ title: "x".repeat(300) });
  });
  test("body whitespace is kept as typed", () => {
    const t = card();
    expect(cardEditPatch(t, { ...cardDraft(t), body: "  Line one\n\n\n" }).patch).toEqual({ body: "  Line one\n\n\n" });
  });
  test("draftDirty follows the normalized title, kind and raw body", () => {
    const t = card(), d = cardDraft(t);
    expect(draftDirty(t, d)).toBe(false);
    expect(draftDirty(t, { ...d, title: " Old  title " })).toBe(false);
    expect(draftDirty(t, { ...d, title: "Older title" })).toBe(true);
    expect(draftDirty(t, { ...d, kind: "goal" })).toBe(true);
    expect(draftDirty(t, { ...d, body: "Line one\n " })).toBe(true);
  });
});
