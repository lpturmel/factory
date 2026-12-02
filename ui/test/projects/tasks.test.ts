import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../../server/core/http.ts";
import { parseMd } from "../../server/core/md.ts";
import type { TaskService } from "../../server/core/services.ts";
import { makeRepo, run, setup, type Harness } from "./helpers.ts";

let h: Harness;
let tasks: TaskService;
let repo: string;
const file = (slug: string) => join(repo, ".factory", "backlog", `${slug}.md`);
const fm = (slug: string) => parseMd(readFileSync(file(slug), "utf8"));

beforeEach(async () => {
  h = setup();
  tasks = h.s.tasks;
  repo = makeRepo(h.root, "p");
  await h.projects.onboard({ host: "local", path: repo });
  h.events.length = 0;
});
afterEach(() => h.cleanup());

async function status(p: Promise<unknown>): Promise<number> {
  try { await p; return 200; } catch (e) { if (e instanceof HttpError) return e.status; throw e; }
}
const column = async (st: string) => (await tasks.list("p")).filter((t) => t.status === st).map((t) => `${t.slug}:${t.order}`);

describe("create", () => {
  it("defaults to backlog/task, appends to its column, makes unique slugs", async () => {
    const a = await tasks.create("p", { title: "Remote runner over SSH", body: "Do it.\n" });
    expect(a).toMatchObject({ slug: "remote-runner-over-ssh", status: "backlog", kind: "task", order: 0, project: "p", file: ".factory/backlog/remote-runner-over-ssh.md", body: "Do it.\n", run: null });
    const b = await tasks.create("p", { title: "Remote runner over SSH!", kind: "goal", secrets: ["DEVBOX_SSH_KEY"], source: "gh#31", sourceUrl: "https://github.com/acme/p/issues/31", author: "mira" });
    expect(b).toMatchObject({ slug: "remote-runner-over-ssh-2", order: 1, kind: "goal", secrets: ["DEVBOX_SSH_KEY"], source: "gh#31", sourceUrl: "https://github.com/acme/p/issues/31", author: "mira" });
    const c = await tasks.create("p", { title: "Idea", status: "ideas" });
    expect(c.order).toBe(0);
    expect(fm("remote-runner-over-ssh-2").data).toMatchObject({ title: "Remote runner over SSH!", status: "backlog", kind: "goal", order: 1, secrets: ["DEVBOX_SSH_KEY"], source: "gh#31", source_url: "https://github.com/acme/p/issues/31" });
    expect(h.events).toContainEqual({ type: "task", project: "p", task: "idea" });
  });

  it("rejects bad input and unknown projects", async () => {
    expect(await status(tasks.create("p", { title: " " }))).toBe(400);
    expect(await status(tasks.create("p", { title: "x", status: "later" as "done" }))).toBe(400);
    expect(await status(tasks.create("p", { title: "x", kind: "epic" as "goal" }))).toBe(400);
    expect(await status(tasks.create("p", { title: "x", secrets: ["nope"] }))).toBe(400);
    expect(await status(tasks.create("nope", { title: "x" }))).toBe(404);
  });
});

describe("read", () => {
  it("parses hand-written cards, Done when, runs, and flags broken files", async () => {
    await tasks.create("p", { title: "First" });
    writeFileSync(file("goal"), "---\ntitle: Ship goal\nstatus: doing\nkind: goal\nrunner: codex/default/high\nextra: keep\n---\nBody.\n\n## Done when\n\n- [ ] Tests pass\n- [x] Docs\n\n## Notes\n- [ ] not a check\n");
    writeFileSync(file("loose"), "---\ntitle: No order\n---\n");
    writeFileSync(file("broken"), "---\ntitle: [oops\n---\n");
    writeFileSync(file("README"), "not a card");
    h.runs.push(run({ id: "old", project: "p", task: "goal", started_at: "2026-12-01T09:00:00Z" }),
      run({ id: "new", project: "p", task: "goal", started_at: "2026-12-01T11:00:00Z" }), run({ id: "other", project: "q", task: "first" }));

    const all = await tasks.list("p");
    expect(all.map((t) => t.slug)).toEqual(["first", "broken", "loose", "goal"]);
    const goal = all.find((t) => t.slug === "goal")!;
    expect(goal).toMatchObject({ title: "Ship goal", kind: "goal", status: "doing", runner: { harness: "codex", model: "default", effort: "high" }, doneWhen: ["Tests pass", "Docs"], error: null });
    expect(goal.run?.id).toBe("new");
    expect(all.find((t) => t.slug === "first")!.run).toBeNull();
    expect(all.find((t) => t.slug === "loose")!.order).toBe(2);
    expect((await tasks.patch("p", "loose", { title: "Still loose" })).order).toBe(2);
    expect(all.find((t) => t.slug === "broken")!.error).toContain("YAML");
    expect((await tasks.get("p", "goal"))!.run?.id).toBe("new");
    expect(await tasks.get("p", "missing")).toBeNull();
    expect(await tasks.get("p", "../x")).toBeNull();

    h.engineThrows.on = true;
    expect((await tasks.get("p", "goal"))!.run).toBeNull();
    expect(await tasks.list("p")).toHaveLength(4);
  });
});

