import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRig, type Rig, sh, STEP } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  if (rig) {
    for (const r of await rig.engine.list({ active: true })) await rig.engine.cancel(r.id).catch(() => {});
    await rig.engine.idle();
    rig.cleanup();
    rig = null;
  }
});

const CHECKS = (items: [string, boolean][]) => `## Checks\n\n${items.map(([t, ok]) => `- [${ok ? "x" : " "}] ${t} — ${ok ? "seen it" : "not yet"}`).join("\n")}`;

/** A check that fails like a broken Docker until `<rig root>/host-ok` exists (the project root is `<rig root>/repo`). */
const HOST_CHECK = STEP({ kind: "script", writes: "check-{iteration}.md", on_fail: "01-build.md" },
  "```sh\ntest -f \"$FACTORY_PROJECT_ROOT/../host-ok\" && echo fine || { echo 'docker: blob sha256:ce81 input/output error'; exit 1; }\n```");

/** A repair rule in the local host's file, as its owner would write it. */
const hostRepair = (r: Rig, run: string) => {
  mkdirSync(r.s.paths.hosts, { recursive: true });
  writeFileSync(join(r.s.paths.hosts, "local.md"), `---\nrepair:\n  - match: "input/output error"\n    run: ${JSON.stringify(run)}\n---\n`);
};

