import { afterEach, describe, expect, it } from "bun:test";
import { handleApi, Router } from "../../server/core/http.ts";
import { register } from "../../server/engine/index.ts";
import { makeRig, type Rig, STEP } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => { if (rig) { await rig.engine.idle(); rig.cleanup(); rig = null; } });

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

    expect((await call("POST", `/api/runs/${id}/approve`, { note: "lgtm" })).status).toBe(200);
    await r.waitFor(id, (s) => s === "done");
    expect((await call("POST", `/api/runs/${id}/approve`, {})).status).toBe(409);
  }, 30_000);
});
