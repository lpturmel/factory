import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBus } from "../../server/core/bus.ts";
import { handleApi, Router } from "../../server/core/http.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Harness, HarnessRegistry, HostConn, Services } from "../../server/core/services.ts";
import { createHosts, localConn, register, remoteInvocation, remoteScript, shq, spawnProc, sshArgs, sshConn } from "../../server/hosts/index.ts";
import { RUN_ENV, runProc } from "../../server/hosts/proc.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-hosts-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function services(home: string): Services {
  const s = { paths: makePaths(home), bus: makeBus(), port: 4555, agentPort: 4556 } as Services;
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
  it("reads bytes of regular files only, up to a limit", async () => {
    await expectReadBytes(c, join(root, "bytes-local"));
  });
});

/** readBytes: every byte value round-trips; missing, a directory, a symlink or a file over the limit is null. */
async function expectReadBytes(c: HostConn, dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  writeFileSync(join(dir, "all.bin"), all);
  symlinkSync(join(dir, "all.bin"), join(dir, "link.bin"));
  expect([...(await c.readBytes(join(dir, "all.bin"), 256))!]).toEqual([...all]);
  expect(await c.readBytes(join(dir, "all.bin"), 255)).toBeNull();
  expect(await c.readBytes(join(dir, "link.bin"), 1024)).toBeNull();
  expect(await c.readBytes(join(dir, "missing.bin"), 1024)).toBeNull();
  expect(await c.readBytes(dir, 1024)).toBeNull();
}