describe("engine: task runs", () => {
  it("runs every step in order, waits for approval, then merges locally", async () => {
    rig = makeRig();
    rig.addTask("hello");
    rig.plan({ steps: {
      "01-intake.md": [{ verdict: "ACCEPT" }],
      "02-build.md": [{ write: "## Summary\n\n- built it\n", commit: "feature.txt" }],
      "03-verify.md": [{ verdict: "PASS", extra: CHECKS([["Checks pass", true], ["Docs updated", true]]) }],
      "04-review.md": [{ verdict: "PASS" }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "hello" });
    expect(run.state === "queued" || run.state === "running").toBe(true);
    await rig.waitFor(run.id, (s) => s === "needs-you");

    let d = (await rig.engine.get(run.id))!;
    expect(d.run.waiting_on).toEqual({ human: "approve" });
    expect(d.run.step).toBe("05-approve.md");
    expect(d.steps.map((x) => [x.file, x.state, x.verdict])).toEqual([
      ["01-intake.md", "done", "ACCEPT"],
      ["02-build.md", "done", null],
      ["03-verify.md", "done", "PASS"],
      ["04-review.md", "done", "PASS"],
      ["05-approve.md", "waiting", null],
    ]);
    expect(d.steps[1].summary).toEqual(["built it"]);
    expect(d.checklist.map((c) => c.state)).toEqual(["pass", "pass"]);
    expect(d.run.checks).toEqual({ passed: 2, total: 2 });
    expect(d.files.map((f) => f.name).sort()).toEqual(["build-1.md", "intake.md", "review-1.md", "verify-1.md"]);
    expect(rig.moves.map((m) => m.status)).toEqual(["doing", "review"]);
    expect(d.cost.usd).toBeCloseTo(0.04, 5);

    // Every agent turn got the run env, and the prompt carries the skill and the task.
    const calls = rig.calls();
    expect(calls.map((c) => c.step)).toEqual(["01-intake.md", "02-build.md", "03-verify.md", "04-review.md"]);
    const tok = calls[0].env.FACTORY_RUN_TOKEN;
    expect(tok.length).toBeGreaterThan(20);
    expect((await rig.engine.runForToken(tok))?.id).toBe(run.id);
    expect(await rig.engine.runForToken("nope")).toBeNull();
    expect(calls[0].env.FACTORY_OUT_DIR).toBe(`${d.worktree}/.factory/run`);
    expect(calls[0].env.FACTORY_PROJECT_ROOT).toBe(rig.repo);
    expect(calls[0].env.FACTORY_URL).toBe("http://127.0.0.1:5000");   // the agent port, never the UI port
    expect(calls[0].cwd).toBe(d.worktree!);
    expect(calls[0].prompt).toContain("## Skill: factory-step");
    expect(calls[0].prompt).toContain("Make it so.");
    expect(calls[2].prompt).toContain("## Skill: factory-verification");
    expect(calls[2].prompt).toContain("- [ ] Checks pass");
    expect(calls[2].prompt).toContain(`${d.worktree}/.factory/run/build-1.md`);

    await rig.engine.approve(run.id);
    await rig.waitFor(run.id, (s) => s === "done");
    d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("fast-forwarded main");
    expect(d.worktree).toBeNull();
    expect(existsSync(join(rig.repo, "feature.txt"))).toBe(true);   // main checkout fast-forwarded
    expect(sh(rig.repo, "git", "log", "--oneline", "-1")).toContain("fake: feature.txt");
    // The card stays in review through the approval: no bounce back to doing.
    expect(rig.moves.map((m) => m.status)).toEqual(["doing", "review", "done"]);
    const evs = await rig.engine.events(run.id);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, i) => i + 1));
    expect(evs.some((e) => e.kind === "verdict" && e.text.includes("ACCEPT"))).toBe(true);
    expect((await rig.engine.events(run.id, evs.length - 2)).length).toBe(2);
    expect(await rig.engine.readOutput(run.id, "intake.md")).toContain("Verdict: ACCEPT");
    expect(await rig.engine.runForToken(tok)).toBeNull();   // the token died with the run
  }, 30_000);

  it("loops back on a failing verdict and records iterations", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }),
      "02-review.md": STEP({ kind: "agent", writes: "review-{iteration}.md", verdict: ["PASS", "CHANGES"], on_fail: "01-build.md" }),
    } });
    rig.addTask("loop");
    rig.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- b\n", commit: "a.txt" }, { write: "## Summary\n\n- b2\n", commit: "b.txt" }],
      "02-review.md": [{ verdict: "CHANGES" }, { verdict: "PASS" }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "loop" });
    await rig.waitFor(run.id, (s) => s === "done");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.iteration).toBe(2);
    expect(d.files.map((f) => f.name).sort()).toEqual(["build-1.md", "build-2.md", "review-1.md", "review-2.md"]);
    expect(d.steps.find((x) => x.file === "01-build.md")!.iterations).toBe(2);
    expect(rig.calls().map((c) => `${c.step}@${c.iteration}`)).toEqual(["01-build.md@1", "02-review.md@1", "01-build.md@2", "02-review.md@2"]);
    expect(existsSync(join(rig.repo, "b.txt"))).toBe(true);
    // No review step (no verification skill, no reviewer role): the card only goes doing → done.
    expect(rig.moves.map((m) => m.status)).toEqual(["doing", "done"]);
  }, 30_000);

  it("moves the card to review when the review step starts, and back to doing when the review fails", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", role: "builder", writes: "build-{iteration}.md" }),
      "02-review.md": STEP({ kind: "agent", role: "reviewer", writes: "review-{iteration}.md", verdict: ["PASS", "CHANGES"], on_fail: "01-build.md" }),
    } });
    rig.addTask("cols");
    rig.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- b\n", commit: "a.txt" }, { write: "## Summary\n\n- b2\n", commit: "b.txt" }],
      "02-review.md": [{ verdict: "CHANGES" }, { verdict: "PASS" }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "cols" });
    await rig.waitFor(run.id, (s) => s === "done");
    expect(rig.moves.map((m) => m.status)).toEqual(["doing", "review", "doing", "review", "done"]);
  }, 30_000);

  it("leaves a card the human moved out of doing/review alone at step entry", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", role: "builder", writes: "build-{iteration}.md" }),
      "02-verify.md": STEP({ kind: "agent", role: "verifier", writes: "verify-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: "01-build.md", skill: "factory-verification" }),
      "03-approve.md": STEP({ kind: "human", role: "approver" }, "Approve it."),
    } });
    rig.addTask("manual");
    rig.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- b\n", commit: "a.txt" }],
      "02-verify.md": [{ verdict: "PASS", extra: CHECKS([["Checks pass", true], ["Docs updated", true]]) }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "manual" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    expect(rig.moves.map((m) => m.status)).toEqual(["doing", "review"]);
    rig.tasks.get("manual")!.status = "backlog";   // the human parks the card meanwhile
    rig.moves.length = 0;
    await rig.engine.approve(run.id);
    await rig.waitFor(run.id, (s) => s === "done");
    expect(rig.moves.map((m) => m.status)).toEqual(["done"]);
  }, 30_000);

  it("keeps the card in review when a message resumes a step past the review point", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", role: "builder", writes: "build-{iteration}.md" }),
      "02-verify.md": STEP({ kind: "agent", role: "verifier", writes: "verify-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: "01-build.md", skill: "factory-verification" }),
      "03-approve.md": STEP({ kind: "human", role: "approver" }, "Approve it."),
    } });
    rig.addTask("msgrev");
    const pass = { verdict: "PASS", extra: CHECKS([["Checks pass", true], ["Docs updated", true]]) };
    rig.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- b\n", commit: "a.txt" }],
      "02-verify.md": [pass, pass],
    } });
    const run = await rig.engine.dispatch("demo", { task: "msgrev" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    expect(rig.moves.map((m) => m.status)).toEqual(["doing", "review"]);
    rig.moves.length = 0;
    // At the human step (no on_fail), the message goes to the last agent step: 02-verify, past the review point.
    await rig.engine.message(run.id, "Check the edge case too.");
    await rig.waitFor(run.id, (s) => s === "needs-you");
    expect(rig.calls().filter((c) => c.step === "02-verify.md").length).toBe(2);
    expect(rig.moves.map((m) => m.status)).not.toContain("doing");
    expect(rig.tasks.get("msgrev")!.status).toBe("review");
  }, 30_000);

  it("stops in needs-you when out of iterations, and a message resumes the session", async () => {
    rig = makeRig({ settings: { max_iterations: 2 }, steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }),
      "02-review.md": STEP({ kind: "agent", writes: "review-{iteration}.md", verdict: ["PASS", "CHANGES"], on_fail: "01-build.md" }),
    } });
    rig.addTask("stuck");
    rig.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- b\n", commit: "x.txt" }],
      "02-review.md": [{ verdict: "CHANGES" }, { verdict: "CHANGES" }, { verdict: "PASS" }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "stuck" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    let d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("out of iterations (2/2)");
    expect(d.run.step).toBe("01-build.md");

    await rig.engine.message(run.id, "Use the other approach.");
    await rig.waitFor(run.id, (s) => s === "done");
    d = (await rig.engine.get(run.id))!;
    expect(d.files.some((f) => f.name === "feedback-1.md")).toBe(true);
    const calls = rig.calls();
    const builds = calls.filter((c) => c.step === "01-build.md");
    expect(builds.length).toBe(3);
    // The third build resumed the second build's session with the human's words, and was told which file to write.
    expect(builds[2].resume).toBe(builds[1].session);
    expect(builds[2].prompt).toContain("Use the other approach.");
    expect(builds[2].prompt).toContain(`Write: ${builds[2].cwd}/.factory/run/build-2.md`);
    // Room for three more loops back, not one.
    expect(d.run.max_iterations).toBe(5);
  }, 30_000);

  it("exposes parsed questions on NEEDS-INFO and resumes the step when answered", async () => {
    rig = makeRig({ steps: {
      "01-spec.md": STEP({ kind: "agent", role: "spec-writer", writes: "spec.md", verdict: ["READY", "NEEDS-INFO"] }),
      "02-build.md": STEP({ kind: "agent", role: "builder", writes: "build-{iteration}.md" }),
    } });
    rig.addTask("ambiguous");
    const needsInfo = [
      "## Summary",
      "",
      "- Needs two product decisions before building",
      "",
      "## Verdict",
      "",
      "Decision: NEEDS-INFO",
      "",
      "## Questions",
      "",
      "1. **Where should state live?**",
      "   - **Markdown files** — matches the rest of the app",
      "   - **SQLite** — faster queries",
      "",
      "2. **What is the default retention?**",
      "   - 7 days",
      "   - 30 days",
      "",
    ].join("\n");
    rig.plan({ steps: {
      "01-spec.md": [
        { write: needsInfo },
        { write: "## Summary\n\n- Spec ready\n\n## Verdict\n\nDecision: READY\n" },
      ],
      "02-build.md": [{ write: "## Summary\n\n- built\n", commit: "done.txt" }],
    } });

    const run = await rig.engine.dispatch("demo", { task: "ambiguous" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    let d = (await rig.engine.get(run.id))!;
    expect(d.run.waiting_on).toEqual({ questions: 2 });
    expect(d.questions).toEqual([
      {
        question: "Where should state live?",
        options: [
          { label: "Markdown files", description: "matches the rest of the app" },
          { label: "SQLite", description: "faster queries" },
        ],
      },
      {
        question: "What is the default retention?",
        options: [
          { label: "7 days", description: null },
          { label: "30 days", description: null },
        ],
      },
    ]);

    await rig.engine.message(run.id, "Answers to your questions:\n\n1. **Where should state live?**\n   Markdown files — matches the rest of the app\n2. **What is the default retention?**\n   14 days");
    await rig.waitFor(run.id, (s) => s === "done");
    d = (await rig.engine.get(run.id))!;
    expect(d.run.waiting_on).toBeNull();
    expect(d.questions).toBeUndefined();
    const specCalls = rig.calls().filter((c) => c.step === "01-spec.md");
    expect(specCalls.length).toBe(2);
    expect(specCalls[1].resume).toBe(specCalls[0].session);
    expect(specCalls[1].prompt).toContain("Markdown files");
    expect(specCalls[1].prompt).toContain("14 days");
  }, 30_000);

  it("retries a step that wrote nothing once, then needs you", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }) } });
    rig.addTask("silent");
    rig.plan({ steps: { "01-build.md": [{}] } });
    const run = await rig.engine.dispatch("demo", { task: "silent" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("did not write build-1.md");
    expect(rig.calls().length).toBe(2);
  }, 30_000);

  it("sets an output without a verdict line aside and retries", async () => {
    rig = makeRig({ steps: { "01-review.md": STEP({ kind: "agent", writes: "review.md", verdict: ["PASS", "CHANGES"] }) } });
    rig.addTask("noverdict");
    rig.plan({ steps: { "01-review.md": [{ write: "## Summary\n\n- forgot\n" }, { verdict: "PASS" }] } });
    const run = await rig.engine.dispatch("demo", { task: "noverdict" });
    await rig.waitFor(run.id, (s) => s === "done");
    const d = (await rig.engine.get(run.id))!;
    expect(d.files.map((f) => f.name).sort()).toEqual(["review.invalid.md", "review.md"]);
    expect(d.run.note).toContain("no commits to merge");
  }, 30_000);

  it("a failing verdict without on_fail needs you; approve carries on", async () => {
    rig = makeRig({ steps: {
      "01-intake.md": STEP({ kind: "agent", writes: "intake.md", verdict: ["ACCEPT", "REJECT"] }),
      "02-build.md": STEP({ kind: "agent", writes: "build.md" }),
    } });
    rig.addTask("rej");
    rig.plan({ steps: { "01-intake.md": [{ verdict: "REJECT" }], "02-build.md": [{ write: "## Summary\n\n- ok\n" }] } });
    const run = await rig.engine.dispatch("demo", { task: "rej" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    expect((await rig.engine.get(run.id))!.run.note).toContain("01-intake.md said REJECT");
    await rig.engine.approve(run.id);
    await rig.waitFor(run.id, (s) => s === "done");
    expect(rig.calls().map((c) => c.step)).toEqual(["01-intake.md", "02-build.md"]);
  }, 30_000);

  it("runs script steps: exit 0 passes, anything else loops back", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }),
      "02-check.md": STEP({ kind: "script", writes: "check-{iteration}.md", on_fail: "01-build.md" }, "```sh\ntest -f two.txt && echo found || { echo missing; exit 1; }\n```"),
    } });
    rig.addTask("script");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- one\n", commit: "one.txt" }, { write: "## Summary\n\n- two\n", commit: "two.txt" }] } });
    const run = await rig.engine.dispatch("demo", { task: "script" });
    await rig.waitFor(run.id, (s) => s === "done");
    expect(await rig.engine.readOutput(run.id, "check-1.md")).toContain("Verdict: FAIL");
    expect(await rig.engine.readOutput(run.id, "check-2.md")).toContain("Verdict: PASS");
    expect(await rig.engine.readOutput(run.id, "check-2.md")).toContain("found");
  }, 30_000);

  it("a failing check on code the builder did not change stops at the check, and resume runs it again", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }), "02-check.md": HOST_CHECK } });
    rig.addTask("hostdown");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- built\n", commit: "a.txt" }, { write: "## Summary\n\n- the host is broken; nothing to change\n" }] } });
    const run = await rig.engine.dispatch("demo", { task: "hostdown" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    let d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("02-check.md failed again on unchanged code (01-build.md changed nothing since its last failure)");
    expect(d.run.note).toContain("input/output error");
    expect([d.run.step, d.run.iteration]).toEqual(["02-check.md", 2]);
    expect(rig.calls().filter((c) => c.step === "01-build.md").length).toBe(2);

    writeFileSync(join(rig.root, "host-ok"), "");
    await rig.engine.resume(run.id);
    await rig.waitFor(run.id, (s) => s === "done");
    d = (await rig.engine.get(run.id))!;
    expect(rig.calls().filter((c) => c.step === "01-build.md").length).toBe(2);
    expect(d.run.iteration).toBe(2);
    expect(await rig.engine.readOutput(run.id, "check-2.md")).toContain("Verdict: PASS");
  }, 30_000);

  it("a commit and its revert are unchanged code too", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }), "02-check.md": HOST_CHECK } });
    rig.addTask("revert");
    rig.plan({ steps: { "01-build.md": [
      { write: "## Summary\n\n- built\n", commit: "a.txt" },
      { write: "## Summary\n\n- tried and backed out\n", commit: "b.txt", sh: "git rm -q b.txt && git commit -qm 'revert b'" },
    ] } });
    const run = await rig.engine.dispatch("demo", { task: "revert" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("failed again on unchanged code");
    expect(d.run.step).toBe("02-check.md");
  }, 30_000);

  it("a host repair rule fixes the host and runs the check again without spending an iteration", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }), "02-check.md": HOST_CHECK } });
    hostRepair(rig, `touch '${join(rig.root, "host-ok")}'`);
    rig.addTask("repair");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- built\n", commit: "a.txt" }] } });
    const run = await rig.engine.dispatch("demo", { task: "repair" });
    await rig.waitFor(run.id, (s) => s === "done");
    const d = (await rig.engine.get(run.id))!;
    expect(rig.calls().filter((c) => c.step === "01-build.md").length).toBe(1);
    expect(d.run.iteration).toBe(1);
    expect(await rig.engine.readOutput(run.id, "check-1.md")).toContain("Verdict: PASS");
    const ev = await rig.engine.events(run.id);
    expect(ev.some((e) => e.text.includes("running repair 1") && e.text.includes("input/output error"))).toBe(true);
    expect(ev.filter((e) => e.kind === "verdict").map((e) => e.text)).toEqual(["02-check.md: PASS"]);
  }, 30_000);

  it("a host error the repair does not fix stops at the check instead of looping to the builder", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }), "02-check.md": HOST_CHECK } });
    hostRepair(rig, "true");
    rig.addTask("stillbroken");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- built\n", commit: "a.txt" }] } });
    const run = await rig.engine.dispatch("demo", { task: "stillbroken" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("02-check.md failed with a host error that `true` did not fix");
    expect([d.run.step, d.run.iteration]).toEqual(["02-check.md", 1]);
    expect(rig.calls().filter((c) => c.step === "01-build.md").length).toBe(1);
    // The API cannot set or clear repairs: only the host file does.
    await rig.s.hosts.upsert({ name: "local", kind: "local", label: "Mac", repair: [{ match: ".", run: "echo api" }] });
    expect((await rig.s.hosts.get("local"))!.repair).toEqual([{ match: "input/output error", run: "true", max: 1 }]);
  }, 30_000);

  it("reject on a human step without on_fail cancels the run and keeps the branch", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build.md" }),
      "02-approve.md": STEP({ kind: "human" }, "Look."),
    } });
    rig.addTask("nope");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- ok\n", commit: "n.txt" }] } });
    const run = await rig.engine.dispatch("demo", { task: "nope" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const out = await rig.engine.reject(run.id, "not needed");
    expect(out.state).toBe("cancelled");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("rejected: not needed");
    expect(d.worktree).toBeNull();
    expect(sh(rig.repo, "git", "branch", "--list", `factory/${run.id}`)).toContain(run.id);
    expect(rig.moves.at(-1)!.status).toBe("backlog");
    expect(await rig.engine.readOutput(run.id, "feedback-1.md")).toContain("not needed");
  }, 30_000);

  it("refuses a second active run of the same task and validates requests", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("one");
    rig.plan({ steps: { "01-build.md": [{ sleepMs: 5000 }] } });
    const run = await rig.engine.dispatch("demo", { task: "one" });
    await expect(rig.engine.dispatch("demo", { task: "one" })).rejects.toThrow("already has an active run");
    await expect(rig.engine.dispatch("demo", { task: "missing" })).rejects.toThrow("no task");
    await expect(rig.engine.dispatch("demo", { task: "one", maxIterations: 0 })).rejects.toThrow("maxIterations");
    await rig.engine.cancel(run.id);
  }, 30_000);
});

