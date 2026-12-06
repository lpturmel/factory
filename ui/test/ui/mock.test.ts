import { describe, expect, test } from "bun:test";
import type { AppState, PreflightResult, RunDetail, RunEvent, RunSummary, Step, Task, UsageReport } from "../../src/shared/model.ts";
import { ApiError } from "../../src/data/api.ts";
import { MockBackend, MockHttpError, createMockTransport, frontMatter, stepFromFile } from "../../src/data/mock.ts";

const T0 = Date.parse("2026-12-01T15:00:00Z");
const fresh = () => new MockBackend(() => T0);
const tasks = (m: MockBackend, p = "factory") => m.handle("GET", `/api/projects/${p}/tasks`) as Task[];
const col = (m: MockBackend, s: Task["status"], p = "factory") => tasks(m, p).filter((t) => t.status === s).sort((a, b) => a.order - b.order).map((t) => t.slug);

describe("fixtures", () => {
  test("state matches model.ts shapes and counts", () => {
    const s = fresh().handle("GET", "/api/state") as AppState;
    expect(s.projects.map((p) => p.slug)).toEqual(["factory", "api-server", "mobile-app", "marketing-site"]);
    expect(s.hosts.map((h) => h.name)).toEqual(["local", "devbox"]);
    expect(s.harnesses.map((h) => h.id)).toEqual(["claude-code", "codex", "antigravity"]);
    expect(s.counts.secretRequests).toBe(1);
    expect(s.counts.running).toBeGreaterThan(0);
    const f = s.projects[0];
    expect(f.counts.tasks.doing).toBe(3);
    expect(f.settings?.runner).toEqual({ harness: "claude-code", model: "opus", effort: "high" });
  });
  test("cards carry their latest run", () => {
    const vault = tasks(fresh()).find((t) => t.slug === "secrets-vault")!;
    expect(vault.run?.state).toBe("running");
    expect(vault.run?.checks).toEqual({ passed: 7, total: 10 });
  });
  test("steps come from the markdown files", () => {
    const steps = fresh().handle("GET", "/api/projects/factory/steps") as Step[];
    expect(steps.map((s) => s.file)).toEqual(["01-spec.md", "02-build.md", "03-review.md", "04-approve.md"]);
    const review = steps[2];
    expect(review.on_fail).toBe("02-build.md");
    expect(review.skills).toEqual(["factory-verification"]);
    expect(steps[0].verdict).toEqual(["READY", "NEEDS-INFO"]);
    expect(steps[1].runner).toBe("inherit");
    expect(steps[3].kind).toBe("human");
  });
  test("front matter parser", () => {
    const { data, body } = frontMatter("---\nkind: agent\nsecrets: [A, B]   # two\nn: 3\n---\n\nHello\n");
    expect(data).toEqual({ kind: "agent", secrets: ["A", "B"], n: 3 });
    expect(body).toBe("Hello\n");
    expect(stepFromFile("07-x.md", "no front matter").kind).toBe("agent");
  });
});

