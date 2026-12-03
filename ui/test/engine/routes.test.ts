import { afterEach, describe, expect, it } from "bun:test";
import { handleApi, Router } from "../../server/core/http.ts";
import { register } from "../../server/engine/index.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { insideRun, RunStore } from "../../server/engine/store.ts";
import { makeRig, type Rig, STEP } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => { if (rig) { await rig.engine.idle(); rig.cleanup(); rig = null; } });

describe("run store", () => {
  it("never caches or finds a folder outside the runs root", async () => {
    rig = makeRig();
    const store = new RunStore(rig.s.paths.runs);
    mkdirSync(join(rig.s.paths.runs, "demo", "demo-1"), { recursive: true });
    // $FACTORY_HOME/runs/../.. is the rig root, whose subfolders (home, repo, plan) must stay unreachable.
    expect(await store.ids("../..")).toEqual([]);
    expect(await store.ids("..")).toEqual([]);
    expect(await store.find("plan")).toBeNull();
    expect(await store.find("..")).toBeNull();
    expect(await store.find(".ssh")).toBeNull();
    expect(await store.ids("demo")).toEqual(["demo-1"]);
    expect(() => store.dir("..", "x")).toThrow("bad run path");
    expect(insideRun("/r/a", "x.md")).toBe("/r/a/x.md");
    expect(insideRun("/r/a", "../b.md")).toBeNull();
    expect(insideRun("/r/a", "sub/x.md")).toBeNull();
  });
});

