import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBus } from "../../server/core/bus.ts";
import { handleApi, Router } from "../../server/core/http.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Harness, HarnessRegistry, Services } from "../../server/core/services.ts";
import { createHosts, localConn, register, remoteCommand, shq, sshArgs, sshConn } from "../../server/hosts/index.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-hosts-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function services(home: string): Services {
  const s = { paths: makePaths(home), bus: makeBus(), port: 4555 } as Services;
  s.hosts = createHosts(s);
  const h = (bin: string): Harness => ({ info: () => { throw new Error("n/a"); }, command: () => [], parse: () => [], versionCommand: () => [bin, "--version"] });
  s.harnesses = {
    get: (id) => h(id === "claude-code" ? "sh" : "definitely-missing-xyz"),
    ids: () => ["claude-code", "codex", "antigravity"],
    list: async () => [], parseRunner: () => null, formatRunner: () => "",
  } as HarnessRegistry;
  return s;
}

describe("local connection", () => {
  const c = localConn({ name: "local", kind: "local" });
  it("execs with cwd, env, stdin and reports exit codes", async () => {
    const r = await c.exec(["sh", "-c", 'pwd; echo "$FOO"; cat; exit 3'], { cwd: root, env: { FOO: "bar" }, stdin: "in\n" });
    expect(r.code).toBe(3);
    expect(r.stdout.split("\n")).toEqual([root, "bar", "in"]);
    expect((await c.exec(["definitely-missing-xyz"])).code).not.toBe(0);
  });
  it("spawns with line callbacks and kills the process group", async () => {
    const p = c.spawn(["sh", "-c", "echo one; echo two >&2; sleep 30 & wait"]);
    const out: string[] = [];
    const err: string[] = [];
    p.onStdoutLine((l) => out.push(l));
    p.onStderrLine((l) => err.push(l));
    await Bun.sleep(200);
    const t0 = Date.now();
    p.kill();
    await p.exited;
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(out).toEqual(["one"]);
    expect(err).toEqual(["two"]);
  });
  it("times out", async () => {
    const r = await c.exec(["sleep", "10"], { timeoutMs: 200 });
    expect(r.code).not.toBe(0);
  });
  it("does file ops", async () => {
    const f = join(root, "a", "b", "c.txt");
    expect(await c.readFile(f)).toBeNull();
    await c.writeFile(f, "hi\n");
    expect(await c.readFile(f)).toBe("hi\n");
    expect(await c.exists(f)).toBe(true);
    expect(await c.listDir(join(root, "a", "b"))).toEqual(["c.txt"]);
    expect(await c.listDir(join(root, "nope"))).toEqual([]);
    await c.remove(join(root, "a"));
    expect(await c.exists(f)).toBe(false);
    expect(c.serverUrl(4317)).toBe("http://127.0.0.1:4317");
  });
});

describe("ssh connection", () => {
  const bin = join(root, "fakebin");
  const log = join(root, "ssh.log");
  let oldPath = "";
  beforeAll(() => {
    mkdirSync(bin, { recursive: true });
    // A fake ssh: logs its argv, then runs the remote command string locally.
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nfor last; do :; done\nexec sh -c "$last"\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    oldPath = process.env.PATH ?? "";
    process.env.PATH = `${bin}:${oldPath}`;
  });
  afterAll(() => { process.env.PATH = oldPath; });

  it("quotes words and builds one remote command", () => {
    expect(shq("plain/path-1.txt")).toBe("plain/path-1.txt");
    expect(shq("it's here")).toBe(`'it'\\''s here'`);
    const cmd = remoteCommand(["echo", "a b"], { cwd: "/tmp/x y", env: { A: "1 2", PATH: "/ignored", "BAD-KEY": "x" } });
    expect(cmd).toContain(`export A='1 2'`);
    expect(cmd).not.toContain("/ignored");
    expect(cmd).not.toContain("BAD-KEY");
    expect(cmd).toContain(`cd '/tmp/x y'`);
    expect(cmd.endsWith(`exec echo 'a b'`)).toBe(true);
    expect(sshArgs({ name: "d", kind: "ssh", ssh: "me@box", port: 2222 }, "true")).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-p", "2222", "me@box", "--", "true"]);
    expect(() => sshArgs({ name: "d", kind: "ssh", ssh: "-oProxyCommand=evil" }, "true")).toThrow("bad ssh target");
  });

  it("runs exec, spawn (with a reverse tunnel) and file ops over ssh", async () => {
    const c = sshConn({ name: "box", kind: "ssh", ssh: "me@box" }, () => 4555);
    const r = await c.exec(["sh", "-c", 'echo "$X"; cat'], { env: { X: "it's" }, stdin: "piped" });
    expect(r.stdout).toBe("it's\npiped");
    const f = join(root, "remote", "dir", "f.md");
    expect(await c.readFile(f)).toBeNull();
    await c.writeFile(f, "line1\nline2\n");
    expect(await c.readFile(f)).toBe("line1\nline2\n");
    expect(await c.exists(f)).toBe(true);
    expect(await c.listDir(join(root, "remote", "dir"))).toEqual(["f.md"]);
    expect(await c.listDir(join(root, "remote", "missing"))).toEqual([]);
    await c.remove(join(root, "remote"));
    expect(await c.exists(f)).toBe(false);

    const p = c.spawn(["echo", "hello"], { cwd: root });
    const lines: string[] = [];
    p.onStdoutLine((l) => lines.push(l));
    expect(await p.exited).toBe(0);
    expect(lines).toEqual(["hello"]);
    const logged = readFileSync(log, "utf8");
    expect(logged).toContain("-R 4555:127.0.0.1:4555 me@box --");
    expect(logged).toContain("BatchMode=yes");
  });
});

