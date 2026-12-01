import { describe, expect, it } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InboxItem } from "../../src/shared/model.ts";
import { Router, handleApi } from "../../server/core/http.ts";
import { parseMd } from "../../server/core/md.ts";
import { createInbox, register, runMessage } from "../../server/inbox/index.ts";
import { parseJsonStream } from "../../server/inbox/gh.ts";
import { fakeGh, fakeServices, run } from "./fakes.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");

function setup() {
  const w = fakeServices();
  const gh = fakeGh();
  const inbox = createInbox(w.s, { gh: gh.run, now: () => NOW });
  w.s.inbox = inbox;
  return { w, gh, inbox };
}
const byId = (items: InboxItem[], id: string) => {
  const it = items.find((x) => x.id === id);
  if (!it) throw new Error(`no ${id}`);
  return it;
};

describe("parseJsonStream", () => {
  it("splits back-to-back paginated JSON documents", () => {
    expect(parseJsonStream(`[{"a":"]["}]\n[{"b":2}]`)).toEqual([[{ a: "][" }], [{ b: 2 }]]);
    expect(parseJsonStream("[]")).toEqual([[]]);
  });
});

describe("InboxService.sync", () => {
  it("classifies notifications, builds threads and writes one markdown file per item", async () => {
    const { w, inbox } = setup();
    w.runs = [run({ id: "api-server-run-1", project: "api-server", task: "antigravity-adapter", pr: { number: 44, url: "https://github.com/acme/api-server/pull/44" } })];
    const r = await inbox.sync();
    expect(r).toEqual({ added: 5, updated: 0, error: null });
    const items = await inbox.list();
    expect(items.map((i) => i.id)).toEqual(["gh-1001", "gh-1002", "gh-1003", "gh-1004", "gh-1005"]);

    const review = byId(items, "gh-1001");
    expect(review).toMatchObject({
      kind: "review", repo: "acme/api-server", ref: "PR #44", author: "mira-k", title: "Provider adapter",
      url: "https://github.com/acme/api-server/pull/44#pullrequestreview-502",
      unread: true, done: false, project: "api-server", run: "api-server-run-1", task: "antigravity-adapter",
      updated_at: "2026-12-01T10:00:00Z",
    });
    expect(review.body).toContain("Two things before this can land.");
    expect(review.body).toContain("src/provider.ts:88: This retries forever");
    expect(review.excerpt.length).toBeLessThanOrEqual(200);
    // Oldest first; the envelope-only COMMENTED review is left out, its inline comment stays.
    expect(review.thread.map((m) => [m.author, m.what, m.file])).toEqual([
      ["me", "opened", null],
      ["mira-k", "commented", "src/a.ts:3"],
      ["me", "commented", null],
      ["mira-k", "commented", "src/provider.ts:88"],
      ["mira-k", "requested changes", null],
    ]);

    expect(byId(items, "gh-1002")).toMatchObject({ kind: "approved", author: "sam", ref: "PR #45", body: "LGTM", project: "api-server", run: null });
    expect(byId(items, "gh-1003")).toMatchObject({ kind: "issue", ref: "#212", author: "dana", unread: false, project: null, url: "https://github.com/acme/web/issues/212" });
    expect(byId(items, "gh-1003").body).toContain("empty config");
    expect(byId(items, "gh-1004")).toMatchObject({ kind: "mention", ref: "#213", author: "dana", body: "@me can you take this one?" });
    expect(byId(items, "gh-1005")).toMatchObject({ kind: "ci", ref: "CI", url: "https://github.com/acme/api-server/actions", project: "api-server" });

    const file = await readFile(join(w.s.paths.inbox, "gh-1001.md"), "utf8");
    const doc = parseMd<Record<string, unknown>>(file);
    expect(doc.data).toMatchObject({ id: "gh-1001", kind: "review", repo: "acme/api-server", ref: "PR #44", unread: true, done: false, project: "api-server", task: "antigravity-adapter" });
    expect(doc.body).toContain("Two things before this can land.");
    expect(w.events).toContainEqual({ type: "inbox" });
  });

  it("only fetches details again for threads with new activity", async () => {
    const { gh, inbox } = setup();
    await inbox.sync();
    gh.calls.length = 0;
    expect(await inbox.sync()).toEqual({ added: 0, updated: 0, error: null });
    expect(gh.calls.every((a) => a.some((x) => x.startsWith("notifications?")))).toBe(true);
    expect(gh.calls.length).toBe(2);
  });

  it("keeps local read/done across syncs and reopens a thread on new activity", async () => {
    const { w, gh, inbox } = setup();
    await inbox.sync();
    const read = await inbox.markRead("gh-1002");
    expect(read.unread).toBe(false);
    expect(gh.patched).toEqual(["1002"]);
    const done = await inbox.markDone("gh-1001");
    expect(done).toMatchObject({ done: true, unread: false });
    expect(gh.patched).toEqual(["1002", "1001"]);

    // GitHub still reports 1002 unread (say the PATCH was lost): the local read state wins.
    gh.fx.notifications.find((n) => n.id === "1002")!.unread = true;
    await inbox.sync();
    let items = await inbox.list();
    expect(byId(items, "gh-1002").unread).toBe(false);
    expect(byId(items, "gh-1001")).toMatchObject({ done: true, unread: false });

    // New activity on the done thread brings it back.
    const n = gh.fx.notifications.find((x) => x.id === "1001")!;
    n.updated_at = "2026-12-01T11:00:00Z";
    n.unread = true;
    w.events.length = 0;
    expect(await inbox.sync()).toMatchObject({ added: 0, updated: 1, error: null });
    items = await inbox.list();
    expect(byId(items, "gh-1001")).toMatchObject({ done: false, unread: true, updated_at: "2026-12-01T11:00:00Z" });
    expect(w.events).toEqual([{ type: "inbox" }]);
  });

  it("follows threads read on GitHub", async () => {
    const { gh, inbox } = setup();
    await inbox.sync();
    gh.fx.notifications.find((n) => n.id === "1004")!.unread = false;
    expect((await inbox.sync()).updated).toBe(1);
    expect(byId(await inbox.list(), "gh-1004").unread).toBe(false);
    expect(gh.patched).toEqual([]);
  });

  it("keeps unknown front matter keys and hand edits on rewrite", async () => {
    const { gh, inbox, w } = setup();
    await inbox.sync();
    const path = join(w.s.paths.inbox, "gh-1002.md");
    await writeFile(path, (await readFile(path, "utf8")).replace("---\n", "---\nnote: keep me\n"));
    gh.fx.notifications.find((n) => n.id === "1002")!.updated_at = "2026-12-01T11:30:00Z";
    await inbox.sync();
    expect(parseMd<Record<string, unknown>>(await readFile(path, "utf8")).data.note).toBe("keep me");
  });

  it("links an issue to the task that came from it", async () => {
    const { w, inbox } = setup();
    w.projects.push((await import("./fakes.ts")).project("web", "acme/web"));
    w.tasks.push({ slug: "fix-empty-config", project: "web", source: "gh#212" } as never);
    await inbox.sync();
    expect(byId(await inbox.list(), "gh-1003")).toMatchObject({ project: "web", task: "fix-empty-config", run: null });
  });

  it("reports a missing or unauthenticated gh and still lists what it has", async () => {
    const { gh, inbox } = setup();
    await inbox.sync();
    gh.mode = "missing";
    expect((await inbox.sync()).error).toMatch(/not installed/);
    expect((await inbox.list()).length).toBe(5);
    gh.mode = "unauthenticated";
    expect((await inbox.sync()).error).toMatch(/gh auth login/);
    const fresh = setup();
    fresh.gh.mode = "unauthenticated";
    expect(await fresh.inbox.sync()).toMatchObject({ added: 0, updated: 0, error: "gh is not authenticated. Run `gh auth login`." });
    expect(await fresh.inbox.list()).toEqual([]);
  });
});

