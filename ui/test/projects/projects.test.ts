import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError, Router, handleApi } from "../../server/core/http.ts";
import { parseMd } from "../../server/core/md.ts";
import { parseGithubRepo } from "../../server/projects/inspect.ts";
import { withChecks } from "../../server/projects/projects.ts";
import { register } from "../../server/projects/index.ts";
import { git, makeRepo, run, setup, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(() => { h = setup(); });
afterEach(() => h.cleanup());

async function status(p: Promise<unknown>): Promise<number> {
  try { await p; return 200; } catch (e) { if (e instanceof HttpError) return e.status; throw e; }
}
async function message(p: Promise<unknown>): Promise<string> {
  try { await p; return ""; } catch (e) { return (e as Error).message; }
}

describe("parseGithubRepo", () => {
  it("reads https, ssh, scp-like and git:// remotes", () => {
    expect(parseGithubRepo("https://github.com/acme/api-server.git")).toBe("acme/api-server");
    expect(parseGithubRepo("https://github.com/acme/api-server")).toBe("acme/api-server");
    expect(parseGithubRepo("https://x-token@github.com/acme/api.server/")).toBe("acme/api.server");
    expect(parseGithubRepo("git@github.com:acme/api-server.git")).toBe("acme/api-server");
    expect(parseGithubRepo("ssh://git@github.com/acme/api-server.git")).toBe("acme/api-server");
    expect(parseGithubRepo("ssh://git@github.com:22/acme/api-server")).toBe("acme/api-server");
  });
  it("is null for other hosts and junk", () => {
    expect(parseGithubRepo("git@gitlab.com:acme/api.git")).toBeNull();
    expect(parseGithubRepo("https://github.com/acme")).toBeNull();
    expect(parseGithubRepo("")).toBeNull();
    expect(parseGithubRepo(null)).toBeNull();
  });
});

describe("inspect", () => {
  it("reports git facts, checks, harnesses and what onboarding will write", async () => {
    const repo = makeRepo(h.root, "Api_Server", {
      files: {
        "package.json": JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc", dev: "vite" } }),
        "bun.lock": "{}",
        "Makefile": "build:\n\tgo build\ntest:\n\tgo test\n",
        "Cargo.toml": "[package]\n",
      },
    });
    mkdirSync(join(repo, ".factory"));
    writeFileSync(join(repo, ".factory", "verify.md"), "- [ ] mine\n");
    const r = await h.projects.inspect("local", repo + "/");
    expect(r.path).toBe(repo);
    expect(r.exists).toBe(true);
    expect(r.isGitRepo).toBe(true);
    expect(r.defaultBranch).toBe("main");
    expect(r.repo).toBe("acme/Api_Server");
    expect(r.hasFactoryFolder).toBe(true);
    expect(r.suggestedName).toBe("api-server");
    expect(r.suggestedChecks).toEqual(["bun run test", "bun run typecheck", "cargo test", "make test"]);
    expect(r.harnesses).toEqual({ "claude-code": true, codex: false });
    expect(r.willWrite).toContain(".factory/project.md");
    expect(r.willWrite).toContain(".factory/steps/01-plan.md");
    expect(r.willWrite).toContain(".factory/.gitignore");
    expect(r.willWrite).not.toContain(".factory/verify.md");
    expect(r.problems).toEqual([]);
  });

  it("prefers origin/HEAD for the default branch and reads https remotes", async () => {
    const repo = makeRepo(h.root, "svc", { branch: "work", origin: "https://github.com/acme/svc.git" });
    git(repo, "update-ref", "refs/remotes/origin/trunk", "HEAD");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    const r = await h.projects.inspect("local", repo);
    expect(r.defaultBranch).toBe("trunk");
    expect(r.repo).toBe("acme/svc");
  });

  it("detects npm and pnpm from the lockfile, pyproject → pytest", async () => {
    const a = makeRepo(h.root, "a", { files: { "package.json": JSON.stringify({ scripts: { lint: "x", build: "y" } }) } });
    const b = makeRepo(h.root, "b", { files: { "package.json": JSON.stringify({ scripts: { test: "x" } }), "pnpm-lock.yaml": "", "pyproject.toml": "" } });
    expect((await h.projects.inspect("local", a)).suggestedChecks).toEqual(["npm run lint", "npm run build"]);
    expect((await h.projects.inspect("local", b)).suggestedChecks).toEqual(["pnpm run test", "pytest"]);
  });

  it("explains missing folders, plain folders, subfolders and unreachable hosts", async () => {
    const missing = await h.projects.inspect("local", join(h.root, "nope"));
    expect(missing.exists).toBe(false);
    expect(missing.problems[0]).toContain("No folder");
    const plain = join(h.root, "plain");
    mkdirSync(plain);
    const p = await h.projects.inspect("local", plain);
    expect(p.isGitRepo).toBe(false);
    expect(p.problems[0]).toContain("not a git repository");
    const repo = makeRepo(h.root, "r");
    mkdirSync(join(repo, "sub"));
    const sub = await h.projects.inspect("local", join(repo, "sub"));
    expect(sub.isGitRepo).toBe(false);
    expect(sub.problems[0]).toContain("subfolder");
    const rel = await h.projects.inspect("local", "dev/x");
    expect(rel.problems[0]).toContain("absolute path");
    const remote = await h.projects.inspect("devbox", "/srv/x");
    expect(remote.problems[0]).toContain("Can't reach host");
  });

  it("tolerates a failing host check and no origin", async () => {
    h.cleanup();
    h = setup({ checkThrows: true });
    const repo = makeRepo(h.root, "solo", { origin: null });
    const r = await h.projects.inspect("local", repo);
    expect(r.harnesses).toEqual({});
    expect(r.repo).toBeNull();
    expect(r.problems).toEqual([]);
  });
});

describe("onboard", () => {
  it("copies the template without overwriting, applies settings and checks, registers", async () => {
    const repo = makeRepo(h.root, "api", { branch: "trunk" });
    mkdirSync(join(repo, ".factory", "steps"), { recursive: true });
    writeFileSync(join(repo, ".factory", "steps", "01-plan.md"), "---\nkind: human\n---\nMine.\n");
    const head = git(repo, "rev-parse", "HEAD");

    const p = await h.projects.onboard({
      host: "local", path: repo, name: "API Server",
      settings: { merge: "local", max_iterations: 6, secrets: ["GITHUB_TOKEN"] },
      checks: ["bun test", "  ", "bunx tsc --noEmit"],
    });
    expect(p.slug).toBe("api-server");
    expect(p.name).toBe("API Server");
    expect(p.status).toBe("ok");
    expect(p.repo).toBe("acme/api");
    expect(p.settings).toMatchObject({ merge: "local", max_iterations: 6, base_branch: "trunk", secrets: ["GITHUB_TOKEN"] });
    expect(p.settings!.runner).toEqual({ harness: "claude-code", model: "opus", effort: "high" });

    expect(readFileSync(join(repo, ".factory", "steps", "01-plan.md"), "utf8")).toContain("Mine.");
    expect(existsSync(join(repo, ".factory", "steps", "02-build.md"))).toBe(true);
    expect(existsSync(join(repo, ".factory", ".gitignore"))).toBe(true);
    const pm = parseMd(readFileSync(join(repo, ".factory", "project.md"), "utf8"));
    expect(pm.body).toContain("Template body.");
    expect(pm.data.runner).toBe("claude-code/opus/high");
    const checks = readFileSync(join(repo, ".factory", "checks.md"), "utf8");
    expect(checks).toContain("Run from the repo root.");
    expect(checks).toContain("```sh\nbun test\nbunx tsc --noEmit\n```");
    expect(await h.projects.checks("api-server")).toEqual(["bun test", "bunx tsc --noEmit"]);

    const reg = parseMd(readFileSync(join(h.home, "projects", "api-server.md"), "utf8")).data;
    expect(reg).toMatchObject({ name: "API Server", slug: "api-server", host: "local", path: repo, repo: "acme/api" });
    expect(String(reg.added_at)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(h.events).toContainEqual({ type: "project", project: "api-server" });
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "status", "--porcelain")).toContain(".factory/");
  });

  it("copies no template files into a repo that already has its own pipeline (.factory/project.md)", async () => {
    const repo = makeRepo(h.root, "own");
    mkdirSync(join(repo, ".factory", "steps"), { recursive: true });
    writeFileSync(join(repo, ".factory", "project.md"), "---\nmerge: pr\n---\nOwn.\n");
    writeFileSync(join(repo, ".factory", "steps", "03-build.md"), "---\nkind: agent\n---\nOwn build.\n");
    const ins = await h.projects.inspect("local", repo);
    expect(ins.willWrite.filter((x) => x.startsWith(".factory/steps/"))).toEqual([]);
    await h.projects.onboard({ host: "local", path: repo });
    expect(existsSync(join(repo, ".factory", "steps", "01-plan.md"))).toBe(false);
    expect(existsSync(join(repo, ".factory", "steps", "02-build.md"))).toBe(false);
    expect((await h.projects.steps("own")).map((x) => x.file)).toEqual(["03-build.md"]);
  });

  it("keeps a repo's own checks.md and project.md values, refuses duplicates, makes slugs unique", async () => {
    const repo = makeRepo(h.root, "web");
    mkdirSync(join(repo, ".factory"));
    writeFileSync(join(repo, ".factory", "checks.md"), "```sh\nmake ci\n```\n");
    writeFileSync(join(repo, ".factory", "project.md"), "---\nmerge: pr-auto\nbase_branch: develop\ncustom: keep\n---\nOwn body.\n");
    const p = await h.projects.onboard({ host: "local", path: repo, checks: ["ignored"] });
    expect(p.slug).toBe("web");
    expect(p.settings).toMatchObject({ merge: "pr-auto", base_branch: "develop" });
    expect(await h.projects.checks("web")).toEqual(["make ci"]);
    const pm = parseMd(readFileSync(join(repo, ".factory", "project.md"), "utf8"));
    expect(pm.data.custom).toBe("keep");
    expect(pm.body).toBe("Own body.\n");

    expect(await status(h.projects.onboard({ host: "local", path: repo }))).toBe(409);
    const other = makeRepo(join(h.root, "x"), "web");
    expect((await h.projects.onboard({ host: "local", path: other })).slug).toBe("web-2");
  });

  it("uses suggested checks when none are given, and rejects bad requests", async () => {
    const repo = makeRepo(h.root, "cr", { files: { "Cargo.toml": "" } });
    await h.projects.onboard({ host: "local", path: repo });
    expect(await h.projects.checks("cr")).toEqual(["cargo test"]);
    expect(await message(h.projects.onboard({ host: "local", path: join(h.root, "none") }))).toContain("No folder");
    const r2 = makeRepo(h.root, "r2");
    expect(await message(h.projects.onboard({ host: "local", path: r2, settings: { merge: "yolo" as "pr" } }))).toContain("merge");
    expect(existsSync(join(r2, ".factory"))).toBe(false);
  });

  it("works without a template folder", async () => {
    h.cleanup();
    h = setup({ template: {} });
    const repo = makeRepo(h.root, "bare");
    const p = await h.projects.onboard({ host: "local", path: repo });
    expect(p.status).toBe("ok");
    expect(p.settings).toMatchObject({ merge: "pr", base_branch: "main", max_iterations: 4 });
  });
});

