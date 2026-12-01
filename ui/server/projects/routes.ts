// /api/projects* routes (docs/architecture.md "HTTP API"). Dispatch and preflight belong to the engine module.
import type { OnboardRequest, ProjectSettings, TaskPatch } from "../../src/shared/model.ts";
import { badRequest, notFound } from "../core/http.ts";
import type { Register } from "../core/services.ts";

export const register: Register = (r, s) => {
  r.get("/api/projects", () => s.projects.list());
  r.post("/api/projects", async (c) => s.projects.onboard(await c.json<OnboardRequest>()));
  r.post("/api/projects/inspect", async (c) => {
    const b = await c.json<{ host?: string; path?: string }>();
    if (typeof b.path !== "string") throw badRequest("path: required");
    return s.projects.inspect(typeof b.host === "string" && b.host ? b.host : "local", b.path);
  });

  r.get("/api/projects/:p", (c) => s.projects.require(c.params.p));
  r.patch("/api/projects/:p", async (c) => s.projects.update(c.params.p, await c.json<{ name?: string }>()));
  r.delete("/api/projects/:p", async (c) => { await s.projects.remove(c.params.p); return { ok: true }; });

  r.get("/api/projects/:p/settings", (c) => s.projects.settings(c.params.p));
  r.put("/api/projects/:p/settings", async (c) => s.projects.saveSettings(c.params.p, await c.json<Partial<ProjectSettings>>()));

  // GET → {path, text}; PUT body {text} (path in the query, or in the body as `path`).
  r.get("/api/projects/:p/files", async (c) => {
    const path = c.url.searchParams.get("path") ?? "";
    return { path, text: await s.projects.readFactoryFile(c.params.p, path) };
  });
  r.put("/api/projects/:p/files", async (c) => {
    const b = await c.json<{ path?: string; text?: unknown }>();
    const path = c.url.searchParams.get("path") ?? b.path ?? "";
    await s.projects.writeFactoryFile(c.params.p, path, b.text as string);
    return { ok: true, path };
  });

  r.get("/api/projects/:p/steps", (c) => s.projects.steps(c.params.p));
  r.get("/api/projects/:p/verify", (c) => s.projects.verifyChecklist(c.params.p));
  r.get("/api/projects/:p/checks", (c) => s.projects.checks(c.params.p));

  r.get("/api/projects/:p/tasks", (c) => s.tasks.list(c.params.p));
  r.post("/api/projects/:p/tasks", async (c) => s.tasks.create(c.params.p, await c.json()));
  r.get("/api/projects/:p/tasks/:t", async (c) => {
    const t = await s.tasks.get(c.params.p, c.params.t);
    if (!t) throw notFound(`Task "${c.params.t}" not found in ${c.params.p}`);
    return t;
  });
  r.patch("/api/projects/:p/tasks/:t", async (c) => s.tasks.patch(c.params.p, c.params.t, await c.json<TaskPatch>()));
  r.delete("/api/projects/:p/tasks/:t", async (c) => { await s.tasks.remove(c.params.p, c.params.t); return { ok: true }; });
};
