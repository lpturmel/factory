// SecretService + routes against the file backend in a temp FACTORY_HOME, with a fake engine. Never the keychain.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BusEvent, RunSummary } from "../../src/shared/model.ts";
import { makeBus } from "../../server/core/bus.ts";
import { Router, handleApi } from "../../server/core/http.ts";
import { readMd } from "../../server/core/md.ts";
import { makePaths } from "../../server/core/paths.ts";
import type { Services } from "../../server/core/services.ts";
import { chooseBackend, fileBackend, keychainBackend, parseSecurityPassword } from "../../server/secrets/backend.ts";
import { createSecrets, register } from "../../server/secrets/index.ts";
import { makeRedactor, type SecretServiceExt } from "../../server/secrets/service.ts";

const VALUE = "sk_test_51HyperSecretValue";
const KEY = "a".repeat(64);

let home: string;
let s: Services;
let secrets: SecretServiceExt;
let events: BusEvent[];
let engineCalls: number;
const runs: Record<string, RunSummary> = {};

function fakeRun(id: string, project: string): RunSummary {
  return {
    id, project, task: "remote-runner", title: "Remote runner", kind: "task", state: "running",
    runner: { harness: "codex", model: "default", effort: "high" }, host: "local", step: "03-build.md",
    iteration: 1, max_iterations: 4, checks: null, waiting_on: null, pr: null,
    started_at: "2026-12-01T15:00:00Z", updated_at: "2026-12-01T15:00:00Z", finished_at: null, note: "", cost: { usd: null, tokens: null },
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "factory-secrets-"));
  events = [];
  engineCalls = 0;
  runs["tok-1"] = fakeRun("api-20261201-ab12", "api-server");
  const paths = makePaths(home);
  const bus = makeBus();
  bus.on((e) => events.push(e));
  s = {
    paths, bus, port: 0,
    engine: {
      async onSecretsChanged() { engineCalls++; },
      async runForToken(t: string) { return runs[t] ?? null; },
    },
  } as unknown as Services;
  secrets = createSecrets(s, { backend: fileBackend({ dir: paths.secrets, key: KEY }) });
  s.secrets = secrets;
});

afterEach(async () => { await rm(home, { recursive: true, force: true }); });

/** Every file under home except the encrypted vault: none may contain the value. */
async function assertNoPlaintext(value = VALUE) {
  const walk = async (d: string): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      const p = join(d, e.name);
      if (e.isDirectory()) out.push(...(await walk(p))); else out.push(p);
    }
    return out;
  };
  for (const f of await walk(home)) expect(await readFile(f, "utf8")).not.toContain(value);
}

describe("file backend", () => {
  it("round-trips values in an encrypted 0600 vault", async () => {
    const b = fileBackend({ dir: join(home, "v"), key: KEY });
    expect(await b.has("A_KEY")).toBe(false);
    expect(await b.get("A_KEY")).toBeNull();
    await b.set("A_KEY", VALUE);
    await b.set("MULTI", "line one\nline two\n");
    expect(await b.get("A_KEY")).toBe(VALUE);
    expect(await b.get("MULTI")).toBe("line one\nline two\n");
    expect(await b.has("A_KEY")).toBe(true);
    const raw = await readFile(join(home, "v", ".vault"), "utf8");
    expect(raw).not.toContain(VALUE);
    expect((await stat(join(home, "v", ".vault"))).mode & 0o777).toBe(0o600);
    await b.delete("A_KEY");
    expect(await b.has("A_KEY")).toBe(false);
    expect(await b.get("MULTI")).toBe("line one\nline two\n");
  });

  it("creates a 0600 key file when no key is given, and refuses a wrong key without leaking", async () => {
    const dir = join(home, "v2");
    const b = fileBackend({ dir });
    await b.set("A_KEY", VALUE);
    expect((await stat(join(dir, ".vault.key"))).mode & 0o777).toBe(0o600);
    expect(await fileBackend({ dir }).get("A_KEY")).toBe(VALUE);
    const wrong = fileBackend({ dir, key: "not the key" });
    const err = await wrong.get("A_KEY").then(() => null, (e: Error) => e);
    expect(err?.message).toContain("could not be decrypted");
    expect(err?.message).not.toContain(VALUE);
  });

  it("serializes concurrent writes", async () => {
    const b = fileBackend({ dir: join(home, "v3"), key: KEY });
    await Promise.all(Array.from({ length: 10 }, (_, i) => b.set(`K_${i}`, `value-${i}`)));
    for (let i = 0; i < 10; i++) expect(await b.get(`K_${i}`)).toBe(`value-${i}`);
  });
});

