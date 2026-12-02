// The scheduler against real projects/tasks on temp repos, a fake engine and a fake clock.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchRequest, RunSummary } from "../../src/shared/model.ts";
import { parseMd } from "../../server/core/md.ts";
import type { SchedulerService } from "../../server/core/services.ts";
import { createScheduler } from "../../server/projects/index.ts";
import { makeRepo, run, setup, type Harness } from "./helpers.ts";

let h: Harness;
let repo: string;
let clock: Date;
let sched: SchedulerService;
let dispatched: { project: string; req: DispatchRequest }[];
let dispatchImpl: (project: string, req: DispatchRequest) => Promise<RunSummary>;
let logs: string[];

const at = (h: number, m: number, d = 1) => new Date(2026, 11, d, h, m, 0);
const file = (slug: string) => join(repo, ".factory", "backlog", `${slug}.md`);
const fm = (slug: string) => parseMd(readFileSync(file(slug), "utf8")).data;
const card = (slug: string, fields: string) => writeFileSync(file(slug), `---\ntitle: ${slug}\nstatus: backlog\n${fields}---\nBody.\n`);
const since = at(9, 0).toISOString();
const every5 = (extra = "") => `schedule: "*/5 * * * *"\nschedule_enabled: true\nschedule_since: ${since}\n${extra}`;

beforeEach(async () => {
  h = setup();
  repo = makeRepo(h.root, "p");
  await h.projects.onboard({ host: "local", path: repo });
  mkdirSync(join(repo, ".factory", "backlog"), { recursive: true });
  clock = at(9, 0);
  dispatched = [];
  logs = [];
  let n = 0;
  dispatchImpl = async (project, req) => {
    const r = run({ id: `r${++n}`, project, task: req.task, state: "running" });
    h.runs.push(r);
    return r;
  };
  h.s.engine.dispatch = async (project, req) => { dispatched.push({ project, req }); return dispatchImpl(project, req); };
  sched = createScheduler(h.s, { now: () => clock, log: (m) => logs.push(m) });
});
afterEach(() => { sched.stop(); h.cleanup(); });

const finishAll = () => { for (const r of h.runs) r.state = "done"; };

