// Factory app server: JSON API + SSE + the built UI (docs/architecture.md "HTTP API").
// Two listeners: the main port (UI + /api/*, never /api/agent/*) and the agent port (only /api/agent/*,
// run token required, always 127.0.0.1), so agents and ssh tunnels never reach the UI API.
// The main port binds FACTORY_HOST (default 0.0.0.0) but answers only loopback and Tailscale peers
// (100.64.0.0/10, fd7a:115c:a1e0::/48); anyone else gets 403. Its Host allowlist takes loopback names,
// IP literals, *.ts.net and FACTORY_ALLOWED_HOSTS.
// Run: bun server/main.ts     Env: FACTORY_HOME (default ~/.factory), FACTORY_PORT (default 4317),
//                             FACTORY_AGENT_PORT (default FACTORY_PORT + 1),
//                             FACTORY_HOST (main bind address, default 0.0.0.0; 127.0.0.1 = local only),
//                             FACTORY_ALLOWED_HOSTS (extra Host names, comma-separated, e.g. a MagicDNS short name),
//                             FACTORY_AUTO_UPDATE=1 (set by the LaunchAgent: update and restart after merges)
import { existsSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { makeBus } from "./core/bus.ts";
import { Router, handleApi, parseAllowedHosts, peerAllowed } from "./core/http.ts";
import { makePaths } from "./core/paths.ts";
import type { Services } from "./core/services.ts";
import type { AppState, BusEvent } from "../src/shared/model.ts";
import { ACTIVE_RUN_STATES } from "../src/shared/model.ts";
import * as hosts from "./hosts/index.ts";
import * as harness from "./harness/index.ts";
import * as projects from "./projects/index.ts";
import * as secrets from "./secrets/index.ts";
import * as engine from "./engine/index.ts";
import * as inbox from "./inbox/index.ts";
import * as usage from "./usage/index.ts";
import * as dictation from "./dictation/index.ts";
import { createUpdater } from "./update/index.ts";

/** Builds every service against one late-bound Services object (modules only touch each other at call time). */
export function createServices(opts: { home?: string; port?: number; agentPort?: number } = {}): Services {
  const port = opts.port ?? 4317;
  const s = { paths: makePaths(opts.home), bus: makeBus(), port, agentPort: opts.agentPort ?? port + 1 } as Services;
  s.hosts = hosts.createHosts(s);
  s.harnesses = harness.createHarnesses(s);
  s.projects = projects.createProjects(s);
  s.tasks = projects.createTasks(s);
  s.secrets = secrets.createSecrets(s);
  s.engine = engine.createEngine(s);
  s.inbox = inbox.createInbox(s);
  s.usage = usage.createUsage(s);
  s.backlog = projects.createBacklog(s);
  s.scheduler = projects.createScheduler(s);
  s.dictation = dictation.createDictation(s);
  return s;
}

export function createRouter(s: Services): Router {
  const r = new Router();
  r.get("/api/state", async (): Promise<AppState> => {
    const [ps, hs, hn, runs, reqs, items] = await Promise.all([
      s.projects.list(), s.hosts.list(), s.harnesses.list(), s.engine.list({ active: true }),
      s.secrets.requests("open"), s.inbox.list(),
    ]);
    return {
      home: s.paths.home, projects: ps, hosts: hs, harnesses: hn,
      counts: {
        running: runs.filter((x) => x.state === "running").length,
        needsYou: runs.filter((x) => x.state === "needs-you" || x.state === "waiting-secrets").length,
        secretRequests: reqs.length,
        inboxUnread: items.filter((i) => i.unread && !i.done).length,
      },
    };
  });
  r.get("/api/events", ({ req }) => sse(s, req));
  for (const m of [hosts, harness, projects, secrets, engine, inbox, usage, dictation]) m.register(r, s);
  return r;
}

function sse(s: Services, req: Request): Response {
  const enc = new TextEncoder();
  let off = () => {};
  let ping: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const send = (ev: BusEvent | { type: "hello" }) => {
        try { ctrl.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`)); } catch { off(); }
      };
      send({ type: "hello" });
      off = s.bus.on(send);
      ping = setInterval(() => { try { ctrl.enqueue(enc.encode(": ping\n\n")); } catch { /* closed */ } }, 20_000);
      req.signal.addEventListener("abort", () => { off(); clearInterval(ping); try { ctrl.close(); } catch { /* closed */ } });
    },
    cancel() { off(); clearInterval(ping); },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
}

const DIST = resolve(import.meta.dir, "..", "dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json",
};

async function serveStatic(pathname: string): Promise<Response> {
  if (!existsSync(DIST)) return new Response("UI not built. Run `bun run build`, or `bun run dev` for the dev server.", { status: 404 });
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return new Response("bad path", { status: 400 }); }
  const target = resolve(DIST, "." + decoded);
  const inside = target === DIST || target.startsWith(DIST + sep);
  const file = inside && extname(target) ? Bun.file(target) : Bun.file(join(DIST, "index.html"));
  if (!(await file.exists())) return new Response("Not found", { status: 404 });
  return new Response(file, { headers: { "content-type": TYPES[extname(file.name ?? "")] ?? "application/octet-stream" } });
}

/** A bind address only loopback peers can reach (127/8, ::1, localhost). */
function isLoopbackBind(h: string): boolean {
  return /^127\.\d+\.\d+\.\d+$/.test(h) || h === "::1" || h === "localhost";
}

export async function startServer(opts: { home?: string; port?: number; agentPort?: number; hostname?: string } = {}) {
  const port = opts.port ?? Number(process.env.FACTORY_PORT ?? 4317);
  const agentPort = opts.agentPort ?? Number(process.env.FACTORY_AGENT_PORT ?? port + 1);
  if (agentPort === port) throw new Error(`FACTORY_AGENT_PORT must differ from FACTORY_PORT (${port})`);
  const hostname = opts.hostname ?? (process.env.FACTORY_HOST || "0.0.0.0");
  const allowedHosts = parseAllowedHosts(process.env.FACTORY_ALLOWED_HOSTS);
  const s = createServices({ home: opts.home, port, agentPort });
  const router = createRouter(s);
  const server = Bun.serve({
    hostname,
    port,
    idleTimeout: 0,
    async fetch(req, srv) {
      // Only loopback and tailnet peers: the API is unauthenticated and can start agent runs.
      if (!peerAllowed(srv.requestIP(req)?.address)) return new Response(null, { status: 403 });
      const api = await handleApi(router, req, { scope: "ui", allowedHosts });
      if (api) return api;
      if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
      return serveStatic(new URL(req.url).pathname);
    },
  });
  const agentServer = Bun.serve({
    hostname: "127.0.0.1",
    port: agentPort,
    async fetch(req) {
      return (await handleApi(router, req, { scope: "agent" })) ?? new Response(null, { status: 404 });
    },
  });
  await s.engine.start();
  s.inbox.start();
  s.usage.start();
  s.backlog.start();
  s.scheduler.start();
  // Under the LaunchAgent: pull merges into this checkout, rebuild, and restart (update/index.ts).
  const updater = process.env.FACTORY_AUTO_UPDATE === "1"
    ? createUpdater({
        repo: resolve(import.meta.dir, "..", ".."),
        running: async () => (await s.engine.list({ active: true })).filter((r) => r.state === "running").length,
      })
    : null;
  updater?.start();
  console.log(`factory: http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${server.port} (${isLoopbackBind(hostname) ? "loopback only" : "loopback + tailscale only"})  agents: http://127.0.0.1:${agentServer.port}  (home ${s.paths.home})`);
  return { server, agentServer, services: s, updater };
}

if (import.meta.main) {
  const { server, agentServer, services, updater } = await startServer();
  let shuttingDown = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (shuttingDown) {
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
    shuttingDown = true;
    console.log(`factory: received ${sig}, stopping active runs...`);
    updater?.stop();
    services.inbox.stop();
    services.usage.stop();
    services.backlog.stop();
    services.scheduler.stop();
    server.stop(true);
    agentServer.stop(true);
    void Promise.race([services.engine.shutdown(), Bun.sleep(10_000)]).finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}