describe("engine routes", () => {
  it("dispatches, lists, shows, serves files and approves over HTTP", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build.md" }),
      "02-approve.md": STEP({ kind: "human" }, "Look."),
    } });
    const r = rig;
    r.addTask("api");
    r.plan({ steps: { "01-build.md": [{ write: "## Summary\n\n- via api\n" }] } });
    const router = new Router();
    register(router, r.s);
    const call = async (method: string, path: string, body?: unknown) => {
      const res = (await handleApi(router, new Request(`http://127.0.0.1${path}`, {
        method, headers: { host: "127.0.0.1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      })))!;
      const text = await res.text();
      let json: any = text;
      try { json = JSON.parse(text); } catch { /* markdown */ }
      return { status: res.status, json };
    };

    expect((await call("POST", "/api/projects/demo/dispatch", {})).status).toBe(400);
    expect((await call("POST", "/api/projects/demo/preflight", { task: "api" })).json).toEqual({ secrets: [], ready: true, note: null });
    const d = await call("POST", "/api/projects/demo/dispatch", { task: "api", runner: { harness: "codex", model: "default", effort: "low" } });
    expect(d.status).toBe(200);
    const id = d.json.id as string;
    expect(d.json.runner).toEqual({ harness: "codex", model: "default", effort: "low" });
    await r.waitFor(id, (s) => s === "needs-you");

    expect((await call("GET", "/api/runs?project=demo&state=needs-you")).json.map((x: { id: string }) => x.id)).toEqual([id]);
    expect((await call("GET", "/api/runs?state=done")).json).toEqual([]);
    expect((await call("GET", "/api/runs?state=bogus")).status).toBe(400);
    const detail = (await call("GET", `/api/runs/${id}`)).json;
    expect(detail.steps.map((x: { file: string; state: string }) => `${x.file}:${x.state}`)).toEqual(["01-build.md:done", "02-approve.md:waiting"]);
    expect((await call("GET", `/api/runs/${id}/files/build.md`)).json).toContain("via api");
    expect((await call("GET", `/api/runs/${id}/files/..%2Frun.md`)).status).toBe(400);
    expect((await call("GET", `/api/runs/${id}/events?after=1`)).json[0].seq).toBe(2);
    expect((await call("GET", "/api/runs/nope")).status).toBe(404);
    expect((await call("POST", `/api/runs/${id}/message`, {})).status).toBe(400);
    expect((await call("POST", `/api/runs/${id}/resume`, {})).status).toBe(409);

    // A project that isn't a slug never reaches the run store, so nothing outside the runs root is served.
    expect((await call("GET", "/api/runs?project=../..")).status).toBe(400);
    expect((await call("GET", "/api/runs?project=..%2F..")).status).toBe(400);
    expect((await call("GET", "/api/runs/plan/files/plan.json")).status).toBe(404);
    expect((await call("GET", `/api/runs/${id}/files/run.md`)).status).toBe(400);   // holds the run token
    expect((await call("GET", `/api/runs/${id}/files/events.jsonl`)).status).toBe(400);
    expect((await call("POST", "/api/projects/demo/dispatch", { task: "api", host: "../x" })).status).toBe(400);

    expect((await call("POST", `/api/runs/${id}/approve`, { note: "lgtm" })).status).toBe(200);
    await r.waitFor(id, (s) => s === "done");
    expect((await call("POST", `/api/runs/${id}/approve`, {})).status).toBe(409);
  }, 30_000);

  it("keeps a step's screenshots as run evidence and serves them after the worktree is gone", async () => {
    rig = makeRig({ steps: {
      "01-build.md": STEP({ kind: "agent", writes: "build.md" }),
      "02-approve.md": STEP({ kind: "human" }, "Look."),
    } });
    const r = rig;
    r.addTask("shots");
    // One real PNG; a .png that isn't an image; a symlink named like one; an image not named like one.
    const shots = [
      'mkdir -p "$FACTORY_SCREENSHOT_DIR"',
      `printf '\\211PNG\\r\\n\\032\\nfake' > "$FACTORY_SCREENSHOT_DIR/board-390.png"`,
      'echo "not an image" > "$FACTORY_SCREENSHOT_DIR/fake.png"',
      'ln -s "$FACTORY_SCREENSHOT_DIR/board-390.png" "$FACTORY_SCREENSHOT_DIR/link.png"',
      `printf '\\211PNG\\r\\n\\032\\n' > "$FACTORY_SCREENSHOT_DIR/notes.txt"`,
    ].join(" && ");
    r.plan({ steps: { "01-build.md": [{ sh: shots, write: "## Summary\n\n- shot it\n" }] } });
    const router = new Router();
    register(router, r.s);
    const get = (path: string) => handleApi(router, new Request(`http://127.0.0.1${path}`, { headers: { host: "127.0.0.1" } })) as Promise<Response>;

    const run = await r.engine.dispatch("demo", { task: "shots" });
    await r.waitFor(run.id, (s) => s === "needs-you");
    const call = r.calls().find((c) => c.step === "01-build.md")!;
    expect(call.env.FACTORY_SCREENSHOT_DIR).toBe(`${call.env.FACTORY_OUT_DIR}/screenshots/build`);
    expect(call.prompt).toContain(`Screenshots: ${call.env.FACTORY_OUT_DIR}/screenshots/build ($FACTORY_SCREENSHOT_DIR;`);

    const detail = await r.engine.get(run.id);
    expect(detail!.screenshots.map((x) => [x.output, x.name, x.size])).toEqual([["build.md", "board-390.png", 12]]);
    const ev = await r.engine.events(run.id);
    expect(ev.some((e) => e.text === "kept 1 screenshot from build.md; skipped 2 (not a regular image file, over 8 MB, or past 40)")).toBe(true);

    const url = `/api/runs/${run.id}/screenshots/build.md/board-390.png`;
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect([...new Uint8Array(await res.arrayBuffer())].slice(0, 4)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect((await get(`/api/runs/${run.id}/screenshots/build.md/fake.png`)).status).toBe(404);
    expect((await get(`/api/runs/${run.id}/screenshots/build.md/link.png`)).status).toBe(404);
    expect((await get(`/api/runs/${run.id}/screenshots/build.md/notes.txt`)).status).toBe(400);
    expect((await get(`/api/runs/${run.id}/screenshots/..%2Fbuild.md/board-390.png`)).status).toBe(400);
    expect((await get(`/api/runs/${run.id}/screenshots/build.md/..%2F..%2Frun.md`)).status).toBe(400);
    expect((await get(`/api/runs/${run.id}/screenshots/spec.md/board-390.png`)).status).toBe(404);

    await r.engine.approve(run.id);
    await r.waitFor(run.id, (s) => s === "done");
    expect((await r.engine.get(run.id))!.worktree).toBeNull();
    expect((await get(url)).status).toBe(200);
  }, 30_000);
});
