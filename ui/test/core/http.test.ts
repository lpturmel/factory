import { describe, expect, it } from "bun:test";
import { handleApi, hostAllowed, parseAllowedHosts, peerAllowed, Router, type ApiScope } from "../../server/core/http.ts";

describe("peerAllowed", () => {
  const allowed = [
    "127.0.0.1", "127.5.5.5", "::1", "::ffff:127.0.0.1", "100.64.0.1", "100.127.255.255",
    "::ffff:100.100.1.2", "fd7a:115c:a1e0::1", "FD7A:115C:A1E0:ab12::3",
  ];
  const rejected = [
    "100.63.255.255", "100.128.0.1", "192.168.1.5", "10.0.0.1", "8.8.8.8", "fe80::1",
    "fd7a:115c:a1e1::1", "::ffff:192.168.1.5", "127.0.0.256", "",
  ];
  for (const ip of allowed) it(`allows ${ip}`, () => expect(peerAllowed(ip)).toBe(true));
  for (const ip of rejected) it(`rejects ${JSON.stringify(ip)}`, () => expect(peerAllowed(ip)).toBe(false));
  it("rejects an unknown peer", () => {
    expect(peerAllowed(null)).toBe(false);
    expect(peerAllowed(undefined)).toBe(false);
  });
});

describe("hostAllowed / parseAllowedHosts", () => {
  it("keeps the agent scope loopback-only", () => {
    expect(hostAllowed("127.0.0.1:4318", "agent")).toBe(true);
    expect(hostAllowed("[::1]:4318", "agent")).toBe(true);
    expect(hostAllowed("100.101.102.103:4318", "agent")).toBe(false);
    expect(hostAllowed("mac.tail1234.ts.net", "agent")).toBe(false);
    expect(hostAllowed("macbook", "agent", ["macbook"])).toBe(false);
  });
  it("parses FACTORY_ALLOWED_HOSTS", () => {
    expect(parseAllowedHosts(undefined)).toEqual([]);
    expect(parseAllowedHosts(" MacBook, ,nas ")).toEqual(["macbook", "nas"]);
  });
  it("rejects malformed hosts", () => {
    for (const h of ["", ":4317", "999.1.1.1", "[::1", "a:b:c", "evil.com:x", "ts.net"]) expect(hostAllowed(h, "ui")).toBe(false);
  });
});

describe("handleApi host and peer guards", () => {
  const router = new Router();
  router.get("/api/ping", () => ({ pong: true }));
  router.post("/api/poke", () => ({ poked: true }));
  router.get("/api/agent/ping", () => ({ agent: true }));

  const call = async (host: string, opts: { scope?: ApiScope; allowedHosts?: string[]; method?: string; path?: string; headers?: Record<string, string> } = {}) => {
    const method = opts.method ?? "GET";
    const res = await handleApi(router, new Request(`http://127.0.0.1${opts.path ?? "/api/ping"}`, {
      method, headers: { host, ...opts.headers }, body: method === "GET" ? undefined : "{}",
    }), { scope: opts.scope, allowedHosts: opts.allowedHosts });
    return res!.status;
  };

  it("accepts tailnet and local Host headers on the UI scope", async () => {
    for (const h of ["100.101.102.103:4317", "MAC.tail1234.ts.net:4317", "[fd7a:115c:a1e0::1]:4317", "localhost:4317", "127.0.0.1", "100.101.102.103"]) {
      expect(await call(h, { scope: "ui" })).toBe(200);
    }
    expect(await call("macbook:4317", { scope: "ui", allowedHosts: ["macbook"] })).toBe(200);
    expect(await call("MacBook", { scope: "ui", allowedHosts: parseAllowedHosts("macbook") })).toBe(200);
  });

  it("returns 421 for other Host headers on the UI scope", async () => {
    for (const h of ["evil.example.com", "evil.example.com:4317", "ts.net.evil.com", "macbook", "macbook:4317", ""]) {
      expect(await call(h, { scope: "ui" })).toBe(421);
    }
    expect(await call("other:4317", { scope: "ui", allowedHosts: ["macbook"] })).toBe(421);
  });

  it("keeps the agent scope loopback-only", async () => {
    expect(await call("100.101.102.103:4318", { scope: "agent", path: "/api/agent/ping", headers: { "x-factory-run-token": "t" } })).toBe(421);
    expect(await call("127.0.0.1:4318", { scope: "agent", path: "/api/agent/ping", headers: { "x-factory-run-token": "t" } })).toBe(200);
    expect(await call("127.0.0.1:4318", { scope: "agent", path: "/api/agent/ping" })).toBe(401);
  });

  it("keeps the content-type rule and the scope split for tailnet hosts", async () => {
    expect(await call("100.101.102.103:4317", { method: "POST", path: "/api/poke", headers: { "content-type": "text/plain" } })).toBe(415);
    expect(await call("100.101.102.103:4317", { method: "POST", path: "/api/poke", headers: { "content-type": "application/json" } })).toBe(200);
    expect(await call("mac.tail1234.ts.net", { path: "/api/agent/ping", headers: { "x-factory-run-token": "t" } })).toBe(404);
  });
});