describe("list / get / status", () => {
  it("reports ok, missing and unreadable with a helpful error, plus counts", async () => {
    const a = makeRepo(h.root, "a");
    const b = makeRepo(h.root, "b");
    const c = makeRepo(h.root, "c");
    for (const r of [a, b, c]) await h.projects.onboard({ host: "local", path: r });
    await h.s.tasks.create("a", { title: "One" });
    await h.s.tasks.create("a", { title: "Two", status: "doing" });
    h.runs.push(run({ id: "r1", project: "a", task: "two" }), run({ id: "r2", project: "a", task: "x", state: "needs-you" }),
      run({ id: "r3", project: "a", task: "y", state: "waiting-secrets" }), run({ id: "r4", project: "a", task: "z", state: "done" }));
    rmSync(b, { recursive: true });
    writeFileSync(join(c, ".factory", "project.md"), "---\nmerge: sometimes\n---\n");

    const ps = await h.projects.list();
    const by = Object.fromEntries(ps.map((p) => [p.slug, p]));
    expect(by.a.status).toBe("ok");
    expect(by.a.counts).toEqual({ tasks: { ideas: 0, backlog: 1, doing: 1, review: 0, done: 0 }, running: 1, needsYou: 2 });
    expect(by.a.displayPath).toBe(a);
    expect(by.b.status).toBe("missing");
    expect(by.b.error).toContain("No folder");
    expect(by.c.status).toBe("unreadable");
    expect(by.c.error).toContain("merge");

    rmSync(join(c, ".factory"), { recursive: true });
    expect((await h.projects.get("c"))!.error).toContain(".factory/project.md is missing");
    expect(await h.projects.get("zzz")).toBeNull();
    expect(await status(h.projects.require("zzz"))).toBe(404);

    h.engineThrows.on = true;
    expect((await h.projects.get("a"))!.counts.running).toBe(0);
  });

  it("marks projects on unreachable hosts unreadable", async () => {
    mkdirSync(join(h.home, "projects"), { recursive: true });
    writeFileSync(join(h.home, "projects", "far.md"), "---\nname: Far\nslug: far\nhost: devbox\npath: /srv/far\nrepo: null\n---\n");
    const p = (await h.projects.get("far"))!;
    expect(p.status).toBe("unreadable");
    expect(p.error).toContain("devbox");
  });

  it("update renames, remove unregisters without touching the repo", async () => {
    const repo = makeRepo(h.root, "a");
    await h.projects.onboard({ host: "local", path: repo });
    expect((await h.projects.update("a", { name: "Alpha" })).name).toBe("Alpha");
    expect(await status(h.projects.update("a", { name: " " }))).toBe(400);
    await h.projects.remove("a");
    expect(await h.projects.list()).toEqual([]);
    expect(existsSync(join(repo, ".factory", "project.md"))).toBe(true);
    expect(await status(h.projects.remove("a"))).toBe(404);
  });
});