describe("backend selection", () => {
  it("follows FACTORY_SECRETS_BACKEND, else keychain on darwin and file elsewhere", () => {
    expect(chooseBackend(home, { FACTORY_SECRETS_BACKEND: "file" }, "darwin").kind).toBe("file");
    expect(chooseBackend(home, {}, "darwin").kind).toBe("keychain");
    expect(chooseBackend(home, {}, "linux").kind).toBe("file");
    expect(chooseBackend(home, { FACTORY_SECRETS_BACKEND: "keychain" }, "linux").kind).toBe("keychain");
    expect(() => chooseBackend(home, { FACTORY_SECRETS_BACKEND: "vault" }, "darwin")).toThrow();
  });
});

describe("keychain backend (fake security runner)", () => {
  it("passes the value on stdin as hex, never in argv", async () => {
    const calls: { argv: string[]; stdin?: string }[] = [];
    const kc = keychainBackend({ run: async (argv, stdin) => { calls.push({ argv, stdin }); return { code: 0, stdout: "", stderr: "" }; } });
    await kc.set("STRIPE_KEY", "hello \"world\"\n");
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toEqual(["security", "-i"]);
    expect(calls[0].argv.join(" ")).not.toContain("hello");
    const hex = Buffer.from("hello \"world\"\n").toString("hex");
    expect(calls[0].stdin).toBe(`add-generic-password -U -s factory -a STRIPE_KEY -l "factory STRIPE_KEY" -X ${hex}\n`);
  });

  it("reads -g output in both forms and maps exit 44 to missing", async () => {
    let next = { code: 0, stdout: "", stderr: 'password: "plain va\"lue"\n' };
    const kc = keychainBackend({ run: async () => next });
    expect(await kc.get("A_KEY")).toBe('plain va"lue');
    next = { code: 0, stdout: "", stderr: 'password: 0x6C696E650A74776F  "line\\012two"\n' };
    expect(await kc.get("A_KEY")).toBe("line\ntwo");
    next = { code: 44, stdout: "", stderr: "not found" };
    expect(await kc.get("A_KEY")).toBeNull();
    expect(await kc.has("A_KEY")).toBe(false);
    next = { code: 1, stdout: "", stderr: "secret stuff" };
    const err = await kc.get("A_KEY").then(() => null, (e: Error) => e);
    expect(err?.message).toBe("keychain read failed (security exit 1)");
  });

  it("parses security password lines", () => {
    expect(parseSecurityPassword("keychain: x\npassword: \n")).toBe("");
    expect(parseSecurityPassword("nothing")).toBeNull();
  });
});