describe("engine: goal loop", () => {
  it("loops build ↔ verify until every check passes, and overrides a PASS with unchecked items", async () => {
    rig = makeRig({ steps: {
      "01-intake.md": STEP({ kind: "agent", writes: "intake.md", verdict: ["ACCEPT", "REJECT"], when: "task" }),
      "02-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }),
      "03-verify.md": STEP({ kind: "agent", writes: "verify-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: "02-build.md", skill: "factory-verification" }),
    } });
    rig.addTask("goal", { kind: "goal", doneWhen: ["The API answers 200"] });
    rig.plan({ steps: {
      "02-build.md": [{ write: "## Summary\n\n- b\n", commit: "g.txt" }],
      "03-verify.md": [
        { verdict: "FAIL", extra: CHECKS([["Checks pass", true], ["Docs updated", false], ["The API answers 200", false]]) },
        { verdict: "PASS", extra: CHECKS([["Checks pass", true], ["Docs updated", true], ["The API answers 200", false]]) },
        { verdict: "PASS", extra: CHECKS([["Checks pass", true], ["Docs updated", true], ["The API answers 200", true]]) },
      ],
    } });
    const run = await rig.engine.dispatch("demo", { task: "goal" });
    expect(run.kind).toBe("goal");
    expect(run.max_iterations).toBe(4);
    const pending = await rig.engine.checklist(run.id);
    expect(pending.map((c) => [c.text, c.state])).toEqual([["Checks pass", "pending"], ["Docs updated", "pending"], ["The API answers 200", "pending"]]);
    await rig.waitFor(run.id, (s) => s === "done");
    const d = (await rig.engine.get(run.id))!;
    expect(d.iterations).toEqual([{ n: 1, passed: 1, total: 3 }, { n: 2, passed: 2, total: 3 }, { n: 3, passed: 3, total: 3 }]);
    expect(d.run.checks).toEqual({ passed: 3, total: 3 });
    expect(d.steps.find((x) => x.file === "01-intake.md")!.state).toBe("skipped");
    const verifies = rig.calls().filter((c) => c.step === "03-verify.md");
    expect(verifies[0].prompt).toContain("- [ ] The API answers 200");
    expect(d.checklist.every((c) => c.state === "pass")).toBe(true);
    const ev = await rig.engine.events(run.id);
    expect(ev.filter((e) => e.kind === "verdict").map((e) => e.text)).toEqual(["03-verify.md: FAIL", "03-verify.md: FAIL", "03-verify.md: PASS"]);
  }, 30_000);
});

describe("engine: review coverage", () => {
  it("a review that leaves a checklist item out is a FAIL even when every line it wrote is ticked", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }),
      "02-review.md": STEP({ kind: "agent", writes: "review-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: "01-build.md", skill: "factory-verification" }),
    } });
    rig.addTask("cov");
    rig.plan({ steps: {
      "01-build.md": [{ write: "## Summary\n\n- b\n", commit: "c.txt" }, { write: "## Summary\n\n- b2\n", commit: "c2.txt" }],
      "02-review.md": [
        { verdict: "PASS", extra: CHECKS([["Checks pass", true]]) },                              // skipped "Docs updated"
        { verdict: "PASS", extra: CHECKS([["Checks pass", true], ["Docs updated", true]]) },
      ],
    } });
    const run = await rig.engine.dispatch("demo", { task: "cov" });
    await rig.waitFor(run.id, (s) => s === "done");
    const ev = await rig.engine.events(run.id);
    expect(ev.filter((e) => e.kind === "verdict").map((e) => e.text)).toEqual(["02-review.md: FAIL", "02-review.md: PASS"]);
    expect(ev.some((e) => e.text.includes("1 of 2 checklist items reviewed"))).toBe(true);
  }, 30_000);
});

