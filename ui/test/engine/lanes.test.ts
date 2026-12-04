import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { laneFile, laneFilePattern, laneTouched, planLanes, sectionBody, type Lane } from "../../server/engine/lanes.ts";
import { buildPrompt } from "../../server/engine/prompt.ts";
import { makeRig, type Rig, STEP } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  if (rig) {
    for (const r of await rig.engine.list({ active: true })) await rig.engine.cancel(r.id).catch(() => {});
    await rig.engine.idle();
    rig.cleanup();
    rig = null;
  }
});

const VERIFY = `# Done when

Judge each item with evidence.

## Gates

- [ ] Checks pass

## Code

- [ ] Correctness: no blocking findings
  - logic errors, edge cases
- [ ] Tests cover the change

## Security

- [ ] Authz on every new entry point
`;

const lanesOf = (text: string, done: string[] = []) => {
  const p = planLanes(text, done);
  if (!p || "error" in p) throw new Error(`no lanes: ${JSON.stringify(p)}`);
  return p.lanes;
};
const errorOf = (text: string) => {
  const p = planLanes(text, []);
  if (!p || !("error" in p)) throw new Error(`expected an error, got ${JSON.stringify(p)}`);
  return p.error;
};
const CHECKS = (items: [string, boolean][]) => `## Checks\n\n${items.map(([t, ok]) => `- [${ok ? "x" : " "}] ${t} — ${ok ? "seen it" : "not yet"}`).join("\n")}`;

