// BacklogService against a fake GitHub (an in-memory repo behind a fake `gh`), with the real projects and tasks services.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError, Router, handleApi } from "../../server/core/http.ts";
import { parseMd } from "../../server/core/md.ts";
import { createBacklog, register } from "../../server/projects/index.ts";
import { linkedIssue } from "../../src/shared/model.ts";
import type { GhRunner } from "../../server/inbox/gh.ts";
import { makeRepo, run, setup, type Harness } from "./helpers.ts";

interface Issue {
  number: number; title: string; body: string | null; state: "open" | "closed"; labels: string[]; updated_at: string;
  user: { login: string }; html_url: string; pull_request?: unknown;
}

/** A tiny GitHub for one repo: issues, labels, comments; answers the `gh api` calls the backlog makes. */
function fakeGithub(repo = "acme/web") {
  let clock = Date.parse("2026-12-01T12:00:00Z");
  const tick = () => new Date((clock += 1000)).toISOString().replace(/\.\d+Z$/, "Z");
  const g = {
    issues: new Map<number, Issue>(),
    labels: new Set<string>(),
    comments: [] as { n: number; body: string }[],
    calls: [] as string[][],
    hasIssues: true,
    /** Issues the list endpoint still shows as open (GitHub's list lags a few seconds behind a close). */
    staleOpen: new Set<number>(),
    down: null as null | "missing" | "auth" | "writes",
    next: 1,
    add(p: Partial<Issue> & { title: string }): Issue {
      const n = g.next++;
      const i: Issue = { number: n, body: "", state: "open", labels: ["factory"], updated_at: tick(), user: { login: "mira" },
        html_url: `https://github.com/${repo}/issues/${n}`, ...p };
      g.issues.set(n, i);
      return i;
    },
    edit(n: number, p: Partial<Issue>) { Object.assign(g.issues.get(n)!, p, { updated_at: tick() }); },
    run: (async (args) => {
      g.calls.push(args);
      if (g.down === "missing") return { code: 127, stdout: "", stderr: "gh: command not found" };
      if (g.down === "auth") return { code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" };
      const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
      const nf = { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
      const a = args.slice(1).filter((x) => x !== "--paginate");
      let method = "GET";
      if (a[0] === "-X") { method = a[1]; a.splice(0, 2); }
      const path = a[0];
      const f: Record<string, string> = {};
      const labels: string[] = [];
      for (let i = 1; i < a.length; i += 2) {
        const [k, ...v] = a[i + 1].split("=");
        if (k === "labels[]") labels.push(v.join("=")); else f[k] = v.join("=");
      }
      if (method !== "GET" && g.down === "writes") return { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" };
      const base = `repos/${repo}`;
      if (!path.startsWith(base)) return nf;
      const rest = path.slice(base.length);
      if (rest === "" ) return ok({ full_name: repo, has_issues: g.hasIssues });
      let m = /^\/labels\/(.+)$/.exec(rest);
      if (m && method === "GET") return g.labels.has(decodeURIComponent(m[1])) ? ok({ name: decodeURIComponent(m[1]) }) : nf;
      if (rest === "/labels" && method === "POST") {
        if (g.labels.has(f.name)) return { code: 1, stdout: "", stderr: "gh: Validation Failed (HTTP 422) already_exists" };
        g.labels.add(f.name);
        return ok({ name: f.name });
      }
      m = /^\/issues\?(.*)$/.exec(rest);
      if (m && method === "GET") {
        const q = new URLSearchParams(m[1]);
        const list = [...g.issues.values()]
          .filter((i) => (i.state === q.get("state") || (q.get("state") === "open" && g.staleOpen.has(i.number))) && i.labels.includes(q.get("labels")!))
          .map((i) => (g.staleOpen.has(i.number) ? { ...i, state: "open" } : i));
        const half = Math.ceil(list.length / 2);   // two pages back to back, like --paginate prints them
        return { code: 0, stdout: JSON.stringify(list.slice(0, half)) + JSON.stringify(list.slice(half)), stderr: "" };
      }
      if (rest === "/issues" && method === "POST") {
        for (const l of labels) g.labels.add(l);
        return ok(g.add({ title: f.title, body: f.body, labels, user: { login: "me" } }));
      }
      m = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
      if (m) {
        const i = g.issues.get(Number(m[1]));
        if (!i) return nf;
        if (m[2] && method === "POST") { g.comments.push({ n: i.number, body: f.body }); i.updated_at = tick(); return ok({ id: 1 }); }
        if (method === "PATCH") { if (f.state) i.state = f.state as Issue["state"]; i.updated_at = tick(); return ok(i); }
        return ok(i);
      }
      return nf;
    }) as GhRunner,
  };
  return g;
}

let h: Harness;
let gh: ReturnType<typeof fakeGithub>;
let repoDir: string;
beforeEach(() => {
  h = setup();
  gh = fakeGithub();
  h.s.backlog = createBacklog(h.s, { gh: gh.run, pollSeconds: 0 });
  repoDir = makeRepo(h.root, "web");
});
afterEach(() => h.cleanup());

const onboard = (settings: Record<string, unknown> = { backlog: "github" }) =>
  h.projects.onboard({ host: "local", path: repoDir, settings: settings as never });
const sync = async () => (await h.s.backlog.sync("web"))[0];
const tasks = () => h.s.tasks.list("web");
const bySource = async (n: number) => (await tasks()).find((t) => t.source === `gh#${n}`);
const front = (slug: string) => parseMd(readFileSync(join(repoDir, ".factory", "backlog", `${slug}.md`), "utf8")).data;

async function status(p: Promise<unknown>): Promise<number> {
  try { await p; return 200; } catch (e) { if (e instanceof HttpError) return e.status; throw e; }
}

describe("linkedIssue", () => {
  it("links gh#N cards to this repo's issues only", () => {
    expect(linkedIssue({ source: "gh#4", sourceUrl: "https://github.com/Acme/Web/issues/4/" }, "acme/web")).toBe(4);
    expect(linkedIssue({ source: "gh#4", sourceUrl: null }, "acme/web")).toBe(4);
    expect(linkedIssue({ source: "gh#4", sourceUrl: "https://github.com/acme/web/pull/4" }, "acme/web")).toBeNull();
    expect(linkedIssue({ source: "gh#4", sourceUrl: "https://github.com/acme/other/issues/4" }, "acme/web")).toBeNull();
    expect(linkedIssue({ source: "gh#4", sourceUrl: null }, null)).toBeNull();
    expect(linkedIssue({ source: "jira-4", sourceUrl: null }, "acme/web")).toBeNull();
  });
});

describe("onboarding with a GitHub issues backlog", () => {
  it("writes backlog settings, creates the label, and syncs right away", async () => {
    gh.add({ title: "Dark mode", body: "Add a toggle" });
    const p = await onboard({ backlog: "github", backlog_label: "agent-ready" });
    expect(p.settings?.backlog).toBe("github");
    expect(p.settings?.backlog_label).toBe("agent-ready");
    const pm = parseMd(readFileSync(join(repoDir, ".factory", "project.md"), "utf8")).data;
    expect(pm.backlog).toBe("github");
    expect(pm.backlog_label).toBe("agent-ready");
    expect(gh.labels.has("agent-ready")).toBe(true);
    await sync();   // joins the sync onboarding kicked off
    expect(await bySource(1)).toBeUndefined();   // labelled "factory", not "agent-ready"
  });

  it("defaults to the local backlog and never calls gh", async () => {
    const p = await onboard({});
    expect(p.settings?.backlog).toBe("local");
    expect(p.settings?.backlog_label).toBe("factory");
    expect(gh.calls).toHaveLength(0);
    expect((await sync()).source).toBe("local");
    expect(gh.calls).toHaveLength(0);
  });

  it("refuses GitHub issues without a GitHub remote, without gh access, or with issues off", async () => {
    repoDir = makeRepo(h.root, "nogh", { origin: null });
    expect(await status(onboard())).toBe(400);
    repoDir = makeRepo(h.root, "web2", { origin: "git@github.com:acme/web.git" });
    gh.down = "auth";
    expect(await status(onboard())).toBe(400);
    gh.down = null;
    gh.hasIssues = false;
    expect(await status(onboard())).toBe(400);
    expect(await h.projects.list()).toHaveLength(0);
  });

  it("validates the label", async () => {
    expect(await status(onboard({ backlog: "github", backlog_label: "a,b" }))).toBe(400);
    expect(await status(onboard({ backlog: "jira" }))).toBe(400);
  });

  it("turning it on later in settings prepares the repo and syncs", async () => {
    await onboard({});
    gh.add({ title: "From GitHub" });
    await h.projects.saveSettings("web", { backlog: "github" });
    await sync();
    expect((await bySource(1))?.status).toBe("backlog");
  });
});

describe("sync: issues → cards", () => {
  beforeEach(async () => { await onboard(); await sync(); });

  it("adds a Backlog card per open labelled issue, ignoring PRs, other labels and closed issues, without duplicates", async () => {
    gh.add({ title: "Dark mode", body: "Add a **toggle**\r\n\r\nplease" });
    gh.add({ title: "A PR", pull_request: {} });
    gh.add({ title: "Unlabelled", labels: [] });
    gh.add({ title: "Old", state: "closed" });
    const st = await sync();
    expect(st.error).toBeNull();
    expect(st.last).toEqual({ added: 1, updated: 0, closed: 0, published: 0 });
    const t = (await bySource(1))!;
    expect(t.title).toBe("Dark mode");
    expect(t.status).toBe("backlog");
    expect(t.body.trim()).toBe("Add a **toggle**\n\nplease");
    expect(t.sourceUrl).toBe("https://github.com/acme/web/issues/1");
    expect(t.author).toBe("mira");
    await sync();
    expect((await tasks()).filter((x) => x.source === "gh#1")).toHaveLength(1);
    expect(st.last_sync_at).not.toBeNull();
  });

  it("copies GitHub edits to the card, but keeps a local edit while the issue is unchanged", async () => {
    gh.add({ title: "Dark mode", body: "v1" });
    await sync();
    gh.edit(1, { title: "Dark mode toggle", body: "v2" });
    expect((await sync()).last?.updated).toBe(1);
    let t = (await bySource(1))!;
    expect(t.title).toBe("Dark mode toggle");
    expect(t.body.trim()).toBe("v2");
    await h.s.tasks.patch("web", t.slug, { body: "v2\n\n## Done when\n\n- [ ] it works\n" });
    await sync();
    t = (await bySource(1))!;
    expect(t.doneWhen).toEqual(["it works"]);
  });

  it("moves a card to Done when its issue closes, unless a run is on it", async () => {
    gh.add({ title: "One" });
    gh.add({ title: "Two" });
    await sync();
    const two = (await bySource(2))!;
    h.runs.push(run({ id: "r2", project: "web", task: two.slug, state: "running" }));
    gh.edit(1, { state: "closed" });
    gh.edit(2, { state: "closed" });
    await sync();
    expect((await bySource(1))?.status).toBe("done");
    expect((await bySource(2))?.status).toBe("backlog");
    expect(gh.comments).toHaveLength(0);   // we didn't close it, so no comment
  });

  it("leaves an inbox card that points at a pull request or another repo alone", async () => {
    gh.add({ title: "Issue 1" });
    await sync();
    gh.edit(1, { state: "closed" });
    const pr = await h.s.tasks.create("web", { title: "Review PR 1", source: "gh#1", sourceUrl: "https://github.com/acme/web/pull/1" });
    const other = await h.s.tasks.create("web", { title: "Other repo", source: "gh#1", sourceUrl: "https://github.com/acme/other/issues/1" });
    await sync();
    expect((await h.s.tasks.get("web", pr.slug))?.status).toBe("backlog");
    expect((await h.s.tasks.get("web", other.slug))?.status).toBe("backlog");
  });

  it("reports gh failures in the status instead of throwing", async () => {
    gh.down = "missing";
    const st = await sync();
    expect(st.error).toContain("not installed");
    expect(st.syncing).toBe(false);
    expect((await h.s.backlog.status("web")).error).toContain("not installed");
  });
});

describe("cards → issues", () => {
  beforeEach(async () => { await onboard(); await sync(); });

  it("opens a labelled issue for a card made in the app and links the card", async () => {
    const r = new Router();
    register(r, h.s);
    const res = await handleApi(r, new Request("http://127.0.0.1/api/projects/web/tasks", {
      method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" },
      body: JSON.stringify({ title: "Add --version", body: "Print the version", meta: { status: "done" } }),
    }));
    const t = await res!.json();
    expect(t.source).toBe("gh#1");
    expect(t.sourceUrl).toBe("https://github.com/acme/web/issues/1");
    const issue = gh.issues.get(1)!;
    expect(issue.title).toBe("Add --version");
    expect(issue.body).toBe("Print the version");
    expect(issue.labels).toEqual(["factory"]);
    expect(front(t.slug).status).toBe("backlog");   // meta from the client is ignored
    await sync();
    expect((await tasks()).filter((x) => x.source === "gh#1")).toHaveLength(1);   // no second card for its own issue
  });

  it("retries a failed issue on the next sync", async () => {
    gh.down = "writes";
    const t = await h.s.backlog.afterCreate("web", await h.s.tasks.create("web", { title: "Later" }));
    expect(t.source).toBeNull();
    expect(front(t.slug).issue_pending).toBe(true);
    expect((await h.s.backlog.status("web")).error).toContain("retried on the next sync");
    gh.down = null;
    expect((await sync()).last?.published).toBe(1);
    expect((await h.s.tasks.get("web", t.slug))?.source).toBe("gh#1");
    expect(front(t.slug).issue_pending).toBeUndefined();
  });

  it("closes the issue once when its card is done, and reopening sends the card back to Backlog", async () => {
    gh.add({ title: "Ship it" });
    await sync();
    const t = (await bySource(1))!;
    h.runs.push(run({ id: "r1", project: "web", task: t.slug, state: "done", pr: { number: 7, url: "https://github.com/acme/web/pull/7" } }));
    await h.s.tasks.patch("web", t.slug, { status: "done" });
    expect((await sync()).last?.closed).toBe(1);
    expect(gh.issues.get(1)!.state).toBe("closed");
    expect(gh.comments).toHaveLength(1);
    expect(gh.comments[0].body).toContain("r1");
    expect(gh.comments[0].body).toContain("https://github.com/acme/web/pull/7");
    await sync();
    expect(gh.comments).toHaveLength(1);
    gh.edit(1, { state: "open" });
    await sync();
    expect((await bySource(1))?.status).toBe("backlog");
    expect(gh.comments).toHaveLength(1);
  });

  it("a list that still shows the just-closed issue as open neither reopens the card nor closes the issue twice", async () => {
    gh.add({ title: "Ship it" });
    await sync();
    const t = (await bySource(1))!;
    await h.s.tasks.patch("web", t.slug, { status: "done" });
    await sync();
    expect(gh.issues.get(1)!.state).toBe("closed");
    gh.staleOpen.add(1);
    await sync();
    expect((await bySource(1))?.status).toBe("done");
    expect(gh.comments).toHaveLength(1);
    // A card made done while the issue was closed elsewhere and the list is stale: no comment, no close call.
    gh.add({ title: "Two", state: "closed" });
    gh.staleOpen.add(2);
    await sync();
    const two = (await bySource(2))!;
    await h.s.tasks.patch("web", two.slug, { status: "done" });
    await sync();
    expect(gh.comments).toHaveLength(1);
    expect(front(two.slug).issue_closed_at).toBeDefined();
  });

  it("does nothing for a local-backlog project", async () => {
    writeFileSync(join(repoDir, ".factory", "project.md"), "---\nbacklog: local\n---\n");
    const t = await h.s.backlog.afterCreate("web", await h.s.tasks.create("web", { title: "Stay local" }));
    expect(t.source).toBeNull();
    expect(gh.issues.size).toBe(0);
  });
});