describe("ssh connection", () => {
  const bin = join(root, "fakebin");
  const log = join(root, "ssh.log");
  const calls = join(root, "ssh-calls");
  let oldPath = "";
  beforeAll(() => {
    mkdirSync(bin, { recursive: true });
    mkdirSync(calls, { recursive: true });
    // A fake ssh: logs its argv (one line, and NUL-separated per call) and its stdin, then runs the
    // remote command string the way sshd does: `$FAKE_SSH_SHELL -c "<string>"` (sh unless told).
    writeFileSync(join(bin, "ssh"), [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${log}'`,
      `n=$(ls '${calls}' | grep -c argv)`,
      `printf '%s\\0' "$@" > '${calls}'/$n.argv`,
      `cat > '${calls}'/$n.stdin`,
      "for last; do :; done",
      `exec "\${FAKE_SSH_SHELL:-sh}" -c "$last" < '${calls}'/$n.stdin`,
      "",
    ].join("\n"));
    chmodSync(join(bin, "ssh"), 0o755);
    oldPath = process.env.PATH ?? "";
    process.env.PATH = `${bin}:${oldPath}`;
  });
  afterAll(() => { process.env.PATH = oldPath; });
  const lastCall = () => {
    const n = readdirSync(calls).filter((f) => f.endsWith(".argv")).length - 1;
    return { argv: readFileSync(join(calls, `${n}.argv`), "utf8").split("\0").slice(0, -1), stdin: readFileSync(join(calls, `${n}.stdin`), "utf8") };
  };

  it("quotes words and builds one remote script", () => {
    expect(shq("plain/path-1.txt")).toBe("plain/path-1.txt");
    expect(shq("it's here")).toBe(`'it'\\''s here'`);
    const script = remoteScript(["echo", "a b"], { cwd: "/tmp/x y", env: { A: "1 2", PATH: "/ignored", "BAD-KEY": "x" } });
    expect(script).toContain(`export A='1 2'`);
    expect(script).not.toContain("/ignored");
    expect(script).not.toContain("BAD-KEY");
    expect(script).toContain(`cd '/tmp/x y'`);
    expect(script.endsWith(`exec echo 'a b'\n`)).toBe(true);
    expect(sshArgs({ name: "d", kind: "ssh", ssh: "me@box", port: 2222 }, "true")).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-p", "2222", "me@box", "--", "true"]);
    expect(() => sshArgs({ name: "d", kind: "ssh", ssh: "-oProxyCommand=evil" }, "true")).toThrow("bad ssh target");
  });

  it("the remote command string is safe in any login shell: base64 without env, stdin with env", () => {
    const hostile = `it's "q" \\' \\\\ $(id) \`id\` ; | & * ~ $HOME \n2nd line`;
    const plain = remoteInvocation(["echo", hostile], { cwd: "/tmp/it's", stdin: "in" });
    expect(plain.stdin).toBe("in");
    expect(plain.cmd).toMatch(/^sh -c '[^'\\]*'$/);   // one single-quoted word, no quote or backslash inside
    expect(plain.cmd).not.toContain(hostile);
    const withEnv = remoteInvocation(["echo", "x"], { env: { SECRET_TOKEN: "s3cr3t-value" } });
    expect(withEnv.cmd).toBe("sh -s");
    expect(withEnv.stdin).toContain("export SECRET_TOKEN=s3cr3t-value");
    expect(() => remoteInvocation(["cat"], { env: { A: "1" }, stdin: "x" })).toThrow("env and stdin");
  });

  it("never puts env values in ssh's argv, and hostile strings round-trip through real sh", async () => {
    const c = sshConn({ name: "box", kind: "ssh", ssh: "me@box" }, () => 4556);
    const secret = `v4lue'with"quotes\\' and $(touch ${join(root, "pwned")}) \\\\ end`;
    const hostile = `arg it's \\' "dq" $(touch ${join(root, "pwned2")}) \`x\` ; ~`;
    const r = await c.exec(["sh", "-c", 'printf "%s|%s" "$SECRET_X" "$1"', "sh", hostile], { env: { SECRET_X: secret }, cwd: root });
    expect(r.stdout).toBe(`${secret}|${hostile}`);
    const call = lastCall();
    expect(call.argv.join(" ")).not.toContain("v4lue");
    expect(call.argv.at(-1)).toBe("sh -s");
    expect(call.stdin).toContain("SECRET_X=");
    expect(existsSync(join(root, "pwned")) || existsSync(join(root, "pwned2"))).toBe(false);

    const p = c.spawn(["printenv", "TOKEN_Y"], { env: { TOKEN_Y: "spawned-secret-1" } });
    const out: string[] = [];
    p.onStdoutLine((l) => out.push(l));
    expect(await p.exited).toBe(0);
    expect(out).toEqual(["spawned-secret-1"]);
    expect(lastCall().argv.join(" ")).not.toContain("spawned-secret-1");

    // No env: the script travels base64-encoded in argv and stdin is the caller's.
    const r2 = await c.exec(["sh", "-c", 'printf "%s|" "$1"; cat', "sh", hostile], { stdin: "piped" });
    expect(r2.stdout).toBe(`${hostile}|piped`);
  });

  const fish = Bun.which("fish");
  it.skipIf(!fish)("the same command strings work when the login shell is fish", async () => {
    process.env.FAKE_SSH_SHELL = fish!;
    try {
      const c = sshConn({ name: "box", kind: "ssh", ssh: "me@box" }, () => 4556);
      const hostile = `fish \\' it's "dq" \\\\ $(touch ${join(root, "pwned3")}) (touch ${join(root, "pwned4")}) end`;
      const r = await c.exec(["printf", "%s", hostile]);
      expect(r.stdout).toBe(hostile);
      const r2 = await c.exec(["sh", "-c", 'printf "%s" "$V"'], { env: { V: hostile } });
      expect(r2.stdout).toBe(hostile);
      expect(existsSync(join(root, "pwned3")) || existsSync(join(root, "pwned4"))).toBe(false);
    } finally { delete process.env.FAKE_SSH_SHELL; }
  });

  it("runs exec, spawn (with a reverse tunnel to the agent port) and file ops over ssh", async () => {
    const c = sshConn({ name: "box", kind: "ssh", ssh: "me@box" }, () => 4556);
    expect(c.serverUrl(4556)).toBe("http://127.0.0.1:4556");
    const r = await c.exec(["sh", "-c", 'echo "$X"'], { env: { X: "it's" } });
    expect(r.stdout).toBe("it's");
    const f = join(root, "remote", "dir", "f.md");
    expect(await c.readFile(f)).toBeNull();
    await c.writeFile(f, "line1\nline2\n");
    expect(await c.readFile(f)).toBe("line1\nline2\n");
    expect(await c.exists(f)).toBe(true);
    expect(await c.listDir(join(root, "remote", "dir"))).toEqual(["f.md"]);
    expect(await c.listDir(join(root, "remote", "missing"))).toEqual([]);
    await c.remove(join(root, "remote"));
    expect(await c.exists(f)).toBe(false);
    await expectReadBytes(c, join(root, "bytes-ssh"));

    const p = c.spawn(["echo", "hello"], { cwd: root });
    const lines: string[] = [];
    p.onStdoutLine((l) => lines.push(l));
    expect(await p.exited).toBe(0);
    expect(lines).toEqual(["hello"]);
    const logged = readFileSync(log, "utf8");
    expect(logged).toContain("-R 4556:127.0.0.1:4556 me@box --");
    expect(logged).toContain("BatchMode=yes");
  });
});

