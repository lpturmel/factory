// A fake `gh` answering from fixtures/github.json, and fake projects/tasks/engine for InboxService tests.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BusEvent, Project, RunSummary, Task } from "../../src/shared/model.ts";
import { makeBus } from "../../server/core/bus.ts";
import { notFound } from "../../server/core/http.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Services } from "../../server/core/services.ts";
import type { GhRunner } from "../../server/inbox/gh.ts";

interface Fixture {
  viewer: { login: string };
  notifications: (Record<string, unknown> & { id: string; unread: boolean; updated_at: string })[];
  details: Record<string, { subject: unknown; reviews: unknown[]; reviewComments: unknown[]; comments: unknown[] }>;
}
export const loadFixture = (): Fixture => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "github.json"), "utf8"));

export interface FakeGh {
  run: GhRunner;
  fx: Fixture;
  calls: string[][];
  patched: string[];
  mode: "ok" | "missing" | "unauthenticated";
}

export function fakeGh(): FakeGh {
  const fx = loadFixture();
  const g: FakeGh = {
    fx, calls: [], patched: [], mode: "ok",
    run: async (args) => {
      g.calls.push(args);
      if (g.mode === "missing") return { code: 127, stdout: "", stderr: "gh: command not found" };
      if (g.mode === "unauthenticated") return { code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" };
      const a = args.filter((x) => x !== "api" && x !== "--paginate");
      if (a[0] === "-X" && a[1] === "PATCH") {
        const id = /^notifications\/threads\/(\d+)$/.exec(a[2])?.[1];
        if (!id) return { code: 1, stdout: "", stderr: "HTTP 404" };
        g.patched.push(id);
        const n = fx.notifications.find((x) => x.id === id);
        if (n) n.unread = false;
        return { code: 0, stdout: "", stderr: "" };
      }
      const path = a[0];
      const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
      if (path === "user") return ok(fx.viewer);
      if (path.startsWith("notifications?")) {
        const all = path.includes("all=true");
        const list = fx.notifications.filter((n) => all || n.unread);
        // Two pages back to back, the way `gh api --paginate` prints them.
        const half = Math.ceil(list.length / 2);
        return { code: 0, stdout: JSON.stringify(list.slice(0, half)) + "\n" + JSON.stringify(list.slice(half)), stderr: "" };
      }
      const m = /^repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)(?:\/(reviews|comments))?(?:\?.*)?$/.exec(path);
      if (m) {
        const [, repo, kind, num, sub] = m;
        const d = fx.details[`${repo}/${kind}/${num}`] ?? fx.details[`${repo}/${kind === "issues" ? "pulls" : "issues"}/${num}`];
        if (!d) return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
        if (!sub) return ok(d.subject);
        if (sub === "reviews") return ok(d.reviews);
        return ok(kind === "pulls" ? d.reviewComments : d.comments);
      }
      return { code: 1, stdout: "", stderr: `unexpected gh call: ${args.join(" ")}` };
    },
  };
  return g;
}

export const project = (slug: string, repo: string | null): Project => ({
  slug, name: slug, host: "local", path: `/tmp/${slug}`, displayPath: `/tmp/${slug}`, repo, added_at: "2026-11-01T00:00:00Z",
  status: "ok", error: null,
  settings: { runner: { harness: "claude-code", model: "opus", effort: "high" }, merge: "pr", base_branch: "main", max_iterations: 4, goal_max_iterations: 8, preflight: "agent", secrets: [], backlog: "local", backlog_label: "factory" },
  counts: { tasks: { ideas: 0, backlog: 0, doing: 0, review: 0, done: 0 }, running: 0, needsYou: 0 },
});

export const run = (p: Partial<RunSummary> & { id: string; project: string; task: string }): RunSummary => ({
  title: p.task, kind: "task", state: "running", runner: { harness: "claude-code", model: "opus", effort: "high" }, host: "local",
  step: "03-build.md", iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
  started_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", finished_at: null, note: "", cost: { usd: null, tokens: null }, ...p,
});

export interface FakeWorld {
  s: Services;
  events: BusEvent[];
  projects: Project[];
  runs: RunSummary[];
  tasks: Task[];
  created: { project: string; t: Record<string, unknown> }[];
  messages: { run: string; text: string }[];
}

export function fakeServices(): FakeWorld {
  const home = mkdtempSync(join(tmpdir(), "factory-inbox-"));
  const w: FakeWorld = {
    s: { paths: makePaths(home), bus: makeBus(), port: 0 } as Services,
    events: [], projects: [project("api-server", "acme/api-server")], runs: [], tasks: [], created: [], messages: [],
  };
  w.s.bus.on((e) => w.events.push(e));
  w.s.projects = {
    list: async () => w.projects,
    get: async (slug: string) => w.projects.find((p) => p.slug === slug) ?? null,
    require: async (slug: string) => { const p = w.projects.find((x) => x.slug === slug); if (!p) throw notFound(`No project ${slug}`); return p; },
  } as unknown as Services["projects"];
  w.s.tasks = {
    list: async (p: string) => w.tasks.filter((t) => t.project === p),
    create: async (p: string, t: Record<string, unknown>) => {
      w.created.push({ project: p, t });
      return { slug: `task-${w.created.length}`, project: p, title: String(t.title) } as Task;
    },
  } as unknown as Services["tasks"];
  w.s.engine = {
    list: async () => w.runs,
    get: async () => null,
    message: async (id: string, text: string) => {
      w.messages.push({ run: id, text });
      const r = w.runs.find((x) => x.id === id);
      if (!r) throw notFound("No run");
      return r;
    },
  } as unknown as Services["engine"];
  return w;
}