describe("engine: secrets", () => {
  it("waits in waiting-secrets for a declared secret, files a request, starts no step, then runs on grant", async () => {
    rig = makeRig({ settings: { secrets: ["API_KEY"] }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("sec");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- ok\n", echoEnv: "API_KEY" }] } });
    const run = await rig.engine.dispatch("demo", { task: "sec" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    let d = (await rig.engine.get(run.id))!;
    expect(d.run.waiting_on).toEqual({ secrets: ["API_KEY"] });
    expect(d.worktree).toBeNull();
    expect(rig.calls().length).toBe(0);
    expect(rig.requests.map((r) => [r.name, r.run, r.state])).toEqual([["API_KEY", run.id, "open"]]);

    await rig.engine.onSecretsChanged();   // nothing granted yet: still waiting
    expect((await rig.engine.get(run.id))!.run.state).toBe("waiting-secrets");

    await rig.s.secrets.grant(rig.requests[0].id, { value: "sk-live-supersecret", grants: ["demo"] });
    await rig.engine.onSecretsChanged();
    await rig.waitFor(run.id, (s) => s === "done");
    d = (await rig.engine.get(run.id))!;
    expect(d.secrets).toEqual([{ name: "API_KEY", scope: "project", when: "preflight" }]);
    const evText = JSON.stringify(await rig.engine.events(run.id));
    expect(evText).toContain("env API_KEY=[redacted]");
    expect(evText).not.toContain("sk-live-supersecret");
  }, 30_000);

  it("keeps redacting a value revoked mid-turn: it is still in the agent's env", async () => {
    rig = makeRig({ settings: { secrets: ["API_KEY"] }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    const r = rig;
    r.addTask("revoke");
    const value = "sk-live-revoked-mid-turn";
    r.plan({ steps: { "01-build.md": [{ sleepMs: 500, say: `using ${value}`, write: `## Summary\n\n- used ${value}\n` }] } });
    const run = await r.engine.dispatch("demo", { task: "revoke" });
    await r.waitFor(run.id, (s) => s === "waiting-secrets");
    await r.s.secrets.grant(r.requests[0].id, { value, grants: ["demo"] });
    await r.engine.onSecretsChanged();
    while (r.calls().length === 0) await Bun.sleep(20);
    r.secretValues.delete("API_KEY");   // revoked while the turn runs: the project redactor forgets it
    await r.waitFor(run.id, (s) => s === "done");
    const out = await r.engine.readOutput(run.id, "build.md");
    expect(out).not.toContain(value);
    expect(out).toContain("‹API_KEY›");
    expect(JSON.stringify(await r.engine.events(run.id))).not.toContain(value);
    expect(readFileSync(join(r.home, "runs", "demo", run.id, "run.md"), "utf8")).not.toContain(value);
  }, 30_000);

  it("a denied preflight secret needs you", async () => {
    rig = makeRig({ settings: { secrets: ["NOPE_KEY"] }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("deny");
    const run = await rig.engine.dispatch("demo", { task: "deny" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    await rig.s.secrets.deny(rig.requests[0].id);
    await rig.engine.onSecretsChanged();
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.state).toBe("needs-you");
    expect(d.run.note).toContain("secret denied: NOPE_KEY");
    // Approving carries on without it.
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- without the key\n" }] } });
    await rig.engine.approve(run.id);
    await rig.waitFor(run.id, (s) => s === "done");
    expect(rig.calls().length).toBe(1);
  }, 30_000);

  it("mid-run: waits after the turn, then resumes the same session with the new env", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("mid");
    rig.plan({ steps: { "01-build.md": [{ needSecret: "STRIPE_KEY" }, { needSecret: "STRIPE_KEY", write: "## Summary\n\n- used it\n", echoEnv: "STRIPE_KEY" }] } });
    const run = await rig.engine.dispatch("demo", { task: "mid" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    let d = (await rig.engine.get(run.id))!;
    expect(d.run.waiting_on).toEqual({ secrets: ["STRIPE_KEY"] });
    const req = rig.requests.find((r) => r.name === "STRIPE_KEY")!;
    await rig.s.secrets.grant(req.id, { value: "rk_test_123456", grants: ["demo"] });
    await rig.engine.onSecretsChanged();
    await rig.waitFor(run.id, (s) => s === "done");
    const calls = rig.calls();
    expect(calls.length).toBe(2);
    expect(calls[1].resume).toBe(calls[0].session);
    expect(calls[1].secretEnv).toBe("rk_test_123456");
    expect(calls[1].prompt).toContain("`STRIPE_KEY` is now available");
    d = (await rig.engine.get(run.id))!;
    expect(d.secrets).toEqual([{ name: "STRIPE_KEY", scope: "01-build.md", when: "mid-run" }]);
    expect(JSON.stringify(await rig.engine.events(run.id))).not.toContain("rk_test_123456");
  }, 30_000);

  it("mid-run: a secret the project already has resumes the same session at once with it in the env", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.grant("SESSION_COOKIE", "sess_abcdef123456");   // granted to the project, but undeclared: not in the first turn's env
    rig.addTask("late");
    rig.plan({ steps: { "01-build.md": [{ needSecret: "SESSION_COOKIE" }, { needSecret: "SESSION_COOKIE", write: "## Summary\n\n- used it\n", echoEnv: "SESSION_COOKIE" }] } });
    const run = await rig.engine.dispatch("demo", { task: "late" });
    await rig.waitFor(run.id, (s) => s === "done");
    const calls = rig.calls();
    expect(calls.map((c) => c.step)).toEqual(["01-build.md", "01-build.md"]);
    expect(calls[0].secretEnv).toBeNull();
    expect(calls[1].resume).toBe(calls[0].session);
    expect(calls[1].secretEnv).toBe("sess_abcdef123456");
    expect(calls[1].prompt).toContain("`SESSION_COOKIE` is now available");
    expect(rig.requests.map((r) => [r.name, r.state])).toEqual([["SESSION_COOKIE", "granted"]]);
    const d = (await rig.engine.get(run.id))!;
    expect(d.secrets).toEqual([{ name: "SESSION_COOKIE", scope: "01-build.md", when: "mid-run" }]);
    expect(d.steps[0].summary).toEqual(["used it"]);
    const evs = await rig.engine.events(run.id);
    expect(evs.some((e) => e.kind === "secret" && e.text.includes("already granted"))).toBe(true);
    expect(JSON.stringify(evs)).not.toContain("sess_abcdef123456");
    // It never waited: nothing for a human to grant.
    expect(evs.some((e) => e.kind === "secret" && e.text.startsWith("waiting for secrets"))).toBe(false);
  }, 30_000);

  it("mid-run: a granted request whose secret is gone does not resume the turn", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("gone");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- built\n" }] } });
    const run = await rig.engine.dispatch("demo", { task: "gone" });
    // A request granted earlier for a secret since revoked: never in the env, and not usable now.
    rig.requests.push({ id: "req-old", name: "REVOKED_KEY", project: "demo", run: run.id, task: null, harness: "claude-code", why: "old", state: "granted", exists: false, created_at: "", resolved_at: null });
    await rig.waitFor(run.id, (s) => s === "done");
    expect(rig.calls().length).toBe(1);
    expect((await rig.engine.get(run.id))!.secrets).toEqual([]);
  }, 30_000);

  it("mid-run: a message answers a secret wait: the request closes and the same session resumes with it", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.grant("STAGING_SESSION", "sess_staging_123456");   // the project has another way in
    rig.addTask("answered");
    rig.plan({ steps: { "01-build.md": [
      { needSecret: "STAGING_PASSWORD" },
      { needSecret: "STAGING_SESSION" },   // told to use another secret, it asks for that one
      { needSecret: "STAGING_SESSION", write: "## Summary\n\n- signed in with the session\n", echoEnv: "STAGING_SESSION" },
    ] } });
    const run = await rig.engine.dispatch("demo", { task: "answered" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    const sent = await rig.engine.message(run.id, "Use STAGING_SESSION instead of the password.");
    expect(sent.state === "queued" || sent.state === "running").toBe(true);
    await rig.waitFor(run.id, (s) => s === "done");
    const calls = rig.calls();
    expect(calls.length).toBe(3);
    expect(calls[1].resume).toBe(calls[0].session);
    expect(calls[1].prompt).toContain("This run was waiting for `STAGING_PASSWORD`. It was not granted");
    expect(calls[1].prompt).toContain("Use STAGING_SESSION instead of the password.");
    expect(calls[1].prompt).not.toContain("Finish without");   // closing the request did not wake the run a second time
    expect(calls[2].resume).toBe(calls[0].session);
    expect(calls[2].secretEnv).toBe("sess_staging_123456");
    expect(rig.requests.map((r) => [r.name, r.state])).toEqual([["STAGING_PASSWORD", "denied"], ["STAGING_SESSION", "granted"]]);
    const evs = await rig.engine.events(run.id);
    expect(evs.some((e) => e.kind === "secret" && e.text.includes("no longer waiting for STAGING_PASSWORD"))).toBe(true);
    expect(JSON.stringify(evs)).not.toContain("sess_staging_123456");
  }, 30_000);

  it("a message to a run waiting for a preflight secret starts it without the secret; the first agent step gets the message", async () => {
    rig = makeRig({ settings: { secrets: ["NOPE_KEY"] }, steps: {
      "00-seed.md": STEP({ kind: "script", writes: "seed.md" }, "```sh\necho seeded\n```"),
      "01-build.md": STEP({ kind: "agent", writes: "build.md" }),
    } });
    rig.addTask("pre-answer");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- built without the key\n" }] } });
    const run = await rig.engine.dispatch("demo", { task: "pre-answer" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    await rig.engine.message(run.id, "NOPE_KEY is only for deploys; build without it.");
    await rig.waitFor(run.id, (s) => s === "done");
    const calls = rig.calls();
    expect(calls.map((c) => c.step)).toEqual(["01-build.md"]);
    expect(calls[0].resume).toBeNull();
    expect(calls[0].prompt).toContain("This run was waiting for `NOPE_KEY`. It was not granted");
    expect(calls[0].prompt).toContain("NOPE_KEY is only for deploys; build without it.");
    expect(rig.requests.map((r) => [r.name, r.state])).toEqual([["NOPE_KEY", "denied"]]);
    const d = (await rig.engine.get(run.id))!;
    expect(d.steps.find((x) => x.file === "00-seed.md")?.state).toBe("done");   // the steps before the message's step still ran
  }, 30_000);

  it("preflight with an agent adds the secrets it names", async () => {
    rig = makeRig({ settings: { preflight: "agent", secrets: ["DECLARED"] }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md", secrets: ["STEP_KEY"] }) } });
    rig.addTask("pf", { secrets: ["TASK_KEY"] });
    rig.plan({ preflight: [{ answer: "Secret: OPENAI_API_KEY — calls the model\nSecret: DECLARED — dup\nLater: VAULT_ONLY — read by staging" }] });
    rig.secretValues.set("DECLARED", "xxxx");
    const res = await rig.engine.preflight("demo", { task: "pf" });
    expect(res.secrets.map((x) => [x.name, x.source, x.status])).toEqual([
      ["DECLARED", "project", "ungranted"], ["STEP_KEY", "step", "missing"], ["TASK_KEY", "task", "missing"], ["OPENAI_API_KEY", "agent", "missing"],
    ]);
    expect(res.ready).toBe(false);
    const call = rig.calls()[0];
    expect(call.readOnly).toBe(true);
    expect(call.cwd).toBe(rig.repo);
  }, 30_000);

  it("preflight does not wait for a secret only a deployed environment reads", async () => {
    rig = makeRig({ settings: { preflight: "agent" }, steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("deploy");
    rig.plan({ preflight: [{ answer: "Later: CLOUDFLARE_EMAIL_API_TOKEN — read by the staging deployment from the vault" }], steps: { "01-build.md": [{ write: "## Summary\n\n- built\n" }] } });
    const run = await rig.engine.dispatch("demo", { task: "deploy" });
    await rig.waitFor(run.id, (s) => s === "done");
    expect(rig.requests).toEqual([]);
    const ev = await rig.engine.events(run.id);
    expect(ev.some((e) => e.kind === "secret" && e.text.includes("deploy-time secrets, not waited for") && e.text.includes("CLOUDFLARE_EMAIL_API_TOKEN"))).toBe(true);
  }, 30_000);
});

describe("engine: control", () => {
  it("cancel kills the harness, removes the worktree and puts the card back", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("long");
    rig.plan({ steps: { "01-build.md": [{ sleepMs: 20_000, write: "x" }] } });
    const run = await rig.engine.dispatch("demo", { task: "long" });
    await rig.waitFor(run.id, (s) => s === "running");
    while (rig.calls().length === 0) await Bun.sleep(20);
    const wt = (await rig.engine.get(run.id))!.worktree!;
    expect(existsSync(wt)).toBe(true);
    const t0 = Date.now();
    const out = await rig.engine.cancel(run.id);
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(out.state).toBe("cancelled");
    expect(existsSync(wt)).toBe(false);
    expect(rig.moves.at(-1)!.status).toBe("backlog");
    await rig.engine.idle();
    expect((await rig.engine.get(run.id))!.run.state).toBe("cancelled");
  }, 30_000);

  it("pause kills the turn; resume continues the same session", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("pause");
    rig.plan({ steps: { "01-build.md": [{ sleepMs: 20_000 }, { write: "## Summary\n\n- resumed\n" }] } });
    const run = await rig.engine.dispatch("demo", { task: "pause" });
    while (rig.calls().length === 0) await Bun.sleep(20);
    // wait until the session id reached run.md
    for (let i = 0; i < 200; i++) { const ev = await rig.engine.events(run.id); if (ev.some((e) => e.text.startsWith("session "))) break; await Bun.sleep(20); }
    await rig.engine.pause(run.id);
    await rig.engine.idle();
    expect((await rig.engine.get(run.id))!.run.state).toBe("paused");
    await rig.engine.resume(run.id);
    await rig.waitFor(run.id, (s) => s === "done");
    const calls = rig.calls();
    expect(calls.length).toBe(2);
    expect(calls[1].resume).toBe(calls[0].session);
  }, 30_000);

  /** Plays a pause/cancel that finished in the gap before the harness spawned (no proc to kill yet). */
  function stateFlipsAtSpawn(r: Rig, state: "paused" | "cancelled"): { spawned: number } {
    const seen = { spawned: 0 };
    const real = r.s.hosts.connect.bind(r.s.hosts);
    r.s.hosts.connect = async (name) => {
      const c = await real(name);
      return {
        ...c,
        spawn(argv, opts) {
          const id = opts?.env?.FACTORY_RUN_ID;
          if (id) {
            seen.spawned++;
            const f = join(r.home, "runs", "demo", id, "run.md");
            writeFileSync(f, readFileSync(f, "utf8").replace(/^state: running$/m, `state: ${state}`));
          }
          return c.spawn(argv, opts);
        },
      };
    };
    return seen;
  }

  for (const state of ["paused", "cancelled"] as const) {
    it(`a ${state === "paused" ? "pause" : "cancel"} that lands just before the spawn still stops the turn`, async () => {
      rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
      rig.addTask("gap");
      rig.plan({ steps: { "01-build.md": [{ sleepMs: 20_000, write: "## Summary\n\n- should never be written\n" }] } });
      const seen = stateFlipsAtSpawn(rig, state);
      const t0 = Date.now();
      const run = await rig.engine.dispatch("demo", { task: "gap" });
      await rig.engine.idle();
      expect(seen.spawned).toBe(1);
      expect(Date.now() - t0).toBeLessThan(8000);   // the 20 s turn was killed, not waited out
      const d = (await rig.engine.get(run.id))!;
      expect(d.run.state).toBe(state);
      expect(d.files.map((f) => f.name)).toEqual([]);
    }, 30_000);
  }

  it("runs at most two runs per project at once", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    for (const t of ["a", "b", "c"]) rig.addTask(t);
    rig.plan({ steps: { "01-build.md": [{ sleepMs: 1500, write: "## Summary\n\n- ok\n" }] } });
    const runs = [];
    for (const t of ["a", "b", "c"]) runs.push(await rig.engine.dispatch("demo", { task: t }));
    await Bun.sleep(300);
    const states = await Promise.all(runs.map(async (r) => (await rig!.engine.get(r.id))!.run.state));
    expect(states.filter((x) => x === "running").length).toBe(2);
    expect(states.filter((x) => x === "queued").length).toBe(1);
    for (const r of runs) await rig.waitFor(r.id, (s) => s === "done");
  }, 30_000);

  it("start() marks runs a crash left running as paused", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    rig.addTask("crash");
    rig.plan({ steps: { "01-build.md": [{ sleepMs: 20_000 }] } });
    const run = await rig.engine.dispatch("demo", { task: "crash" });
    while (rig.calls().length === 0) await Bun.sleep(20);
    // A second engine over the same home plays the restarted app.
    const { createEngine } = await import("../../server/engine/index.ts");
    const fresh = createEngine(rig.s);
    await fresh.start();
    const d = (await fresh.get(run.id))!;
    expect(d.run.state).toBe("paused");
    expect(d.run.note).toContain("app restart");
    const md = readFileSync(join(rig.home, "runs", "demo", run.id, "run.md"), "utf8");
    expect(md).toContain("pending:");
  }, 30_000);

  it("shutdown() pauses running runs, stops process groups, and never promotes queued runs", async () => {
    rig = makeRig({ steps: { "01-build.md": STEP({ kind: "agent", writes: "build.md" }) } });
    for (const t of ["s1", "s2", "s3"]) rig.addTask(t);
    rig.plan({ steps: { "01-build.md": [{ sleepMs: 20_000 }, { sleepMs: 20_000 }, { write: "## Summary\n\n- should not start\n" }] } });
    const r1 = await rig.engine.dispatch("demo", { task: "s1" });
    const r2 = await rig.engine.dispatch("demo", { task: "s2" });
    const r3 = await rig.engine.dispatch("demo", { task: "s3" });
    while (rig.calls().length < 2) await Bun.sleep(20);
    await rig.engine.shutdown();
    expect((await rig.engine.get(r1.id))!.run.state).toBe("paused");
    expect((await rig.engine.get(r2.id))!.run.state).toBe("paused");
    expect((await rig.engine.get(r3.id))!.run.state).toBe("queued");
    expect((await rig.engine.get(r1.id))!.run.note).toContain("app restart");
    expect(rig.calls().length).toBe(2);
    await rig.engine.idle();
  }, 30_000);

  it("scriptStep preserves failure excerpts scrolled past the last 200 lines", async () => {
    rig = makeRig({
      steps: {
        "01-build.md": STEP({ kind: "agent", writes: "build-{iteration}.md" }),
        "02-check.md": STEP(
          { kind: "script", writes: "check-{iteration}.md", on_fail: "01-build.md" },
          "```sh\necho 'FAIL [0.1s] backend test_that_broke'\necho 'panicked at src/foo.rs:12'\ni=0; while [ $i -lt 260 ]; do echo \"passing doctest line $i\"; i=$((i+1)); done\nexit 1\n```",
        ),
      },
    });
    rig.addTask("excerpts");
    rig.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- one\n", commit: "one.txt" }, { write: "## Summary\n\n- two\n" }] } });
    const run = await rig.engine.dispatch("demo", { task: "excerpts" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const check1 = await rig.engine.readOutput(run.id, "check-1.md");
    expect(check1).toContain("## Failure excerpts");
    expect(check1).toContain("FAIL [0.1s] backend test_that_broke");
    expect(check1).toContain("panicked at src/foo.rs:12");
  }, 30_000);
});

describe("review prompt", () => {
  it("carries the whole verify.md, guidance included, and the task's Done when", async () => {
    const { buildPrompt } = await import("../../server/engine/prompt.ts");
    const step = { file: "04-review.md", name: "review", kind: "agent", role: "reviewer", runner: "inherit", writes: "review-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: "03-build.md", skills: ["factory-verification"], secrets: [], when: "always", body: "Review it." } as const;
    const text = buildPrompt({
      step: { ...step, verdict: [...step.verdict], skills: [...step.skills], secrets: [] }, runId: "r", project: "p", kind: "task", iteration: 1, maxIterations: 4,
      worktree: "/w", baseBranch: "origin/main", outDir: "/w/.factory/run", writes: "review-1.md", taskText: "t",
      checklist: ["Security (when …): no blocking findings", "Ship it"],
      verifyText: "# Done when\n\n- [ ] Security (when …): no blocking findings\n  - access checks on every new route\n",
      doneWhen: ["Ship it"], earlier: [], skills: [],
    });
    expect(text).toContain("  - access checks on every new route");
    expect(text).toContain("<verify-md>");
    expect(text).toContain("- [ ] Ship it");
  });
});