describe("SecretService", () => {
  it("stores metadata as markdown and the value only in the backend", async () => {
    const m = await secrets.upsert("STRIPE_TEST_KEY", { value: VALUE, grants: ["factory"], note: "test mode only" });
    expect(m).toMatchObject({ name: "STRIPE_TEST_KEY", grants: ["factory"], note: "test mode only", hasValue: true, expires_at: null });
    expect(JSON.stringify(m)).not.toContain(VALUE);
    const doc = await readMd(join(home, "secrets", "STRIPE_TEST_KEY.md"));
    expect(doc.data).toMatchObject({ name: "STRIPE_TEST_KEY", grants: ["factory"], note: "test mode only" });
    expect((await secrets.list()).map((x) => x.name)).toEqual(["STRIPE_TEST_KEY"]);
    await assertNoPlaintext();
  });

  it("keeps unknown front matter keys and the body on rewrite", async () => {
    await mkdir(join(home, "secrets"), { recursive: true });
    await writeFile(join(home, "secrets", "HAND_MADE.md"), "---\nname: HAND_MADE\ngrants: []\nowner: me\n---\n\nRotate monthly.\n");
    await secrets.upsert("HAND_MADE", { grants: ["*"] });
    const doc = await readMd(join(home, "secrets", "HAND_MADE.md"));
    expect(doc.data).toMatchObject({ owner: "me", grants: ["*"] });
    expect(doc.body).toContain("Rotate monthly.");
  });

  it("rejects bad names, grants, expiry and empty values", async () => {
    for (const n of ["lower", "A", "1ABC", "A-B", "A".repeat(65)]) await expect(secrets.upsert(n, {})).rejects.toThrow("UPPER_SNAKE_CASE");
    await expect(secrets.upsert("OK_NAME", { grants: ["Bad Slug"] })).rejects.toThrow("grants");
    await expect(secrets.upsert("OK_NAME", { expires_at: "soon" })).rejects.toThrow("expires_at");
    await expect(secrets.upsert("OK_NAME", { value: "" })).rejects.toThrow("non-empty");
  });

  it("status: missing, ungranted, granted, wildcard and expiry", async () => {
    expect(await secrets.status("NOPE_KEY", "api-server")).toBe("missing");
    await secrets.upsert("NO_VALUE", { grants: ["api-server"] });
    expect(await secrets.status("NO_VALUE", "api-server")).toBe("missing");
    await secrets.upsert("A_KEY", { value: VALUE, grants: ["other"] });
    expect(await secrets.status("A_KEY", "api-server")).toBe("ungranted");
    await secrets.upsert("A_KEY", { grants: ["*"] });
    expect(await secrets.status("A_KEY", "api-server")).toBe("granted");
    await secrets.upsert("A_KEY", { expires_at: "2020-01-01T00:00:00Z" });
    expect(await secrets.status("A_KEY", "api-server")).toBe("ungranted");
    expect(await secrets.resolve("api-server", ["A_KEY"], "run x")).toEqual({});
    await secrets.upsert("A_KEY", { expires_at: "2999-01-01T00:00:00Z" });
    expect(await secrets.status("A_KEY", "api-server")).toBe("granted");
    await secrets.upsert("A_KEY", { expires_at: null });
    expect((await secrets.get("A_KEY"))?.expires_at).toBeNull();
  });

  it("resolve returns granted values, skips the rest and audits each read", async () => {
    await secrets.upsert("A_KEY", { value: VALUE, grants: ["api-server"] });
    await secrets.upsert("B_KEY", { value: "other-value", grants: ["elsewhere"] });
    const env = await secrets.resolve("api-server", ["A_KEY", "B_KEY", "MISSING_KEY", "A_KEY"], "run api-20261201-ab12");
    expect(env).toEqual({ A_KEY: VALUE });
    const audit = await secrets.audit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ name: "A_KEY", by: "run api-20261201-ab12" });
    const meta = await secrets.get("A_KEY");
    expect(meta?.last_read_by).toBe("run api-20261201-ab12");
    expect(meta?.last_read_at).toBe(audit[0].at);
    await secrets.resolve("api-server", ["A_KEY"], "second");
    expect((await secrets.audit()).map((a) => a.by)).toEqual(["second", "run api-20261201-ab12"]);
    expect(await secrets.audit(1)).toHaveLength(1);
    await assertNoPlaintext();
  });

  it("redactor covers granted values ≥ 4 chars, longest first", async () => {
    await secrets.upsert("LONG_KEY", { value: "abcdef123456", grants: ["api-server"] });
    await secrets.upsert("SHORT_KEY", { value: "abcdef", grants: ["*"] });
    await secrets.upsert("TINY_KEY", { value: "abc", grants: ["*"] });
    await secrets.upsert("NOT_MINE", { value: "zzzzzz", grants: ["other"] });
    const red = await secrets.redactor("api-server");
    expect(red("x abcdef123456 y abcdef z abc zzzzzz")).toBe("x ‹LONG_KEY› y ‹SHORT_KEY› z abc zzzzzz");
    expect(makeRedactor([])("same")).toBe("same");
  });

  it("request files one open request and reuses it for the same name+project+run", async () => {
    const a = await secrets.request({ name: "GH_TOKEN", project: "api-server", run: "r1", task: "t", harness: "codex", why: "push the branch" });
    expect(a).toMatchObject({ name: "GH_TOKEN", project: "api-server", run: "r1", state: "open", exists: false, why: "push the branch" });
    const b = await secrets.request({ name: "GH_TOKEN", project: "api-server", run: "r1", why: "again" });
    expect(b.id).toBe(a.id);
    const c = await secrets.request({ name: "GH_TOKEN", project: "api-server", run: "r2", why: "other run" });
    expect(c.id).not.toBe(a.id);
    expect((await secrets.requests("open")).length).toBe(2);
    const doc = await readMd(join(home, "secrets", "requests", `${a.id}.md`));
    expect(doc.data).toMatchObject({ id: a.id, name: "GH_TOKEN", state: "open", harness: "codex" });
    expect(events.some((e) => e.type === "secret" && e.request === a.id)).toBe(true);
  });

  it("request returns an already-granted request when the project can use the secret", async () => {
    await secrets.upsert("GH_TOKEN", { value: VALUE, grants: ["api-server"] });
    const r = await secrets.request({ name: "GH_TOKEN", project: "api-server", run: "r1", why: "push" });
    expect(r.state).toBe("granted");
    expect(r.exists).toBe(true);
    expect(r.resolved_at).not.toBeNull();
    const again = await secrets.request({ name: "GH_TOKEN", project: "api-server", run: "r1", why: "push" });
    expect(again.id).toBe(r.id);
  });

  it("grant stores the value, merges grants, settles matching requests, calls the engine", async () => {
    await secrets.upsert("GH_TOKEN", { grants: ["web"] });
    const a = await secrets.request({ name: "GH_TOKEN", project: "api-server", run: "r1", why: "push" });
    const other = await secrets.request({ name: "GH_TOKEN", project: "api-server", run: "r2", why: "push too" });
    const elsewhere = await secrets.request({ name: "GH_TOKEN", project: "mobile", run: "r3", why: "push" });
    engineCalls = 0;
    events = [];
    const g = await secrets.grant(a.id, { value: VALUE, grants: ["docs"] });
    expect(g).toMatchObject({ id: a.id, state: "granted", exists: true });
    expect(JSON.stringify(g)).not.toContain(VALUE);
    expect((await secrets.get("GH_TOKEN"))?.grants).toEqual(["api-server", "docs", "web"]);
    expect(await secrets.status("GH_TOKEN", "api-server")).toBe("granted");
    expect((await secrets.requests()).find((r) => r.id === other.id)?.state).toBe("granted");
    expect((await secrets.requests()).find((r) => r.id === elsewhere.id)?.state).toBe("open");
    expect(engineCalls).toBe(1);
    expect(events).toContainEqual({ type: "secret", name: "GH_TOKEN", request: a.id });
    await assertNoPlaintext();
  });

  it("grant without a value needs one already stored", async () => {
    const a = await secrets.request({ name: "GH_TOKEN", project: "api-server", why: "x" });
    await expect(secrets.grant(a.id, { grants: [] })).rejects.toThrow("no stored value");
    await secrets.upsert("GH_TOKEN", { value: VALUE, grants: [] });
    expect((await secrets.requests("open")).map((r) => r.exists)).toEqual([true]);
    const g = await secrets.grant(a.id, { grants: ["*"] });
    expect(g.state).toBe("granted");
    expect((await secrets.get("GH_TOKEN"))?.grants).toEqual(["*"]);
  });

  it("upsert that makes a request usable settles it", async () => {
    const a = await secrets.request({ name: "GH_TOKEN", project: "api-server", why: "x" });
    engineCalls = 0;
    await secrets.upsert("GH_TOKEN", { value: VALUE, grants: ["api-server"] });
    expect((await secrets.requests()).find((r) => r.id === a.id)?.state).toBe("granted");
    expect(engineCalls).toBe(1);
  });

  it("deny marks the request denied and tells the engine", async () => {
    const a = await secrets.request({ name: "GH_TOKEN", project: "api-server", why: "x" });
    engineCalls = 0;
    const d = await secrets.deny(a.id);
    expect(d.state).toBe("denied");
    expect(d.resolved_at).not.toBeNull();
    expect(engineCalls).toBe(1);
    expect(await secrets.requests("open")).toEqual([]);
    const fresh = await secrets.request({ name: "GH_TOKEN", project: "api-server", why: "x" });
    expect(fresh.id).not.toBe(a.id);
    await expect(secrets.deny("no-such-request")).rejects.toThrow("No secret request");
  });

  it("an engine failure never breaks a grant", async () => {
    (s.engine as { onSecretsChanged: () => Promise<void> }).onSecretsChanged = async () => { throw new Error("engine down"); };
    const a = await secrets.request({ name: "GH_TOKEN", project: "api-server", why: "x" });
    const warn = console.warn;
    console.warn = () => {};
    try { expect((await secrets.grant(a.id, { value: VALUE, grants: [] })).state).toBe("granted"); } finally { console.warn = warn; }
  });

  it("remove deletes metadata and value", async () => {
    await secrets.upsert("A_KEY", { value: VALUE, grants: ["*"] });
    await secrets.remove("A_KEY");
    expect(await secrets.list()).toEqual([]);
    expect(await secrets.status("A_KEY", "x")).toBe("missing");
    await expect(secrets.remove("A_KEY")).rejects.toThrow("No secret");
  });
});