describe("settings", () => {
  beforeEach(async () => { await h.projects.onboard({ host: "local", path: makeRepo(h.root, "p") }); });

  it("validates each field by name and keeps unknown keys and the body", async () => {
    const file = join(h.root, "p", ".factory", "project.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("---\n\n", "extra: 1\n---\n\n"));
    const cases: [Record<string, unknown>, string][] = [
      [{ runner: "gpt/x/high" }, "runner"], [{ merge: "squash" }, "merge"], [{ max_iterations: 0 }, "max_iterations"],
      [{ goal_max_iterations: 1.5 }, "goal_max_iterations"], [{ preflight: "none" }, "preflight"],
      [{ secrets: ["lower"] }, "secrets"], [{ base_branch: "a b" }, "base_branch"],
    ];
    for (const [patch, field] of cases) {
      const m = await message(h.projects.saveSettings("p", patch));
      expect(m.startsWith(field + ":")).toBe(true);
    }
    const out = await h.projects.saveSettings("p", { runner: { harness: "codex", model: "default", effort: "xhigh" }, secrets: ["A_KEY", "A_KEY"] });
    expect(out.runner).toEqual({ harness: "codex", model: "default", effort: "xhigh" });
    expect(out.secrets).toEqual(["A_KEY"]);
    const doc = parseMd(readFileSync(file, "utf8"));
    expect(doc.data.extra).toBe(1);
    expect(doc.data.runner).toBe("codex/default/xhigh");
    expect(doc.body).toContain("Template body.");
    expect(await h.projects.settings("p")).toEqual(out);
    expect(await status(h.projects.saveSettings("p", { merge: "nope" as "pr" }))).toBe(400);
  });

  it("a broken project.md is a 409 on read and can be fixed by a save", async () => {
    const file = join(h.root, "p", ".factory", "project.md");
    writeFileSync(file, "---\nmerge: maybe\n---\nbody\n");
    expect(await status(h.projects.settings("p"))).toBe(409);
    expect((await h.projects.saveSettings("p", { merge: "local" })).merge).toBe("local");
  });
});

describe("steps, verify, checks, files", () => {
  beforeEach(async () => { await h.projects.onboard({ host: "local", path: makeRepo(h.root, "p") }); });
  const f = (rel: string) => join(h.root, "p", ".factory", rel);

  it("parses steps in name order, ignores non-step files and reports broken ones", async () => {
    writeFileSync(f("steps/03-verify.md"), "---\nkind: script\nskill: factory-verification\nverdict: [PASS, FAIL]\non_fail: 02-build.md\nsecrets: [GITHUB_TOKEN]\nwhen: goal\nrunner: codex/default/high\nwrites: verify-{iteration}.md\n---\n```sh\nbun test\n```\n");
    writeFileSync(f("steps/04-review.md"), "---\nskills: [a, b]\nskill: c\n---\nReview.\n");
    writeFileSync(f("steps/05-bad.md"), "---\nkind: robot\non_fail: 09-none.md\n---\n");
    writeFileSync(f("steps/06-yaml.md"), "---\nkind: [unclosed\n---\n");
    writeFileSync(f("steps/README.md"), "notes");
    writeFileSync(f("steps/x-01.md"), "nope");
    const steps = await h.projects.steps("p");
    expect(steps.map((s) => s.file)).toEqual(["01-plan.md", "02-build.md", "03-verify.md", "04-review.md", "05-bad.md", "06-yaml.md"]);
    expect(steps[0]).toMatchObject({ name: "plan", kind: "agent", role: "planner", runner: "inherit", writes: "plan.md", when: "always", error: null });
    expect(steps[2]).toMatchObject({
      name: "verify", kind: "script", runner: { harness: "codex", model: "default", effort: "high" }, verdict: ["PASS", "FAIL"],
      on_fail: "02-build.md", skills: ["factory-verification"], secrets: ["GITHUB_TOKEN"], when: "goal", writes: "verify-{iteration}.md", error: null,
    });
    expect(steps[3].skills).toEqual(["c", "a", "b"]);
    expect(steps[3].role).toBe("review");
    expect(steps[4].error).toContain("kind");
    expect(steps[4].error).toContain("09-none.md");
    expect(steps[5].error).toContain("YAML");
  });

  it("reads the verify checklist and checks block", async () => {
    writeFileSync(f("verify.md"), "# Done when\n\n- [ ] Tests pass\n- [x] Lint is clean\nprose\n");
    expect(await h.projects.verifyChecklist("p")).toEqual(["Tests pass", "Lint is clean"]);
    writeFileSync(f("checks.md"), "# C\n\n```sh\n# comment\nbun test \\\n  --bail\n\nbunx tsc\n```\n\n```sh\nnot-this\n```\n");
    expect(await h.projects.checks("p")).toEqual(["bun test --bail", "bunx tsc"]);
    rmSync(f("verify.md"));
    expect(await h.projects.verifyChecklist("p")).toEqual([]);
  });

  it("reads and writes .factory markdown, refusing anything outside it", async () => {
    await h.projects.writeFactoryFile("p", "notes/today.md", "# hi\n");
    expect(await h.projects.readFactoryFile("p", "notes/today.md")).toBe("# hi\n");
    await h.projects.writeFactoryFile("p", "backlog/hand.md", "---\ntitle: Hand\n---\n");
    expect(h.events).toContainEqual({ type: "task", project: "p", task: "hand" });
    for (const bad of ["../x.md", "a/../../x.md", "/etc/x.md", "x.txt", "Upper.md", ".hidden.md", "a//b.md", "worktrees/r/x.md", "run/out.md", "./x.md"]) {
      expect(await status(h.projects.readFactoryFile("p", bad))).toBe(400);
      expect(await status(h.projects.writeFactoryFile("p", bad, "x"))).toBe(400);
    }
    expect(await status(h.projects.readFactoryFile("p", "missing.md"))).toBe(404);
  });
});

describe("withChecks", () => {
  it("replaces the first sh block or appends one", () => {
    expect(withChecks("# C\n\n```sh\nold\n```\ntail\n", ["a", "b"])).toBe("# C\n\n```sh\na\nb\n```\ntail\n");
    expect(withChecks("", ["a"])).toContain("```sh\na\n```\n");
    expect(withChecks("# Mine", [])).toBe("# Mine\n\n```sh\n```\n");
  });
});

describe("HTTP routes", () => {
  const call = (r: Router, method: string, path: string, body?: unknown) =>
    handleApi(r, new Request(`http://127.0.0.1${path}`, {
      method, headers: { host: "127.0.0.1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    })).then(async (res) => ({ status: res!.status, body: await res!.json() }));

  it("serves inspect, onboarding, settings, files, steps and tasks", async () => {
    const r = new Router();
    register(r, h.s);
    const repo = makeRepo(h.root, "web");
    expect((await call(r, "POST", "/api/projects/inspect", { path: repo })).body.isGitRepo).toBe(true);
    expect((await call(r, "POST", "/api/projects", { host: "local", path: repo })).body.slug).toBe("web");
    expect((await call(r, "GET", "/api/projects")).body).toHaveLength(1);
    expect((await call(r, "GET", "/api/projects/web")).body.status).toBe("ok");
    expect((await call(r, "GET", "/api/projects/nope")).status).toBe(404);
    expect((await call(r, "PUT", "/api/projects/web/settings", { max_iterations: "x" })).body.error).toContain("max_iterations");
    expect((await call(r, "PUT", "/api/projects/web/settings", { max_iterations: 9 })).body.max_iterations).toBe(9);
    expect((await call(r, "GET", "/api/projects/web/settings")).body.max_iterations).toBe(9);
    expect((await call(r, "PUT", "/api/projects/web/files?path=verify.md", { text: "- [ ] ok\n" })).status).toBe(200);
    expect((await call(r, "GET", "/api/projects/web/files?path=verify.md")).body).toEqual({ path: "verify.md", text: "- [ ] ok\n" });
    expect((await call(r, "GET", "/api/projects/web/files?path=../x.md")).status).toBe(400);
    expect((await call(r, "GET", "/api/projects/web/steps")).body.map((s: { file: string }) => s.file)).toEqual(["01-plan.md", "02-build.md"]);
    const t = (await call(r, "POST", "/api/projects/web/tasks", { title: "Ship it" })).body;
    expect(t.slug).toBe("ship-it");
    expect((await call(r, "PATCH", "/api/projects/web/tasks/ship-it", { status: "doing" })).body.status).toBe("doing");
    expect((await call(r, "GET", "/api/projects/web/tasks/ship-it")).body.title).toBe("Ship it");
    expect((await call(r, "DELETE", "/api/projects/web/tasks/ship-it")).status).toBe(200);
    expect((await call(r, "GET", "/api/projects/web/tasks/ship-it")).status).toBe(404);
    expect((await call(r, "GET", "/api/projects/web/tasks")).body).toEqual([]);
    expect((await call(r, "PATCH", "/api/projects/web", { name: "Web" })).body.name).toBe("Web");
    expect((await call(r, "DELETE", "/api/projects/web")).status).toBe(200);
    expect((await call(r, "GET", "/api/projects/web/tasks")).status).toBe(404);
  });
});

describe("watchers", () => {
  it("emits task and project events for hand edits and survives the folder going away", async () => {
    h.cleanup();
    h = setup({ watch: true });
    const repo = makeRepo(h.root, "w");
    await h.projects.onboard({ host: "local", path: repo });
    await h.projects.syncWatchers();
    await Bun.sleep(100);
    h.events.length = 0;
    mkdirSync(join(repo, ".factory", "backlog"), { recursive: true });
    writeFileSync(join(repo, ".factory", "backlog", "by-hand.md"), "---\ntitle: By hand\n---\n");
    await waitFor(() => h.events.some((e) => e.type === "task" && e.task === "by-hand"));
    h.events.length = 0;
    writeFileSync(join(repo, ".factory", "verify.md"), "- [ ] new\n");
    await waitFor(() => h.events.some((e) => e.type === "project" && e.project === "w"));

    rmSync(join(repo, ".factory"), { recursive: true });
    await Bun.sleep(400);
    expect((await h.projects.list())[0].status).toBe("missing");
    await h.projects.remove("w");
    await h.projects.syncWatchers();
  });
});

async function waitFor(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await Bun.sleep(25); }
  throw new Error("timed out waiting for condition");
}

describe("parseStep: timeout_minutes", () => {
  it("reads a valid limit and flags a bad one", async () => {
    const { parseStep } = await import("../../server/projects/files.ts");
    const ok = parseStep("05-ci.md", "---\nkind: script\ntimeout_minutes: 150\n---\n```sh\necho hi\n```\n");
    expect(ok.timeout_minutes).toBe(150);
    expect(ok.error).toBeNull();
    const none = parseStep("05-ci.md", "---\nkind: script\n---\n```sh\necho hi\n```\n");
    expect(none.timeout_minutes).toBeNull();
    const bad = parseStep("05-ci.md", "---\nkind: script\ntimeout_minutes: soon\n---\n```sh\necho hi\n```\n");
    expect(bad.error).toContain("timeout_minutes");
  });
});