describe("patch", () => {
  beforeEach(async () => {
    for (const t of ["a", "b", "c"]) await tasks.create("p", { title: t });
    for (const t of ["x", "y"]) await tasks.create("p", { title: t, status: "doing" });
    h.events.length = 0;
    h.conn.writes.length = 0;
  });

  it("moves a card to another column, renumbering both and writing only changed files", async () => {
    const t = await tasks.patch("p", "a", { status: "doing", order: 1 });
    expect(t).toMatchObject({ status: "doing", order: 1 });
    expect(await column("backlog")).toEqual(["b:0", "c:1"]);
    expect(await column("doing")).toEqual(["x:0", "a:1", "y:2"]);
    expect(h.conn.writes.map((w) => w.split("/").pop()).sort()).toEqual(["a.md", "b.md", "c.md", "y.md"]);
    expect(fm("a").data.status).toBe("doing");
    expect(h.events.filter((e) => e.type === "task").map((e) => (e as { task: string }).task).sort()).toEqual(["a", "b", "c", "y"]);
  });

  it("appends when moving without an order, and clamps big orders", async () => {
    await tasks.patch("p", "c", { status: "review" });
    expect(await column("review")).toEqual(["c:0"]);
    await tasks.patch("p", "a", { status: "review", order: 99 });
    expect(await column("review")).toEqual(["c:0", "a:1"]);
    expect(await column("backlog")).toEqual(["b:0"]);
  });

  it("reorders within a column", async () => {
    h.conn.writes.length = 0;
    await tasks.patch("p", "c", { order: 0 });
    expect(await column("backlog")).toEqual(["c:0", "a:1", "b:2"]);
    await tasks.patch("p", "c", { order: 2 });
    expect(await column("backlog")).toEqual(["a:0", "b:1", "c:2"]);
    expect(await column("doing")).toEqual(["x:0", "y:1"]);
  });

  it("edits fields, keeping unknown keys", async () => {
    const f = file("b");
    writeFileSync(f, readFileSync(f, "utf8").replace("title: b", "title: b\nextra: keep"));
    const t = await tasks.patch("p", "b", { title: "Bee", kind: "goal", runner: "codex/o3/high" as unknown as null, secrets: ["K_EY"], body: "New\n\n## Done when\n- [ ] it works\n" });
    expect(t).toMatchObject({ title: "Bee", kind: "goal", runner: { harness: "codex", model: "o3", effort: "high" }, secrets: ["K_EY"], doneWhen: ["it works"], order: 1 });
    expect(fm("b").data.extra).toBe("keep");
    const t2 = await tasks.patch("p", "b", { runner: null, secrets: [] });
    expect(t2.runner).toBeNull();
    expect(fm("b").data.runner).toBeUndefined();
    expect(fm("b").data.secrets).toBeUndefined();
  });

  it("validates and refuses broken or missing cards", async () => {
    expect(await status(tasks.patch("p", "a", { status: "later" as "done" }))).toBe(400);
    expect(await status(tasks.patch("p", "a", { order: -1 }))).toBe(400);
    expect(await status(tasks.patch("p", "a", { title: "" }))).toBe(400);
    expect(await status(tasks.patch("p", "a", { runner: { harness: "x" } as never }))).toBe(400);
    expect(await status(tasks.patch("p", "zz", { title: "t" }))).toBe(404);
    writeFileSync(file("bad"), "---\ntitle: [\n---\n");
    expect(await status(tasks.patch("p", "bad", { status: "done" }))).toBe(409);
    await tasks.patch("p", "c", { order: 0 });
    expect(readFileSync(file("bad"), "utf8")).toBe("---\ntitle: [\n---\n");
  });

  it("serializes concurrent moves", async () => {
    await Promise.all([tasks.patch("p", "a", { status: "done" }), tasks.patch("p", "b", { status: "done" }), tasks.patch("p", "c", { status: "done" })]);
    const done = await column("done");
    expect(done.map((x) => x.split(":")[1])).toEqual(["0", "1", "2"]);
    expect(done.map((x) => x.split(":")[0]).sort()).toEqual(["a", "b", "c"]);
    expect(await column("backlog")).toEqual([]);
  });
});

describe("remove / setRun", () => {
  it("removes a card and closes the gap; setRun writes run:", async () => {
    for (const t of ["a", "b", "c"]) await tasks.create("p", { title: t });
    await tasks.remove("p", "a");
    expect(existsSync(file("a"))).toBe(false);
    expect(await column("backlog")).toEqual(["b:0", "c:1"]);
    expect(await status(tasks.remove("p", "a"))).toBe(404);
    h.events.length = 0;
    await tasks.setRun("p", "b", "p-20261201-1530-ab12");
    expect(fm("b").data.run).toBe("p-20261201-1530-ab12");
    expect(h.events).toEqual([{ type: "task", project: "p", task: "b" }]);
    expect(await status(tasks.setRun("p", "zz", "r"))).toBe(404);
  });
});