describe("task mutations", () => {
  test("scheduled cards: seeded on and off, PATCH sets, validates and removes", () => {
    const m = fresh();
    const sched = (slug: string) => tasks(m, "marketing-site").find((t) => t.slug === slug)!.schedule;
    expect(sched("dependency-audit")).toMatchObject({ cron: "0 3 * * *", enabled: true, last: "dispatched r-audit-prev", error: null });
    expect(sched("link-sweep")).toMatchObject({ cron: "0 9 * * 1", enabled: false });
    expect(tasks(m, "marketing-site").find((t) => t.slug === "customer-logos-strip")!.schedule).toBeNull();
    m.handle("PATCH", "/api/projects/marketing-site/tasks/link-sweep", { schedule: { cron: "*/5 * * * *", enabled: true } });
    expect(sched("link-sweep")).toMatchObject({ cron: "*/5 * * * *", enabled: true, next_at: new Date(T0 + 5 * 60_000).toISOString() });
    expect(() => m.handle("PATCH", "/api/projects/marketing-site/tasks/link-sweep", { schedule: { cron: "0 25 * * *", enabled: true } })).toThrow("hour: 25");
    expect(sched("link-sweep")!.cron).toBe("*/5 * * * *");
    m.handle("PATCH", "/api/projects/marketing-site/tasks/link-sweep", { schedule: null });
    expect(sched("link-sweep")).toBeNull();
  });
  test("a new card scheduled from New work: create, then PATCH the schedule on; switching off keeps the cron", () => {
    const m = fresh();
    const t = m.handle("POST", "/api/projects/factory/tasks", { title: "Nightly sweep", kind: "task", status: "backlog" }) as Task;
    expect(t.schedule).toBeNull();
    const on = m.handle("PATCH", `/api/projects/factory/tasks/${t.slug}`, { schedule: { cron: "0 9 * * *", enabled: true } }) as Task;
    expect(on.schedule).toMatchObject({ cron: "0 9 * * *", enabled: true, error: null });
    expect(on.schedule!.next_at).not.toBeNull();
    const off = m.handle("PATCH", `/api/projects/factory/tasks/${t.slug}`, { schedule: { cron: on.schedule!.cron, enabled: false } }) as Task;
    expect(off.schedule).toMatchObject({ cron: "0 9 * * *", enabled: false });
  });
  test("PATCH moves a card between columns and renumbers both", () => {
    const m = fresh();
    m.handle("PATCH", "/api/projects/factory/tasks/keyboard", { status: "ideas", order: 0 });
    expect(col(m, "ideas")[0]).toBe("keyboard");
    expect(tasks(m).filter((t) => t.status === "backlog").map((t) => t.order).sort()).toEqual([0, 1]);
  });
  test("PATCH reorders within a column", () => {
    const m = fresh();
    m.handle("PATCH", "/api/projects/factory/tasks/keyboard", { order: 0 });
    expect(col(m, "backlog")).toEqual(["keyboard", "remote-runner", "github-inbox"]);
  });
  test("moving a running card to done is refused (the UI rolls back)", () => {
    const m = fresh();
    expect(() => m.handle("PATCH", "/api/projects/factory/tasks/kanban-dnd", { status: "done" })).toThrow(MockHttpError);
    expect(col(m, "doing")).toContain("kanban-dnd");
  });
  test("PATCH edits title, kind and body, and the next GET shows them", () => {
    const m = fresh();
    const out = m.handle("PATCH", "/api/projects/factory/tasks/keyboard", { title: "  Keyboard   moves ", kind: "goal", body: "x\n\n## Done when\n\n- [ ] one\n" }) as Task;
    expect(out.title).toBe("Keyboard moves");
    const t = tasks(m).find((x) => x.slug === "keyboard")!;
    expect(t.title).toBe("Keyboard moves");
    expect(t.kind).toBe("goal");
    expect(t.body).toBe("x\n\n## Done when\n\n- [ ] one\n");
    expect(t.doneWhen).toEqual(["one"]);
  });
  test("PATCH refuses an empty or too-long title with 400, like the server", () => {
    const m = fresh();
    const status = (title: string) => {
      try { m.handle("PATCH", "/api/projects/factory/tasks/keyboard", { title }); return 200; }
      catch (e) { return e instanceof MockHttpError ? e.status : -1; }
    };
    expect(status("   ")).toBe(400);
    expect(status("x".repeat(301))).toBe(400);
    expect(tasks(m).find((x) => x.slug === "keyboard")!.title).not.toBe("");
  });
  test("POST creates a card with a unique slug and parses Done when", () => {
    const m = fresh();
    const a = m.handle("POST", "/api/projects/factory/tasks", { title: "Keyboard", kind: "goal", body: "x\n\n## Done when\n\n- [ ] one\n- [ ] two\n" }) as Task;
    expect(a.slug).toBe("keyboard-2");
    expect(a.doneWhen).toEqual(["one", "two"]);
    expect(col(m, "backlog").at(-1)).toBe("keyboard-2");
    expect(() => m.handle("POST", "/api/projects/factory/tasks", { title: " " })).toThrow("title");
  });
  test("mutations emit bus events", () => {
    const m = fresh();
    const seen: string[] = [];
    m.on((e) => seen.push(e.type));
    m.handle("PATCH", "/api/projects/factory/tasks/keyboard", { status: "ideas" });
    expect(seen).toContain("task");
  });
});