describe("InboxService actions", () => {
  it("makes a backlog task from an item", async () => {
    const { w, inbox } = setup();
    await inbox.sync();
    const t = await inbox.toTask("gh-1002");
    expect(t.slug).toBe("task-1");
    expect(w.created).toEqual([{
      project: "api-server",
      t: {
        title: "Retry budget", sourceUrl: "https://github.com/acme/api-server/pull/45#pullrequestreview-601", source: "gh#45", author: "sam",
        body: "LGTM\n\nFrom PR #45 in acme/api-server: https://github.com/acme/api-server/pull/45#pullrequestreview-601",
      },
    }]);
    expect(byId(await inbox.list(), "gh-1002")).toMatchObject({ task: "task-1", project: "api-server", unread: false });
  });

  it("needs a project for repos that are not registered", async () => {
    const { w, inbox } = setup();
    await inbox.sync();
    await expect(inbox.toTask("gh-1003")).rejects.toThrow(/not a registered project/);
    await expect(inbox.toTask("gh-1003", "nope")).rejects.toThrow(/No project/);
    const t = await inbox.toTask("gh-1003", "api-server");
    expect(t.project).toBe("api-server");
    expect(w.created[0].t.source).toBe("gh#212");
  });

  it("sends the thread to the linked run", async () => {
    const { w, inbox, gh } = setup();
    w.runs = [run({ id: "api-server-run-1", project: "api-server", task: "adapter", pr: { number: 44, url: "" } })];
    await inbox.sync();
    const r = await inbox.send("gh-1001");
    expect(r.id).toBe("api-server-run-1");
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0].run).toBe("api-server-run-1");
    expect(w.messages[0].text).toContain("GitHub review (changes requested) on PR #44 in acme/api-server from @mira-k");
    expect(w.messages[0].text).toContain("@mira-k commented on src/provider.ts:88");
    expect(w.messages[0].text).toContain("> This retries forever when the provider is down.");
    expect(gh.patched).toEqual(["1001"]);
    await expect(inbox.send("gh-1002")).rejects.toThrow(/No run/);
  });

  it("404s unknown and malformed ids", async () => {
    const { inbox } = setup();
    await expect(inbox.markRead("gh-999")).rejects.toThrow(/No such inbox item/);
    await expect(inbox.markDone("../settings")).rejects.toThrow(/No such inbox item/);
  });

  it("runMessage falls back to the body without a thread", () => {
    const text = runMessage({ id: "x", kind: "ci", repo: "a/b", ref: "CI", url: "u", author: "", title: "t", excerpt: "", body: "failed", thread: [], unread: true, done: false, project: null, task: null, run: null, updated_at: "" });
    expect(text).toBe("GitHub ci on CI in a/b: u\n\nfailed\n");
  });
});