describe("schedule", () => {
  it("patching a schedule writes the keys and stamps schedule_since", async () => {
    await tasks.create("p", { title: "Nightly" });
    const t = await tasks.patch("p", "nightly", { schedule: { cron: " 0  3 * * * ", enabled: true } });
    const d = fm("nightly").data;
    expect(d).toMatchObject({ schedule: "0 3 * * *", schedule_enabled: true });
    expect(typeof d.schedule_since).toBe("string");
    expect(t.schedule).toMatchObject({ cron: "0 3 * * *", enabled: true, last_at: null, last: null, error: null });
    expect(Date.parse(t.schedule!.next_at!)).toBeGreaterThan(Date.parse(d.schedule_since as string));
    // The file round-trips: a cron with * stays a string in YAML.
    expect((await tasks.get("p", "nightly"))!.schedule!.cron).toBe("0 3 * * *");
  });

  it("an invalid cron is 400 and leaves the file unchanged", async () => {
    await tasks.create("p", { title: "Nightly" });
    const before = readFileSync(file("nightly"), "utf8");
    for (const s of [{ cron: "61 * * * *", enabled: true }, { cron: "* * *", enabled: true }, { cron: "* * * * *", enabled: "yes" }, "*/5 * * * *"]) {
      expect(await status(tasks.patch("p", "nightly", { schedule: s as never }))).toBe(400);
    }
    try { await tasks.patch("p", "nightly", { schedule: { cron: "61 * * * *", enabled: true } }); } catch (e) {
      expect((e as Error).message).toContain("minute: 61 is out of range");
    }
    expect(readFileSync(file("nightly"), "utf8")).toBe(before);
  });

  it("switching off keeps the cron; on or a new cron restamps since; null removes every key", async () => {
    await tasks.create("p", { title: "Nightly" });
    await tasks.patch("p", "nightly", { schedule: { cron: "0 3 * * *", enabled: true } });
    // Pretend the scheduler has fired and the stamp is old.
    await tasks.setMeta("p", "nightly", { schedule_since: "2026-01-01T00:00:00.000Z", schedule_last_at: "2026-01-02T03:00:00.000Z", schedule_last: "dispatched r1" });
    await tasks.patch("p", "nightly", { schedule: { cron: "0 3 * * *", enabled: false } });
    expect(fm("nightly").data).toMatchObject({ schedule: "0 3 * * *", schedule_enabled: false, schedule_since: "2026-01-01T00:00:00.000Z", schedule_last: "dispatched r1" });
    await tasks.patch("p", "nightly", { schedule: { cron: "0 3 * * *", enabled: true } });
    expect(fm("nightly").data.schedule_since).not.toBe("2026-01-01T00:00:00.000Z");
    await tasks.setMeta("p", "nightly", { schedule_since: "2026-01-01T00:00:00.000Z" });
    await tasks.patch("p", "nightly", { schedule: { cron: "0 4 * * *", enabled: true } });
    expect(fm("nightly").data.schedule_since).not.toBe("2026-01-01T00:00:00.000Z");
    const t = await tasks.patch("p", "nightly", { schedule: null });
    expect(t.schedule).toBeNull();
    expect(Object.keys(fm("nightly").data).filter((k) => k.startsWith("schedule"))).toEqual([]);
  });

  it("parses hand-written schedules, including an invalid cron", async () => {
    await tasks.create("p", { title: "First" });
    writeFileSync(file("hand"), "---\ntitle: Hand\nschedule: \"*/5 * * * *\"\nschedule_enabled: true\nschedule_since: 2026-12-01T10:00:00.000Z\nschedule_last_at: 2026-12-01T10:20:00.000Z\nschedule_last: \"skipped: run r1 still active\"\n---\n");
    writeFileSync(file("bad-cron"), "---\ntitle: Bad\nschedule: \"0 25 * * *\"\nschedule_enabled: true\n---\n");
    writeFileSync(file("off"), "---\ntitle: Off\nschedule: \"0 9 * * 1\"\n---\n");
    const all = await tasks.list("p");
    const by = (s: string) => all.find((t) => t.slug === s)!.schedule;
    expect(by("hand")).toEqual({ cron: "*/5 * * * *", enabled: true, next_at: new Date(Date.parse("2026-12-01T10:25:00.000Z")).toISOString(), last_at: "2026-12-01T10:20:00.000Z", last: "skipped: run r1 still active", error: null });
    expect(by("bad-cron")).toMatchObject({ cron: "0 25 * * *", enabled: true, next_at: null, error: expect.stringContaining("hour: 25") });
    expect(by("off")).toMatchObject({ enabled: false, error: null });
  });
});
