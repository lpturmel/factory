// Engine module: EngineService (engine.ts) plus the dispatch, preflight and /api/runs routes.
import type { DispatchRequest, RunState } from "../../src/shared/model.ts";
import { badRequest, notFound } from "../core/http.ts";
import { SLUG } from "../core/paths.ts";
import type { Register, Services } from "../core/services.ts";
import { createEngine as create, type Engine, type EngineOptions } from "./engine.ts";

export type { Engine, EngineOptions } from "./engine.ts";

export function createEngine(s: Services, opts: EngineOptions = {}): Engine {
  return create(s, opts);
}

const STATES: RunState[] = ["queued", "waiting-secrets", "running", "needs-you", "paused", "done", "failed", "cancelled"];

export const register: Register = (r, s) => {
  r.post("/api/projects/:p/dispatch", async (c) => s.engine.dispatch(c.params.p, await c.json<DispatchRequest>()));
  r.post("/api/projects/:p/preflight", async (c) => s.engine.preflight(c.params.p, await c.json<DispatchRequest>()));

  r.get("/api/runs", async (c) => {
    const project = c.url.searchParams.get("project") || undefined;
    if (project !== undefined && !SLUG.test(project)) throw badRequest("project: not a project slug");
    const state = c.url.searchParams.get("state");
    const active = c.url.searchParams.get("active");
    let runs = await s.engine.list({ project, active: active === "1" || active === "true" });
    if (state) {
      const want = state.split(",").map((x) => x.trim()).filter(Boolean);
      for (const w of want) if (!STATES.includes(w as RunState) && w !== "active") throw badRequest(`unknown state ${w}`);
      runs = runs.filter((x) => want.includes(x.state));
    }
    return runs;
  });
  r.get("/api/runs/:id", async (c) => {
    const d = await s.engine.get(c.params.id);
    if (!d) throw notFound(`no run ${c.params.id}`);
    return d;
  });
  r.get("/api/runs/:id/events", (c) => {
    const after = Number(c.url.searchParams.get("after") ?? 0);
    return s.engine.events(c.params.id, Number.isFinite(after) ? after : 0);
  });
  r.get("/api/runs/:id/files/:name", async (c) => {
    const text = await s.engine.readOutput(c.params.id, c.params.name);
    return new Response(text, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" } });
  });
  r.get("/api/runs/:id/screenshots/:output/:name", async (c) => {
    const { bytes, type } = await s.engine.readScreenshot(c.params.id, c.params.output, c.params.name);
    return new Response(bytes, { headers: {
      "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    } });
  });
  r.get("/api/runs/:id/checklist", (c) => s.engine.checklist(c.params.id));

  r.post("/api/runs/:id/pause", (c) => s.engine.pause(c.params.id));
  r.post("/api/runs/:id/resume", (c) => s.engine.resume(c.params.id));
  r.post("/api/runs/:id/cancel", (c) => s.engine.cancel(c.params.id));
  r.post("/api/runs/:id/approve", async (c) => {
    const b = await c.json<{ note?: string }>();
    return s.engine.approve(c.params.id, typeof b.note === "string" ? b.note : undefined);
  });
  r.post("/api/runs/:id/reject", async (c) => {
    const b = await c.json<{ why?: string; reason?: string }>();
    const why = typeof b.why === "string" ? b.why : typeof b.reason === "string" ? b.reason : "";
    return s.engine.reject(c.params.id, why);
  });
  r.post("/api/runs/:id/message", async (c) => {
    const b = await c.json<{ text?: string; message?: string }>();
    const text = typeof b.text === "string" ? b.text : typeof b.message === "string" ? b.message : "";
    return s.engine.message(c.params.id, text);
  });
};
