import { existsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createEngine, handleApiRequest } from "./api/routes.ts";
import { hostAllowed, parseAllowedHosts, peerAllowed } from "./core/net.ts";
import { listRuns, reconcileInterruptedRuns } from "./engine/store.ts";
import { startBacklogPoller, stopBacklogPoller } from "./projects/backlog.ts";
import { startScheduler, stopScheduler } from "./schedule/scheduler.ts";
import { createMainUpdater, ensureMainBranch, RESTART_EXIT_CODE, type MainUpdater } from "./update/index.ts";

const port = Number(process.env.FACTORY_PORT ?? 4317);
const host = process.env.FACTORY_HOST ?? "0.0.0.0";
const allowedHosts = parseAllowedHosts();
const repoRoot = resolve(import.meta.dir, "..");
const distWebDir = resolve(repoRoot, "dist/web");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export async function startServer(opts?: {
  port?: number;
  host?: string;
  skipPoller?: boolean;
  skipUpdater?: boolean;
}) {
  if (process.env.FACTORY_REQUIRE_MAIN === "1") {
    const { branch, sha } = await ensureMainBranch(repoRoot);
    console.log(`[factory] Verified running on ${branch}@${sha.slice(0, 7)}`);
  }

  const engine = createEngine();
  const recovered = await reconcileInterruptedRuns();
  if (recovered > 0) {
    console.log(`[factory] Recovered ${recovered} interrupted run(s) from previous session.`);
  }
  if (!opts?.skipPoller) {
    startBacklogPoller();
    engine.restoreQuotaWaits();
    startScheduler(engine);
  }

  const server = Bun.serve({
    port: opts?.port ?? port,
    hostname: opts?.host ?? host,
    idleTimeout: 120,
    async fetch(req, srv) {
      const peer = srv.requestIP(req)?.address;
      if (!peerAllowed(peer)) {
        return new Response("", { status: 403 });
      }
      if (!hostAllowed(req.headers.get("host") ?? "", allowedHosts)) {
        return new Response("Misdirected host", { status: 421 });
      }

      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/")) {
        return handleApiRequest(req, engine);
      }

      // Serve built React SPA from dist/web
      const cleanRel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const candidate = join(distWebDir, cleanRel);
      if (!cleanRel.includes("..") && existsSync(candidate) && Bun.file(candidate).size > 0) {
        const mime = MIME[extname(candidate).toLowerCase()] ?? "application/octet-stream";
        return new Response(Bun.file(candidate), { headers: { "content-type": mime } });
      }
      const indexHtml = join(distWebDir, "index.html");
      if (existsSync(indexHtml)) {
        return new Response(Bun.file(indexHtml), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return new Response("Factory UI not built yet. Run `bun run build` or `bun run dev`.", { status: 503 });
    },
  });

  let updater: MainUpdater | null = null;

  const stop = async () => {
    updater?.stop();
    stopScheduler();
    stopBacklogPoller();
    await engine.shutdown();
    server.stop(true);
  };

  if (!opts?.skipUpdater && process.env.FACTORY_AUTO_UPDATE === "1") {
    const intervalMs = Number(process.env.FACTORY_UPDATE_INTERVAL_MS ?? 30_000);
    updater = createMainUpdater({
      repo: repoRoot,
      intervalMs,
      runningCount: () => listRuns({ status: "running" }).length,
      restart: async () => {
        await stop();
        process.exit(RESTART_EXIT_CODE);
      },
    });
    updater.start();
  }

  return { server, engine, updater, stop };
}

if (import.meta.main) {
  const { server, stop } = await startServer();
  console.log(`[factory] Listening on http://${server.hostname}:${server.port} (loopback + Tailscale peers)`);

  const handleSignal = async () => {
    console.log("\n[factory] Shutting down cleanly…");
    await stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void handleSignal());
  process.on("SIGTERM", () => void handleSignal());
}