describe("planLanes", () => {
  it("makes one lane per `##` section with items; preamble and guidance go with each lane", () => {
    const lanes = lanesOf(VERIFY);
    expect(lanes.map((l) => [l.key, l.title, l.items])).toEqual([
      ["gates", "Gates", ["Checks pass"]],
      ["code", "Code", ["Correctness: no blocking findings", "Tests cover the change"]],
      ["security", "Security", ["Authz on every new entry point"]],
    ]);
    expect(lanes[1].text).toContain("Judge each item with evidence.");
    expect(lanes[1].text).toContain("- logic errors, edge cases");
    expect(lanes[1].text).not.toContain("Authz");
    expect(lanes.every((l) => l.runner === null && l.paths.length === 0 && !l.doneWhen)).toBe(true);
  });

  it("is one review (null) without at least two sections that hold items, unless reviews: is set", () => {
    expect(planLanes(null, [])).toBeNull();
    expect(planLanes("- [ ] A\n- [ ] B\n", ["Ship it"])).toBeNull();
    expect(planLanes("# Done when\n\n## Gates\n\n- [ ] A\n\n## Notes\n\nNo items here.\n", [])).toBeNull();
    const one = lanesOf("---\nreviews:\n  gates: {runner: codex/default/high}\n---\n## Gates\n\n- [ ] A\n");
    expect(one.map((l) => l.key)).toEqual(["gates"]);
    expect(one[0].runner).toEqual({ harness: "codex", model: "default", effort: "high" });
  });

  it("adds the task's Done when as its own lane, and items above the first section as a General lane", () => {
    const lanes = lanesOf(`- [ ] Top item\n\n${VERIFY}`, ["Users can log in", "Docs updated"]);
    expect(lanes.map((l) => l.key)).toEqual(["general", "gates", "code", "security", "done-when"]);
    expect(lanes[0].items).toEqual(["Top item"]);
    expect(lanes.at(-1)!.items).toEqual(["Users can log in", "Docs updated"]);
    expect(lanes.at(-1)!.doneWhen).toBe(true);
  });

  it("keys lanes by heading slug and keeps duplicate headings apart", () => {
    const lanes = lanesOf("## API & `UI` review\n\n- [ ] A\n\n## API & UI review\n\n- [ ] B\n");
    expect(lanes.map((l) => l.key)).toEqual(["api-ui-review", "api-ui-review-2"]);
  });

  it("reads runner and paths per lane from the front matter", () => {
    const lanes = lanesOf(`---\nreviews:\n  security: { runner: codex/gpt-5.5/xhigh, paths: ["src/auth/**", "./db/*.sql"] }\n  code: { runner: inherit }\n---\n${VERIFY}`);
    const sec = lanes.find((l) => l.key === "security")!;
    expect(sec.runner).toEqual({ harness: "codex", model: "gpt-5.5", effort: "xhigh" });
    expect(sec.paths).toEqual(["src/auth/**", "db/*.sql"]);
    expect(lanes.find((l) => l.key === "code")!.runner).toBeNull();
  });

  it("names what is wrong with a broken reviews: setting", () => {
    expect(errorOf(`---\nreviews:\n  secruity: {runner: codex/default/high}\n---\n${VERIFY}`)).toContain("`reviews.secruity` in .factory/verify.md names no lane; the lanes are gates, code, security");
    expect(errorOf(`---\nreviews:\n  code: {runner: gpt/whatever}\n---\n${VERIFY}`)).toContain("not harness/model/effort");
    expect(errorOf(`---\nreviews:\n  code: {model: opus}\n---\n${VERIFY}`)).toContain("`reviews.code.model`");
    expect(errorOf(`---\nreviews:\n  code: {paths: []}\n---\n${VERIFY}`)).toContain("glob patterns");
    expect(errorOf(`---\nreviews: [code]\n---\n${VERIFY}`)).toContain("must map lane names");
  });

  it("matches paths, names lane files and finds lane sections", () => {
    const lane = { paths: ["src/auth/**", "**/*.sql"] } as Lane;
    expect(laneTouched(lane, ["README.md", "src/auth/login.ts"])).toBe(true);
    expect(laneTouched(lane, ["db/migrations/001.sql"])).toBe(true);
    expect(laneTouched(lane, ["README.md", "src/ui/app.tsx"])).toBe(false);
    expect(laneTouched({ paths: [] as string[] } as Lane, [])).toBe(true);
    expect(laneFile("review-2.md", "security")).toBe("review-2-security.md");
    const re = laneFilePattern("review-{iteration}.md");
    expect(re.test("review-12-security.md")).toBe(true);
    expect(re.test("review-12.md")).toBe(false);
    expect(re.test("review-1-security.invalid.md")).toBe(false);
    expect(sectionBody("## Notes for the builder\n\n### a\n\nfix x\n\n## Other\n\nno", "Notes for the builder")).toBe("### a\n\nfix x");
  });

  it("a lane's prompt lists only its own items and names the other lanes", () => {
    const lanes = lanesOf(VERIFY);
    const text = buildPrompt({
      step: { file: "03-review.md", name: "review", kind: "agent", role: "reviewer", runner: "inherit", writes: "review-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: null, skills: [], secrets: [], when: "always", body: "Review." },
      runId: "r", project: "p", kind: "task", iteration: 1, maxIterations: 3, worktree: "/wt", baseBranch: "main", outDir: "/wt/.factory/run",
      writes: "review-1-code.md", taskText: "# T", checklist: lanes[1].items, verifyText: lanes[1].text, earlier: [], skills: [],
      lane: { title: "Code", index: 2, total: 3, others: ["Gates", "Security"] },
    });
    expect(text).toContain("Review lane: **Code** (2 of 3). Other fresh sessions review the other lanes (Gates, Security)");
    expect(text).toContain("Write: /wt/.factory/run/review-1-code.md");
    expect(text).toContain("- [ ] Correctness: no blocking findings\n- [ ] Tests cover the change\n");
    expect(text).not.toContain("Authz");
  });
});

const REVIEW_STEPS = {
  "01-build.md": STEP({ kind: "agent", role: "builder", writes: "build-{iteration}.md" }),
  "02-review.md": STEP({ kind: "agent", role: "reviewer", writes: "review-{iteration}.md", verdict: ["PASS", "FAIL"], on_fail: "01-build.md", skill: "factory-verification" }),
  "03-approve.md": STEP({ kind: "human", role: "approver" }, "Approve it."),
};
const BUILD = { write: "## Summary\n\n- built\n", commit: "feature.txt" };
const GATES_OK = { verdict: "PASS", extra: CHECKS([["Checks pass", true]]) };
const SEC_OK = { verdict: "PASS", extra: CHECKS([["Authz on every new entry point", true]]) };
const codeLane = (ok: boolean, wait = 0) => ({
  sleepMs: wait, verdict: ok ? "PASS" : "FAIL",
  extra: `${CHECKS([["Correctness: no blocking findings", ok], ["Tests cover the change", true]])}\n\n## Notes for the builder\n\n${ok ? "- nit: naming" : "- src/a.ts:3 — off by one → use <="}`,
});

const SHOT = (name: string) => `mkdir -p "$FACTORY_SCREENSHOT_DIR" && printf '\\211PNG\\r\\n\\032\\n%s' "$FACTORY_REVIEW_LANE" > "$FACTORY_SCREENSHOT_DIR/${name}"`;

describe("engine: review lanes", () => {
  it("keeps each lane's screenshots apart, per iteration, as run evidence", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("lane-shots");
    rig.plan({ steps: {
      "01-build.md": [BUILD, { write: "## Summary\n\n- fixed\n", commit: "fix.txt" }],
      "02-review.md#gates": [{ ...GATES_OK, sh: SHOT("home-1280.png") }],
      "02-review.md#code": [{ ...codeLane(false), sh: SHOT("home-1280.png") }, { ...codeLane(true), sh: SHOT("home-390.png") }],
      "02-review.md#security": [SEC_OK],
    } });
    const run = await rig.engine.dispatch("demo", { task: "lane-shots" });
    await rig.waitFor(run.id, (s) => s === "needs-you");

    const dirs = rig.calls().filter((c) => c.step.startsWith("02-review.md#")).map((c) => `${c.step} ${c.env.FACTORY_SCREENSHOT_DIR.replace(/^.*\/\.factory\/run\//, "")}`);
    expect(dirs.sort()).toEqual([
      "02-review.md#code screenshots/review-1-code", "02-review.md#code screenshots/review-2-code",
      "02-review.md#gates screenshots/review-1-gates", "02-review.md#gates screenshots/review-2-gates",
      "02-review.md#security screenshots/review-1-security", "02-review.md#security screenshots/review-2-security",
    ]);
    const d = (await rig.engine.get(run.id))!;
    // The same file name from two lanes, and from two iterations, stays apart; a lane that saved none keeps none.
    expect(d.screenshots.map((x) => `${x.output}/${x.name}`)).toEqual([
      "review-1-code.md/home-1280.png", "review-1-gates.md/home-1280.png",
      "review-2-code.md/home-390.png", "review-2-gates.md/home-1280.png",
    ]);
    const code = await rig.engine.readScreenshot(run.id, "review-1-code.md", "home-1280.png");
    expect(code.type).toBe("image/png");
    expect(new TextDecoder().decode(code.bytes.slice(8))).toBe("code");
  }, 60_000);

  it("runs one fresh session per lane at once, merges them, and loops the builder on any failing lane", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("lanes");
    rig.plan({ steps: {
      "01-build.md": [BUILD, { write: "## Summary\n\n- fixed\n", commit: "fix.txt" }],
      "02-review.md#gates": [{ ...GATES_OK, sleepMs: 400 }],
      "02-review.md#code": [codeLane(false, 400), codeLane(true)],
      "02-review.md#security": [{ ...SEC_OK, sleepMs: 400 }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "lanes" });
    await rig.waitFor(run.id, (s) => s === "needs-you");

    const calls = rig.calls();
    expect(calls.map((c) => c.step).sort()).toEqual([
      "01-build.md", "01-build.md",
      "02-review.md#code", "02-review.md#code", "02-review.md#gates", "02-review.md#gates", "02-review.md#security", "02-review.md#security",
    ]);
    // In parallel: every lane started before any lane had a verdict.
    const ev = await rig.engine.events(run.id);
    const firstVerdict = ev.findIndex((e) => e.kind === "verdict" && e.step?.startsWith("02-review.md#"));
    const starts = ev.filter((e) => e.kind === "step" && e.step?.startsWith("02-review.md#") && e.text.includes("starting"));
    expect(starts.slice(0, 3).every((e) => ev.indexOf(e) < firstVerdict)).toBe(true);

    // Each lane only sees its own items, and its own output file.
    const code1 = calls.find((c) => c.step === "02-review.md#code")!;
    expect(code1.prompt).toContain("Review lane: **Code** (2 of 3)");
    expect(code1.prompt).toMatch(/Write: .*\/review-1-code\.md/);
    expect(code1.prompt).not.toContain("- [ ] Authz");

    // Iteration 1 merged: one failing lane fails the review; the builder gets the merged file only.
    const review1 = await rig.engine.readOutput(run.id, "review-1.md");
    expect(review1).toContain("Verdict: FAIL");
    expect(review1).toContain("- Code: FAIL (1/2) — review-1-code.md");
    expect(review1).toContain("- [ ] Correctness: no blocking findings — not yet");
    expect(review1).toContain("- [x] Authz on every new entry point — seen it");
    expect(review1).toContain("### Code (review-1-code.md)\n\n- src/a.ts:3 — off by one → use <=");
    const build2 = calls.filter((c) => c.step === "01-build.md")[1];
    expect(build2.prompt).toMatch(/review-1\.md/);
    expect(build2.prompt).not.toMatch(/review-1-code\.md/);
    // ...and the worktree has the merged file, where the builder reads it.
    const d = (await rig.engine.get(run.id))!;
    expect(existsSync(join(d.worktree!, ".factory", "run", "review-1.md"))).toBe(true);

    // Iteration 2 passes: every lane ran again on the new code.
    expect(d.run.waiting_on).toEqual({ human: "approve" });
    expect(d.run.checks).toEqual({ passed: 4, total: 4 });
    expect(d.iterations).toEqual([{ n: 1, passed: 3, total: 4 }, { n: 2, passed: 4, total: 4 }]);
    const row = d.steps.find((x) => x.file === "02-review.md")!;
    expect(row.verdict).toBe("PASS");
    expect(row.lanes!.map((l) => [l.key, l.state, l.verdict, l.passed, l.total, l.output])).toEqual([
      ["gates", "done", "PASS", 1, 1, "review-2-gates.md"],
      ["code", "done", "PASS", 2, 2, "review-2-code.md"],
      ["security", "done", "PASS", 1, 1, "review-2-security.md"],
    ]);
    expect(d.checklist.map((c) => c.state)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(ev.some((e) => e.kind === "verdict" && e.text === "02-review.md#code: FAIL")).toBe(true);
  }, 60_000);

  it("a lane that passes with an unticked or missing item is a FAIL", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY, settings: { max_iterations: 1 } });
    rig.addTask("strict");
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK],
      "02-review.md#code": [{ verdict: "PASS", extra: CHECKS([["Correctness: no blocking findings", true]]) }],
      "02-review.md#security": [{ verdict: "PASS", extra: CHECKS([["Authz on every new entry point", false]]) }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "strict" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.note).toContain("out of iterations");
    const lanes = d.steps.find((x) => x.file === "02-review.md")!.lanes!;
    expect(lanes.map((l) => [l.key, l.verdict, l.note])).toEqual([
      ["gates", "PASS", null],
      ["code", "FAIL", "1 of 2 items reviewed; a lane must check every item"],
      ["security", "FAIL", "1 item(s) not ticked"],
    ]);
    expect(await rig.engine.readOutput(run.id, "review-1.md")).toContain("### Code (review-1-code.md)\n\n- 1 of 2 items reviewed");
  }, 30_000);

  it("skips a lane whose paths the diff doesn't touch, and runs a lane on its own runner", async () => {
    const verify = `---\nreviews:\n  security: { paths: ["src/auth/**"] }\n  code: { runner: codex/gpt-5.5/xhigh }\n---\n${VERIFY}`;
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: verify });
    rig.addTask("paths");
    rig.plan({ steps: { "01-build.md": [BUILD], "02-review.md#gates": [GATES_OK], "02-review.md#code": [codeLane(true)] } });
    const run = await rig.engine.dispatch("demo", { task: "paths" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    expect(rig.calls().map((c) => c.step)).not.toContain("02-review.md#security");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.waiting_on).toEqual({ human: "approve" });
    const sec = d.steps.find((x) => x.file === "02-review.md")!.lanes!.find((l) => l.key === "security")!;
    expect([sec.state, sec.verdict, sec.note]).toEqual(["skipped", "PASS", "n/a: no changed file matches src/auth/**"]);
    expect(await rig.engine.readOutput(run.id, "review-1.md")).toContain("- [x] Authz on every new entry point — n/a: no changed file matches src/auth/**");
    const ev = await rig.engine.events(run.id);
    expect(ev.some((e) => e.text === "02-review.md#code: starting codex/gpt-5.5/xhigh")).toBe(true);
    expect(ev.some((e) => e.text === "02-review.md#gates: starting claude-code/opus/high")).toBe(true);
  }, 30_000);

  it("reviews a goal's Done when in a lane of its own", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("goal", { kind: "goal", doneWhen: ["Users can log in"] });
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK], "02-review.md#code": [codeLane(true)], "02-review.md#security": [SEC_OK],
      "02-review.md#done-when": [{ verdict: "PASS", extra: CHECKS([["Users can log in", true]]) }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "goal" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const call = rig.calls().find((c) => c.step === "02-review.md#done-when")!;
    expect(call.prompt).toContain("Review lane: **Done when** (4 of 4)");
    expect(call.prompt).toContain("- [ ] Users can log in");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.checks).toEqual({ passed: 5, total: 5 });
    expect(d.run.waiting_on).toEqual({ human: "approve" });
  }, 30_000);

  it("a broken reviews: setting needs you before any lane starts", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: `---\nreviews:\n  secruity: { paths: [src] }\n---\n${VERIFY}` });
    rig.addTask("broken");
    rig.plan({ steps: { "01-build.md": [BUILD] } });
    const run = await rig.engine.dispatch("demo", { task: "broken" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    expect((await rig.engine.get(run.id))!.run.note).toContain("`reviews.secruity` in .factory/verify.md names no lane");
    expect(rig.calls().map((c) => c.step)).toEqual(["01-build.md"]);
  }, 30_000);

  it("pause stops every lane; resume keeps the finished ones and resumes the others' sessions", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("pause");
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK],
      "02-review.md#code": [{ sleepMs: 10_000 }, codeLane(true)],
      "02-review.md#security": [{ sleepMs: 10_000 }, SEC_OK],
    } });
    const run = await rig.engine.dispatch("demo", { task: "pause" });
    const r = rig;
    for (;;) {
      const ev = await r.engine.events(run.id);
      const lanes = (await r.engine.get(run.id))!.steps.find((x) => x.file === "02-review.md")?.lanes ?? [];
      if (ev.some((e) => e.text === "02-review.md#gates: PASS") && r.calls().filter((c) => c.step.startsWith("02-review.md#")).length === 3 && (await r.engine.get(run.id))!.run.state === "running" && lanes.length) break;
      await Bun.sleep(25);
    }
    await Bun.sleep(300);   // the sleeping lanes have printed their session
    await rig.engine.pause(run.id);
    await rig.waitFor(run.id, (s) => s === "paused");
    await rig.engine.idle();
    const paused = (await rig.engine.get(run.id))!.steps.find((x) => x.file === "02-review.md")!.lanes!;
    expect(paused.map((l) => [l.key, l.state])).toEqual([["gates", "done"], ["code", "waiting"], ["security", "waiting"]]);

    await rig.engine.resume(run.id);
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const calls = rig.calls();
    expect(calls.filter((c) => c.step === "02-review.md#gates").length).toBe(1);
    for (const lane of ["code", "security"]) {
      const cs = calls.filter((c) => c.step === `02-review.md#${lane}`);
      expect(cs.length).toBe(2);
      expect(cs[1].resume).toBe(cs[0].session);
    }
    expect((await rig.engine.get(run.id))!.run.waiting_on).toEqual({ human: "approve" });
  }, 60_000);

  it("a lane that needs a secret waits for it; the other lanes' verdicts are kept", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("secret");
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK], "02-review.md#code": [codeLane(true)],
      "02-review.md#security": [{ needSecret: "SCANNER_TOKEN" }, SEC_OK],
    } });
    const run = await rig.engine.dispatch("demo", { task: "secret" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    const req = rig.requests.find((x) => x.name === "SCANNER_TOKEN")!;
    await rig.s.secrets.grant(req.id, { value: "scan-123456", grants: ["demo"] });
    await rig.engine.onSecretsChanged();
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const calls = rig.calls();
    expect(calls.filter((c) => c.step === "02-review.md#gates").length).toBe(1);
    expect(calls.filter((c) => c.step === "02-review.md#code").length).toBe(1);
    const sec = calls.filter((c) => c.step === "02-review.md#security");
    expect(sec.length).toBe(2);
    expect(sec[1].resume).toBe(sec[0].session);
    expect(sec[1].prompt).toContain("`SCANNER_TOKEN` is now available");
    expect((await rig.engine.get(run.id))!.run.waiting_on).toEqual({ human: "approve" });
  }, 30_000);

  it("a lane that needs a secret the project already has resumes at once; the other lanes' verdicts are kept", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.grant("SCANNER_TOKEN", "scan-654321");
    rig.addTask("late-secret");
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK], "02-review.md#code": [codeLane(true)],
      "02-review.md#security": [{ needSecret: "SCANNER_TOKEN" }, { ...SEC_OK, needSecret: "SCANNER_TOKEN" }],
    } });
    const run = await rig.engine.dispatch("demo", { task: "late-secret" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const calls = rig.calls();
    expect(calls.filter((c) => c.step === "02-review.md#gates").length).toBe(1);
    expect(calls.filter((c) => c.step === "02-review.md#code").length).toBe(1);
    const sec = calls.filter((c) => c.step === "02-review.md#security");
    expect(sec.length).toBe(2);
    expect(sec[0].secretEnv).toBeNull();
    expect(sec[1].resume).toBe(sec[0].session);
    expect(sec[1].secretEnv).toBe("scan-654321");
    expect(sec[1].prompt).toContain("`SCANNER_TOKEN` is now available");
    expect((await rig.engine.get(run.id))!.run.waiting_on).toEqual({ human: "approve" });
  }, 30_000);

  it("a lane that wrote a provisional review, then asked for a secret, is resumed on grant; its first verdict is not final", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("provisional");
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK], "02-review.md#code": [codeLane(true)],
      "02-review.md#security": [{ needSecret: "SCANNER_TOKEN", writeFirst: true, verdict: "FAIL", extra: CHECKS([["Authz on every new entry point", false]]) }, SEC_OK],
    } });
    const run = await rig.engine.dispatch("demo", { task: "provisional" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    const lane = (await rig.engine.get(run.id))!.steps.find((x) => x.file === "02-review.md")!.lanes!.find((l) => l.key === "security")!;
    expect([lane.state, lane.verdict]).toEqual(["waiting", null]);
    const req = rig.requests.find((x) => x.name === "SCANNER_TOKEN")!;
    await rig.s.secrets.grant(req.id, { value: "scan-777777", grants: ["demo"] });
    await rig.engine.onSecretsChanged();
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const calls = rig.calls();
    expect(calls.filter((c) => c.step === "01-build.md").length).toBe(1);   // no FAIL loop back to the builder
    const sec = calls.filter((c) => c.step === "02-review.md#security");
    expect(sec.length).toBe(2);
    expect(sec[1].resume).toBe(sec[0].session);
    expect(sec[1].prompt).toContain("`SCANNER_TOKEN` is now available");
    expect((await rig.engine.get(run.id))!.run.waiting_on).toEqual({ human: "approve" });
  }, 30_000);

  it("a message to a review waiting for a lane's secret resumes that lane with the message; the other lanes are kept", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("lane-answer");
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK], "02-review.md#code": [codeLane(true)],
      "02-review.md#security": [{ needSecret: "SCANNER_PASSWORD", writeFirst: true, verdict: "FAIL", extra: CHECKS([["Authz on every new entry point", false]]) }, SEC_OK],
    } });
    const run = await rig.engine.dispatch("demo", { task: "lane-answer" });
    await rig.waitFor(run.id, (s) => s === "waiting-secrets");
    await rig.engine.message(run.id, "Skip the scanner; read the authz middleware instead.");
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const calls = rig.calls();
    expect(calls.filter((c) => c.step === "02-review.md#gates").length).toBe(1);
    expect(calls.filter((c) => c.step === "02-review.md#code").length).toBe(1);
    const sec = calls.filter((c) => c.step === "02-review.md#security");
    expect(sec.length).toBe(2);
    expect(sec[1].resume).toBe(sec[0].session);
    expect(sec[1].prompt).toContain("This run was waiting for `SCANNER_PASSWORD`. It was not granted");
    expect(sec[1].prompt).toContain("Skip the scanner; read the authz middleware instead.");
    expect(rig.requests.map((r) => [r.name, r.state])).toEqual([["SCANNER_PASSWORD", "denied"]]);
    expect((await rig.engine.get(run.id))!.run.waiting_on).toEqual({ human: "approve" });
  }, 30_000);

  it("reviews every lane again when the builder committed since, even within the same iteration", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY, settings: { max_iterations: 1 } });
    rig.addTask("stale");
    rig.plan({ steps: {
      "01-build.md": [BUILD, { write: "## Summary\n\n- fixed the off by one\n", commit: "fix.txt" }],
      "02-review.md#gates": [GATES_OK], "02-review.md#code": [codeLane(false), codeLane(true)], "02-review.md#security": [SEC_OK],
    } });
    const run = await rig.engine.dispatch("demo", { task: "stale" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    expect((await rig.engine.get(run.id))!.run.note).toContain("out of iterations (1/1)");
    // The message sends the builder back at the same iteration; it commits a fix.
    await rig.engine.message(run.id, "Fix the off by one.");
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const d = (await rig.engine.get(run.id))!;
    expect(d.run.waiting_on).toEqual({ human: "approve" });
    expect(d.run.iteration).toBe(1);
    const calls = rig.calls();
    for (const lane of ["gates", "code", "security"]) {
      const cs = calls.filter((c) => c.step === `02-review.md#${lane}`);
      expect(cs.length).toBe(2);
      expect(cs[1].resume).toBeNull();
    }
    const ev = await rig.engine.events(run.id);
    expect(ev.some((e) => e.text.includes("HEAD moved since the last review of iteration 1"))).toBe(true);
  }, 60_000);

  it("retries a lane that wrote nothing, once, without re-running the others", async () => {
    rig = makeRig({ steps: REVIEW_STEPS, verifyText: VERIFY });
    rig.addTask("retry");
    rig.plan({ steps: {
      "01-build.md": [BUILD],
      "02-review.md#gates": [GATES_OK], "02-review.md#code": [{}, codeLane(true)], "02-review.md#security": [SEC_OK],
    } });
    const run = await rig.engine.dispatch("demo", { task: "retry" });
    await rig.waitFor(run.id, (s) => s === "needs-you");
    const steps = rig.calls().map((c) => c.step);
    expect(steps.filter((x) => x === "02-review.md#code").length).toBe(2);
    expect(steps.filter((x) => x === "02-review.md#gates").length).toBe(1);
    expect((await rig.engine.get(run.id))!.run.waiting_on).toEqual({ human: "approve" });
    const runMd = readFileSync(join(rig.home, "runs", "demo", run.id, "run.md"), "utf8");
    expect(runMd).toContain("02-review.md#code did not write review-1-code.md; trying again");
  }, 30_000);
});