describe("dispatch and secrets", () => {
  test("preflight reports granted and missing secrets", () => {
    const m = fresh();
    const p = m.handle("POST", "/api/projects/factory/preflight", { task: "usage-meters" }) as PreflightResult;
    expect(p.ready).toBe(false);
    expect(p.secrets.find((s) => s.name === "GITHUB_TOKEN")?.status).toBe("granted");
    const remote = m.handle("POST", "/api/projects/factory/preflight", { task: "remote-runner" }) as PreflightResult;
    expect(remote.secrets.find((s) => s.name === "DEVBOX_SSH_KEY")?.status).toBe("granted");
    const ms = m.handle("POST", "/api/projects/mobile-app/preflight", { task: "dark-mode-for-settings" }) as PreflightResult;
    expect(ms.secrets.find((s) => s.name === "DEVBOX_SSH_KEY")).toBeUndefined();
  });
  test("dispatch with a missing secret waits, files a request, and starts on grant", () => {
    const m = fresh();
    m.handle("POST", "/api/projects/api-server/tasks", { title: "Ship it" });
    m.handle("PUT", "/api/projects/api-server/settings", { secrets: ["GITHUB_TOKEN", "NEW_KEY"] });
    const run = m.handle("POST", "/api/projects/api-server/dispatch", { task: "ship-it", runner: { harness: "codex", model: "fast", effort: "low" } }) as RunSummary;
    expect(run.state).toBe("waiting-secrets");
    expect(run.waiting_on?.secrets).toEqual(["NEW_KEY"]);
    expect(run.runner).toEqual({ harness: "codex", model: "fast", effort: "low" });
    expect(col(m, "doing", "api-server")).toContain("ship-it");
    const req = m.requests.find((r) => r.name === "NEW_KEY" && r.state === "open")!;
    expect(req.exists).toBe(false);
    expect(() => m.handle("POST", `/api/secrets/requests/${req.id}/grant`, { grants: ["api-server"] })).toThrow("value");
    m.handle("POST", `/api/secrets/requests/${req.id}/grant`, { value: "s3cret", grants: ["api-server"] });
    const after = m.handle("GET", `/api/runs/${run.id}`) as RunDetail;
    expect(after.run.state).toBe("running");
    expect(after.run.step).toBe("01-spec.md");
    expect(m.requests.find((r) => r.id === req.id)?.state).toBe("granted");
  });
  test("granting the seeded request resumes the waiting run", () => {
    const m = fresh();
    m.handle("POST", "/api/secrets/requests/req-openai-admin/grant", { value: "sk-1", grants: ["factory"] });
    const t = tasks(m).find((x) => x.slug === "usage-meters")!;
    expect(t.run?.state).toBe("running");
  });
  test("secret values are write-only", () => {
    const m = fresh();
    m.handle("POST", "/api/secrets", { name: "NEW_ONE", value: "hunter2", grants: ["*"] });
    const list = m.handle("GET", "/api/secrets");
    expect(JSON.stringify(list)).not.toContain("hunter2");
    expect((list as { name: string; hasValue: boolean }[]).find((s) => s.name === "NEW_ONE")?.hasValue).toBe(true);
    expect(() => m.handle("POST", "/api/secrets", { name: "bad name", value: "x", grants: [] })).toThrow("UPPER_SNAKE_CASE");
    m.handle("DELETE", "/api/secrets/NEW_ONE");
    expect(m.secretStatus("NEW_ONE", "factory")).toBe("missing");
  });
  test("deny puts the run in front of you", () => {
    const m = fresh();
    m.handle("POST", "/api/secrets/requests/req-openai-admin/deny");
    expect(tasks(m).find((x) => x.slug === "usage-meters")!.run?.state).toBe("needs-you");
  });
});