describe("host registry", () => {
  const home = join(root, "home");
  const s = services(home);

  it("always has local", async () => {
    expect((await s.hosts.list()).map((h) => h.name)).toEqual(["local"]);
    expect((await s.hosts.get("local"))!.kind).toBe("local");
    await expect(s.hosts.remove("local")).rejects.toThrow("cannot be removed");
  });

  it("adds, updates and removes ssh hosts, with validation", async () => {
    await expect(s.hosts.upsert({ name: "Bad Name", kind: "ssh", ssh: "a@b" })).rejects.toThrow("host name");
    await expect(s.hosts.upsert({ name: "box", kind: "ssh", ssh: "-oProxyCommand=x" })).rejects.toThrow("ssh target");
    await expect(s.hosts.upsert({ name: "box", kind: "local" })).rejects.toThrow("kind ssh");
    const h = await s.hosts.upsert({ name: "devbox", kind: "ssh", ssh: "me@devbox", port: 22, label: "devbox" });
    expect(h).toMatchObject({ name: "devbox", kind: "ssh", ssh: "me@devbox", port: 22, status: "unknown" });
    expect(existsSync(join(home, "hosts", "devbox.md"))).toBe(true);
    expect((await s.hosts.list()).map((x) => x.name)).toEqual(["local", "devbox"]);
    await s.hosts.upsert({ name: "devbox", label: "the box" } as never);
    expect((await s.hosts.get("devbox"))!.label).toBe("the box");
    await s.hosts.remove("devbox");
    expect(await s.hosts.get("devbox")).toBeNull();
  });

  it("checks local: harness versions saved on the host file", async () => {
    const h = await s.hosts.check("local");
    expect(h.status).toBe("ok");
    expect(h.harnesses!["claude-code"]!.installed).toBe(true);   // the fake registry maps it to `sh --version`
    expect(h.harnesses!.codex!.installed).toBe(false);
    expect(h.checked_at).toBeTruthy();
    expect((await s.hosts.get("local"))!.harnesses!.codex!.installed).toBe(false);
  });

  it("serves /api/hosts", async () => {
    const r = new Router();
    register(r, s);
    const call = (method: string, path: string, body?: unknown) =>
      handleApi(r, new Request(`http://127.0.0.1:4555${path}`, { method, headers: { host: "127.0.0.1:4555", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
    expect((await (await call("GET", "/api/hosts"))!.json()).map((h: { name: string }) => h.name)).toEqual(["local"]);
    const created = await call("POST", "/api/hosts", { name: "box2", ssh: "u@box2" });
    expect(created!.status).toBe(200);
    expect((await call("POST", "/api/hosts", { name: "box2", ssh: "u@box2" }))!.status).toBe(409);
    const patched = await (await call("PATCH", "/api/hosts/box2", { label: "Box 2", kind: "local" }))!.json();
    expect(patched).toMatchObject({ name: "box2", kind: "ssh", label: "Box 2" });
    expect((await call("DELETE", "/api/hosts/box2"))!.status).toBe(200);
    expect((await call("DELETE", "/api/hosts/box2"))!.status).toBe(404);
  });
});