describe("scheduler tick", () => {
  it("dispatches a due card once per due time, then again at the next one", async () => {
    card("audit", every5());
    await sched.tick();
    expect(dispatched).toEqual([]);              // 09:00 is the baseline; first due is 09:05
    clock = at(9, 5);
    await sched.tick();
    expect(dispatched).toEqual([{ project: "p", req: { task: "audit" } }]);
    expect(fm("audit")).toMatchObject({ schedule_last_at: at(9, 5).toISOString(), schedule_last: "dispatched r1" });
    await sched.tick();
    clock = at(9, 7);
    finishAll();
    await sched.tick();
    expect(dispatched).toHaveLength(1);
    clock = at(9, 10);
    await sched.tick();
    expect(dispatched).toHaveLength(2);
    expect(fm("audit").schedule_last).toBe("dispatched r2");
  });

  it("never dispatches a disabled, unscheduled, invalid or broken card", async () => {
    card("off", `schedule: "*/5 * * * *"\nschedule_enabled: false\nschedule_since: ${since}\n`);
    card("missing-flag", `schedule: "*/5 * * * *"\nschedule_since: ${since}\n`);
    card("none", "");
    card("invalid", `schedule: "*/5 * 32 * *"\nschedule_enabled: true\nschedule_since: ${since}\n`);
    writeFileSync(file("broken"), `---\ntitle: [oops\nschedule: "* * * * *"\nschedule_enabled: true\n---\n`);
    clock = at(12, 0);
    await sched.tick();
    expect(dispatched).toEqual([]);
    expect(fm("off").schedule_last_at).toBeUndefined();
    expect(fm("invalid").schedule_last_at).toBeUndefined();
  });

  it("skips while the card has an active run", async () => {
    card("audit", every5());
    h.runs.push(run({ id: "live", project: "p", task: "audit", state: "needs-you" }));
    clock = at(9, 5);
    await sched.tick();
    expect(dispatched).toEqual([]);
    expect(fm("audit")).toMatchObject({ schedule_last_at: at(9, 5).toISOString(), schedule_last: "skipped: run live still active" });
  });

  it("records a failed dispatch and goes on with the other cards", async () => {
    card("a-fails", every5());
    card("b-works", every5());
    dispatchImpl = async (project, req) => {
      if (req.task === "a-fails") throw new Error("preflight:\n  GITHUB_TOKEN missing");
      return run({ id: "ok1", project, task: req.task });
    };
    clock = at(9, 5);
    await sched.tick();
    expect(dispatched.map((d) => d.req.task)).toEqual(["a-fails", "b-works"]);
    expect(fm("a-fails").schedule_last).toBe("failed: preflight: GITHUB_TOKEN missing");
    expect(fm("b-works").schedule_last).toBe("dispatched ok1");
    expect(logs.some((l) => l.includes("a-fails"))).toBe(true);
    // A due time fires once even when it failed.
    await sched.tick();
    expect(dispatched).toHaveLength(2);
  });

  it("fires once after downtime and counts the next due time from that firing", async () => {
    card("audit", every5());
    clock = at(15, 32);
    await sched.tick();
    await sched.tick();
    expect(dispatched).toHaveLength(1);
    expect(fm("audit").schedule_last_at).toBe(at(15, 32).toISOString());
    finishAll();
    clock = at(15, 34);
    await sched.tick();
    expect(dispatched).toHaveLength(1);
    clock = at(15, 35);
    await sched.tick();
    expect(dispatched).toHaveLength(2);
  });

  it("a hand-written schedule without a baseline starts counting from the first tick", async () => {
    card("hand", `schedule: "*/5 * * * *"\nschedule_enabled: true\n`);
    clock = at(9, 3);
    await sched.tick();
    expect(dispatched).toEqual([]);
    expect(fm("hand").schedule_since).toBe(at(9, 3).toISOString());
    clock = at(9, 5);
    await sched.tick();
    expect(dispatched).toHaveLength(1);
  });

  it("a null or garbage baseline is restamped instead of never firing", async () => {
    card("nul", `schedule: "*/5 * * * *"\nschedule_enabled: true\nschedule_since: null\n`);
    card("junk", `schedule: "*/5 * * * *"\nschedule_enabled: true\nschedule_since: soon\n`);
    clock = at(9, 3);
    await sched.tick();
    expect([fm("nul").schedule_since, fm("junk").schedule_since]).toEqual([at(9, 3).toISOString(), at(9, 3).toISOString()]);
    clock = at(9, 5);
    await sched.tick();
    expect(dispatched.map((d) => d.req.task).sort()).toEqual(["junk", "nul"]);
  });

  it("an unreachable or broken project does not stop the tick", async () => {
    mkdirSync(h.s.paths.projects, { recursive: true });
    writeFileSync(join(h.s.paths.projects, "away.md"), "---\nname: away\nhost: devbox\npath: /srv/away\n---\n");
    writeFileSync(join(h.s.paths.projects, "nopath.md"), "---\nname: nopath\n---\n");
    card("audit", every5());
    clock = at(9, 5);
    await sched.tick();
    expect(dispatched.map((d) => d.project)).toEqual(["p"]);
    expect(logs.some((l) => l.startsWith("away:"))).toBe(true);
  });

  it("an engine that can't list runs skips the project instead of dispatching blind", async () => {
    card("audit", every5());
    h.engineThrows.on = true;
    clock = at(9, 5);
    await sched.tick();
    expect(dispatched).toEqual([]);
    expect(fm("audit").schedule_last_at).toBeUndefined();
    expect(logs.some((l) => l.includes("engine down"))).toBe(true);
  });

  it("ticks never overlap", async () => {
    card("audit", every5());
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const base = dispatchImpl;
    dispatchImpl = async (p, req) => { await gate; return base(p, req); };
    clock = at(9, 5);
    const first = sched.tick();
    await new Promise((r) => setTimeout(r, 50));
    await sched.tick();                     // returns at once: a tick is running
    release();
    await first;
    expect(dispatched).toHaveLength(1);
  });

  it("start() runs ticks on its timer and stop() ends them", async () => {
    card("audit", every5());
    clock = at(9, 5);
    const fast = createScheduler(h.s, { now: () => clock, tickMs: 10, log: (m) => logs.push(m) });
    fast.start();
    for (let i = 0; i < 100 && !dispatched.length; i++) await new Promise((r) => setTimeout(r, 10));
    fast.stop();
    expect(dispatched).toHaveLength(1);
  });
});
