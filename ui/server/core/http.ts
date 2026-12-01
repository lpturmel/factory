// Tiny router for Bun.serve plus the guards every request passes (docs/architecture.md "HTTP API").
export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export const notFound = (what = "Not found") => new HttpError(404, what);
export const badRequest = (msg: string) => new HttpError(400, msg);
export const conflict = (msg: string) => new HttpError(409, msg);

export interface Ctx {
  req: Request;
  url: URL;
  params: Record<string, string>;
  /** Parsed JSON body ({} when empty). Throws 400 on bad JSON. */
  json<T = Record<string, unknown>>(): Promise<T>;
  /** Run token from `x-factory-run-token` (agent endpoints). */
  runToken: string | null;
}

export type Handler = (c: Ctx) => unknown | Promise<unknown>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface Route { method: Method; parts: string[]; handler: Handler }

export class Router {
  private routes: Route[] = [];
  private add(method: Method, pattern: string, handler: Handler) {
    this.routes.push({ method, parts: pattern.split("/").filter(Boolean), handler });
  }
  get(p: string, h: Handler) { this.add("GET", p, h); }
  post(p: string, h: Handler) { this.add("POST", p, h); }
  put(p: string, h: Handler) { this.add("PUT", p, h); }
  patch(p: string, h: Handler) { this.add("PATCH", p, h); }
  delete(p: string, h: Handler) { this.add("DELETE", p, h); }

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | "method" | null {
    const segs = pathname.split("/").filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
    let methodMiss = false;
    for (const r of this.routes) {
      if (r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = r.parts[i];
        if (p.startsWith(":")) params[p.slice(1)] = segs[i];
        else if (p !== segs[i]) { ok = false; break; }
      }
      if (!ok) continue;
      if (r.method !== method && !(method === "HEAD" && r.method === "GET")) { methodMiss = true; continue; }
      return { handler: r.handler, params };
    }
    return methodMiss ? "method" : null;
  }
}

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/**
 * Which listener a request came in on. `ui` (the main port) serves every /api route except
 * /api/agent/*; `agent` (the agent port, the one FACTORY_URL and ssh tunnels point at) serves only
 * /api/agent/*, and every request there needs a run token.
 */
export type ApiScope = "ui" | "agent";

/** Runs a request through the guards and the router. Returns null when no /api route matches. */
export async function handleApi(router: Router, req: Request, opts: { scope?: ApiScope } = {}): Promise<Response | null> {
  const scope = opts.scope ?? "ui";
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/")) return null;
  if (!LOCAL_HOST.test(req.headers.get("host") ?? "")) return new Response(null, { status: 421 });
  const isAgent = url.pathname.startsWith("/api/agent/");
  if (isAgent !== (scope === "agent")) return json({ error: "Not found" }, 404);
  const runToken = req.headers.get("x-factory-run-token");
  if (isAgent) {
    if (!runToken) return json({ error: "missing x-factory-run-token" }, 401);
  } else if (req.method !== "GET" && req.method !== "HEAD" && !(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return json({ error: "mutations need content-type: application/json" }, 415);
  }
  const m = router.match(req.method, url.pathname);
  if (m === null) return json({ error: "Not found" }, 404);
  if (m === "method") return json({ error: "Method not allowed" }, 405);
  let bodyCache: unknown;
  const ctx: Ctx = {
    req, url, params: m.params, runToken,
    async json<T>() {
      if (bodyCache !== undefined) return bodyCache as T;
      const text = await req.text();
      if (!text.trim()) return (bodyCache = {}) as T;
      try { return (bodyCache = JSON.parse(text)) as T; } catch { throw badRequest("Body is not valid JSON"); }
    },
  };
  try {
    const out = await m.handler(ctx);
    if (out instanceof Response) return out;
    return json(out ?? { ok: true });
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(`[api] ${req.method} ${url.pathname}:`, e);
    return json({ error: (e as Error).message || "Internal error" }, 500);
  }
}