describe("runs", () => {
  const vaultId = (m: MockBackend) => tasks(m).find((t) => t.slug === "secrets-vault")!.run!.id;
  test("events page with ?after", () => {
    const m = fresh();
    const all = m.handle("GET", `/api/runs/${vaultId(m)}/events`) as RunEvent[];
    expect(all.length).toBeGreaterThan(5);
    const rest = m.handle("GET", `/api/runs/${vaultId(m)}/events?after=${all[4].seq}`) as RunEvent[];
    expect(rest[0].seq).toBe(all[5].seq);
  });
  test("approve finishes the run and moves the card to done", () => {
    const m = fresh();
    const id = tasks(m).find((t) => t.slug === "antigravity-adapter")!.run!.id;
    const s = m.handle("POST", `/api/runs/${id}/approve`, {}) as RunSummary;
    expect(s.state).toBe("done");
    expect(col(m, "done")).toContain("antigravity-adapter");
    expect(() => m.handle("POST", `/api/runs/${id}/approve`, {})).toThrow(MockHttpError);
  });
  test("pause, message, cancel", () => {
    const m = fresh();
    const id = vaultId(m);
    expect((m.handle("POST", `/api/runs/${id}/pause`, {}) as RunSummary).state).toBe("paused");
    expect((m.handle("POST", `/api/runs/${id}/message`, { text: "use the keychain" }) as RunSummary).state).toBe("running");
    expect((m.handle("GET", `/api/runs/${id}`) as RunDetail).files.some((f) => f.name.startsWith("feedback-"))).toBe(true);
    expect((m.handle("POST", `/api/runs/${id}/cancel`, {}) as RunSummary).state).toBe("cancelled");
    expect(col(m, "backlog")).toContain("secrets-vault");
  });
  test("the simulation advances running goal loops to approval", () => {
    const m = fresh();
    const id = vaultId(m);
    const before = (m.handle("GET", `/api/runs/${id}/events`) as RunEvent[]).length;
    for (let i = 0; i < 40; i++) m.tick();
    const d = m.handle("GET", `/api/runs/${id}`) as RunDetail;
    expect(d.run.checks).toEqual({ passed: 10, total: 10 });
    expect(d.run.state).toBe("needs-you");
    expect(d.checklist.every((c) => c.state === "pass")).toBe(true);
    expect(col(m, "review")).toContain("secrets-vault");
    expect((m.handle("GET", `/api/runs/${id}/events`) as RunEvent[]).length).toBeGreaterThan(before);
  });
  test("summaries carry cost, matching the detail, with a tokens-only Codex run", () => {
    const m = fresh();
    const list = m.handle("GET", "/api/runs") as RunSummary[];
    expect(list.length).toBeGreaterThan(0);
    for (const r of list) {
      expect(r.cost).toBeDefined();
      expect((m.handle("GET", `/api/runs/${r.id}`) as RunDetail).cost).toEqual(r.cost);
    }
    expect(list.some((r) => r.runner.harness === "codex" && r.cost.usd == null && (r.cost.tokens ?? 0) > 0)).toBe(true);
    expect(tasks(m).find((t) => t.slug === "secrets-vault")!.run!.cost.usd).toBe(4.12);
  });
  test("usage report has per-project usd and spend", () => {
    const u = fresh().handle("GET", "/api/usage") as UsageReport;
    expect(u.byProject.every((p) => typeof p.usd === "number")).toBe(true);
    expect(u.spend.total).toBeGreaterThanOrEqual(u.spend.week);
    expect(u.spend.week).toBeGreaterThanOrEqual(u.spend.today);
    expect(u.spend.unpricedRuns).toBeGreaterThan(0);
  });
  test("run files are readable", () => {
    const m = fresh();
    const f = m.handle("GET", `/api/runs/${vaultId(m)}/files/spec.md`) as { text: string };
    expect(f.text).toContain("## Summary");
  });
});

describe("projects", () => {
  test("PUT files rewrites a step and the steps list follows", () => {
    const m = fresh();
    m.handle("PUT", "/api/projects/factory/files?path=steps/07-docs.md", { text: "---\nkind: script\n---\n\n```sh\nnpm run docs\n```\n" });
    const steps = m.handle("GET", "/api/projects/factory/steps") as Step[];
    expect(steps.at(-1)).toMatchObject({ file: "07-docs.md", kind: "script", name: "docs" });
    expect((m.handle("GET", "/api/projects/factory/files?path=steps/07-docs.md") as { text: string }).text).toContain("npm run docs");
    expect(() => m.handle("PUT", "/api/projects/factory/files?path=../x.md", { text: "" })).toThrow(MockHttpError);
  });
  test("inspect and onboard", () => {
    const m = fresh();
    const bad = m.handle("POST", "/api/projects/inspect", { host: "local", path: "~/missing/thing" }) as { problems: string[] };
    expect(bad.problems.length).toBeGreaterThan(0);
    const p = m.handle("POST", "/api/projects", { host: "devbox", path: "~/src/billing", settings: { merge: "local" } }) as { slug: string; host: string; settings: { merge: string } };
    expect(p).toMatchObject({ slug: "billing", host: "devbox", settings: { merge: "local" } });
    expect((m.handle("GET", "/api/projects/billing/steps") as Step[]).length).toBe(4);
  });
  test("unknown routes 404", () => {
    expect(() => fresh().handle("GET", "/api/nope")).toThrow("Not found");
    expect(() => fresh().handle("GET", "/api/projects/nope/tasks")).toThrow("No project");
  });
});

describe("transport", () => {
  test("answers are clones and 4xx become ApiError", async () => {
    const m = fresh();
    const t = createMockTransport(m, { latency: [0, 0] });
    const a = (await t.request("GET", "/api/projects/factory/tasks")) as Task[];
    a[0].title = "changed";
    expect(tasks(m)[0].title).not.toBe("changed");
    const err = await t.request("PATCH", "/api/projects/factory/tasks/kanban-dnd", { status: "done" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
  });
  test("events flow while subscribed", async () => {
    const m = fresh();
    const t = createMockTransport(m, { latency: [0, 0], tickMs: 5 });
    const got: string[] = [];
    const off = t.events((e) => got.push(e.type), () => {});
    await new Promise((r) => setTimeout(r, 40));
    off();
    expect(got).toContain("run-event");
  });
});