describe("polling", () => {
  it("syncs on start, honours inbox.poll_seconds: 0, and stops", async () => {
    const { w, gh, inbox } = setup();
    inbox.start();
    await Bun.sleep(30);
    inbox.stop();
    expect(gh.calls.some((a) => a.includes("user"))).toBe(true);

    const w2 = fakeServices();
    await writeFile(w2.s.paths.settings, "---\ninbox:\n  poll_seconds: 0\n---\n");
    const gh2 = fakeGh();
    const off = createInbox(w2.s, { gh: gh2.run });
    off.start();
    await Bun.sleep(30);
    off.stop();
    expect(gh2.calls).toEqual([]);
    void w;
  });
});

describe("routes", () => {
  it("serves /api/inbox*", async () => {
    const { w, inbox } = setup();
    const r = new Router();
    register(r, w.s);
    const call = (method: string, path: string, body?: unknown) => handleApi(r, new Request(`http://127.0.0.1:4317${path}`, {
      method, headers: { host: "127.0.0.1:4317", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }));
    expect(await (await call("POST", "/api/inbox/sync", {}))!.json()).toEqual({ added: 5, updated: 0, error: null });
    const list = await (await call("GET", "/api/inbox"))!.json() as InboxItem[];
    expect(list).toHaveLength(5);
    expect((await (await call("GET", "/api/inbox/gh-1004"))!.json() as InboxItem).kind).toBe("mention");
    expect((await call("GET", "/api/inbox/gh-0"))!.status).toBe(404);
    expect((await (await call("POST", "/api/inbox/gh-1004/read", {}))!.json() as InboxItem).unread).toBe(false);
    expect((await (await call("POST", "/api/inbox/gh-1004/done", {}))!.json() as InboxItem).done).toBe(true);
    expect((await call("POST", "/api/inbox/gh-1003/task", {}))!.status).toBe(400);
    expect((await call("POST", "/api/inbox/gh-1003/task", { project: 3 }))!.status).toBe(400);
    expect((await (await call("POST", "/api/inbox/gh-1003/task", { project: "api-server" }))!.json() as { slug: string }).slug).toBe("task-1");
    expect((await call("POST", "/api/inbox/gh-1002/send", {}))!.status).toBe(409);
    void inbox;
  });
});