describe("spawned processes", () => {
  it("never inherit the server's own settings (vault key, home, ports), but get the env they're given", async () => {
    const keys = ["FACTORY_VAULT_KEY", "FACTORY_SECRETS_BACKEND", "FACTORY_HOME", "FACTORY_PORT", "FACTORY_AGENT_PORT"];
    const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) process.env[k] = `server-${k}`;
    try {
      const script = keys.map((k) => `echo "${k}=\${${k}-unset}"`).join("; ") + '; echo "FACTORY_RUN_ID=$FACTORY_RUN_ID"';
      const r = await runProc(["sh", "-c", script], { env: { FACTORY_RUN_ID: "run-1" } });
      expect(r.stdout.split("\n")).toEqual([...keys.map((k) => `${k}=unset`), "FACTORY_RUN_ID=run-1"]);
      const p = spawnProc(["sh", "-c", "echo ${FACTORY_VAULT_KEY-unset}"]);
      const out: string[] = [];
      p.onStdoutLine((l) => out.push(l));
      await p.exited;
      expect(out).toEqual(["unset"]);
    } finally {
      for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
    }
  });

  it("never inherit an outer run's variables (the server itself running inside a factory step)", async () => {
    const keys = [...RUN_ENV];
    const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) process.env[k] = `outer-${k}`;
    try {
      const script = keys.map((k) => `echo "${k}=\${${k}-unset}"`).join("; ");
      const r = await runProc(["sh", "-c", script], { env: { FACTORY_STEP: "01-build.md", FACTORY_RUN_ID: "run-1" } });
      const want = keys.map((k) => `${k}=${k === "FACTORY_STEP" ? "01-build.md" : k === "FACTORY_RUN_ID" ? "run-1" : "unset"}`);
      expect(r.stdout.split("\n")).toEqual(want);
      expect(keys).toContain("FACTORY_REVIEW_LANE");
    } finally {
      for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
    }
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

  it("never turns a bad host name into a path", async () => {
    const victim = join(home, "victim.md");
    writeFileSync(victim, "keep me\n");
    const r = new Router();
    register(r, s);
    const call = (method: string, path: string) =>
      handleApi(r, new Request(`http://127.0.0.1:4555${path}`, { method, headers: { host: "127.0.0.1:4555", "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" }));
    expect((await call("DELETE", "/api/hosts/..%2Fvictim"))!.status).toBe(400);
    expect((await call("PATCH", "/api/hosts/..%2Fvictim"))!.status).toBe(400);
    expect((await call("POST", "/api/hosts/..%2Fvictim/check"))!.status).toBe(400);
    expect(existsSync(victim)).toBe(true);
    await expect(s.hosts.remove("../victim")).rejects.toThrow("host name");
    await expect(s.hosts.connect("../victim")).rejects.toThrow("host name");
    await expect(s.hosts.get("../../x")).rejects.toThrow("host name");
    expect(readFileSync(victim, "utf8")).toBe("keep me\n");
  });
});