describe("routes", () => {
  let router: Router;
  beforeEach(() => { router = new Router(); register(router, s); });

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const req = new Request(`http://127.0.0.1:4317${path}`, {
      method,
      headers: { host: "127.0.0.1:4317", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const res = (await handleApi(router, req, { scope: path.startsWith("/api/agent/") ? "agent" : "ui" }))!;
    const text = await res.text();
    expect(text).not.toContain(VALUE);
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  it("CRUD on /api/secrets never returns values", async () => {
    let r = await call("POST", "/api/secrets", { name: "STRIPE_TEST_KEY", value: VALUE, grants: ["api-server"], note: "test" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: "STRIPE_TEST_KEY", hasValue: true });
    r = await call("POST", "/api/secrets", { name: "STRIPE_TEST_KEY", value: "x".repeat(8) });
    expect(r.status).toBe(409);
    r = await call("POST", "/api/secrets", { name: "bad" });
    expect(r.status).toBe(400);
    r = await call("GET", "/api/secrets");
    expect(r.body).toHaveLength(1);
    r = await call("PATCH", "/api/secrets/STRIPE_TEST_KEY", { grants: ["*"], value: VALUE + "2" });
    expect(r.body.grants).toEqual(["*"]);
    r = await call("PATCH", "/api/secrets/NOT_THERE", { grants: ["*"] });
    expect(r.status).toBe(404);
    r = await call("DELETE", "/api/secrets/STRIPE_TEST_KEY", {});
    expect(r.status).toBe(200);
    expect((await call("GET", "/api/secrets")).body).toEqual([]);
  });

  it("agent need: 401 without a known token, pending, then granted via the grant route", async () => {
    let r = await call("POST", "/api/agent/secrets/need", { name: "GH_TOKEN", why: "push" });
    expect(r.status).toBe(401);
    r = await call("POST", "/api/agent/secrets/need", { name: "GH_TOKEN", why: "push" }, { "x-factory-run-token": "nope" });
    expect(r.status).toBe(401);
    r = await call("POST", "/api/agent/secrets/need", { name: "bad name" }, { "x-factory-run-token": "tok-1" });
    expect(r.status).toBe(400);
    r = await call("POST", "/api/agent/secrets/need", { name: "GH_TOKEN", why: "push" }, { "x-factory-run-token": "tok-1" });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("pending");
    expect(r.body.request).toMatchObject({ name: "GH_TOKEN", project: "api-server", run: "api-20261201-ab12", task: "remote-runner", harness: "codex", state: "open" });
    const id = r.body.request.id;
    expect((await call("GET", "/api/secrets/requests?state=open")).body.map((x: { id: string }) => x.id)).toEqual([id]);
    expect((await call("GET", "/api/secrets/requests?state=weird")).status).toBe(400);
    r = await call("POST", `/api/secrets/requests/${id}/grant`, { value: VALUE, grants: ["api-server"] });
    expect(r.status).toBe(200);
    expect(r.body.state).toBe("granted");
    expect(engineCalls).toBe(1);
    r = await call("POST", "/api/agent/secrets/need", { name: "GH_TOKEN", why: "push" }, { "x-factory-run-token": "tok-1" });
    expect(r.body.status).toBe("granted");
    await secrets.resolve("api-server", ["GH_TOKEN"], "run api-20261201-ab12");
    expect((await call("GET", "/api/secrets/audit")).body[0]).toMatchObject({ name: "GH_TOKEN" });
    await assertNoPlaintext();
  });

  it("agent routes live only on the agent listener, and the UI API never does", async () => {
    const hit = async (scope: "ui" | "agent", method: string, path: string, headers: Record<string, string> = {}) =>
      (await handleApi(router, new Request(`http://127.0.0.1:4318${path}`, {
        method, headers: { host: "127.0.0.1:4318", "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : "{}",
      }), { scope }))!.status;
    const tok = { "x-factory-run-token": "tok-1" };
    expect(await hit("ui", "POST", "/api/agent/secrets/need", tok)).toBe(404);
    expect(await hit("agent", "POST", "/api/agent/secrets/need")).toBe(401);
    expect(await hit("agent", "GET", "/api/agent/secrets/need")).toBe(401);
    expect(await hit("agent", "GET", "/api/secrets", tok)).toBe(404);
    expect(await hit("agent", "GET", "/api/secrets/requests", tok)).toBe(404);
    expect(await hit("agent", "POST", "/api/secrets/requests/x/grant", tok)).toBe(404);
    expect(await hit("ui", "GET", "/api/secrets")).toBe(200);
    expect(await handleApi(router, new Request("http://127.0.0.1:4318/api/agent/secrets/need", { method: "POST" }))).not.toBeNull();   // default scope is ui
    expect((await handleApi(router, new Request("http://127.0.0.1:4318/api/agent/secrets/need", { method: "POST", headers: { host: "127.0.0.1" } })))!.status).toBe(404);
  });

  it("deny route and unknown request ids", async () => {
    const a = await secrets.request({ name: "GH_TOKEN", project: "api-server", why: "x" });
    expect((await call("POST", `/api/secrets/requests/${a.id}/deny`, {})).body.state).toBe("denied");
    expect((await call("POST", "/api/secrets/requests/nope/deny", {})).status).toBe(404);
    expect((await call("POST", "/api/secrets/requests/..%2Fx/grant", {})).status).toBe(404);
  });
});
