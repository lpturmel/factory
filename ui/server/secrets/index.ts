// SecretService wiring and routes: /api/secrets* for the UI, /api/agent/secrets/need for the `factory` CLI.
// Values go in (POST/PATCH/grant bodies) but never come out: responses carry SecretMeta.hasValue only.
import type { SecretRequest } from "../../src/shared/model.ts";
import { HttpError, badRequest, conflict, notFound } from "../core/http.ts";
import type { Register, Services } from "../core/services.ts";
import { chooseBackend, type SecretBackend } from "./backend.ts";
import { createSecretService, validName, type SecretServiceExt } from "./service.ts";

export { chooseBackend, fileBackend, keychainBackend, memoryBackend, type SecretBackend } from "./backend.ts";
export { createSecretService, makeRedactor, type SecretServiceExt } from "./service.ts";

export function createSecrets(s: Services, opts: { backend?: SecretBackend } = {}): SecretServiceExt {
  return createSecretService(s, opts.backend ?? chooseBackend(s.paths.secrets));
}

type Body = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const REQUEST_STATES: SecretRequest["state"][] = ["open", "granted", "denied"];

/** Narrows s.secrets to the extended service when main.ts wired ours (it does); falls back to the interface. */
const ext = (s: Services): Partial<SecretServiceExt> => s.secrets as Partial<SecretServiceExt>;

export const register: Register = (r, s) => {
  r.get("/api/secrets", () => s.secrets.list());

  r.get("/api/secrets/requests", ({ url }) => {
    const st = url.searchParams.get("state");
    if (st && !REQUEST_STATES.includes(st as SecretRequest["state"])) throw badRequest("state must be open, granted or denied");
    return s.secrets.requests((st || undefined) as SecretRequest["state"] | undefined);
  });

  r.get("/api/secrets/audit", ({ url }) => {
    const n = Number(url.searchParams.get("limit") ?? 200);
    return s.secrets.audit(Number.isFinite(n) && n > 0 ? Math.min(n, 5000) : 200);
  });

  r.post("/api/secrets/requests/:id/grant", async (c) => {
    const b = await c.json<Body>();
    return s.secrets.grant(c.params.id, { value: str(b.value), grants: (b.grants ?? []) as string[] });
  });

  r.post("/api/secrets/requests/:id/deny", (c) => s.secrets.deny(c.params.id));

  r.post("/api/secrets", async (c) => {
    const b = await c.json<Body>();
    const name = validName(b.name);
    if (await exists(s, name)) throw conflict(`${name} already exists; PATCH /api/secrets/${name} to change it`);
    return s.secrets.upsert(name, pick(b));
  });

  r.patch("/api/secrets/:name", async (c) => {
    const name = validName(c.params.name);
    if (!(await exists(s, name))) throw notFound(`No secret ${name}`);
    return s.secrets.upsert(name, pick(await c.json<Body>()));
  });

  r.delete("/api/secrets/:name", async (c) => {
    await s.secrets.remove(validName(c.params.name));
    return { ok: true };
  });

  r.post("/api/agent/secrets/need", async (c) => {
    const run = c.runToken ? await s.engine.runForToken(c.runToken) : null;
    if (!run) throw new HttpError(401, "unknown run token");
    const b = await c.json<Body>();
    const request = await s.secrets.request({
      name: validName(b.name), project: run.project, run: run.id, task: run.task || null,
      harness: run.runner?.harness ?? null, why: str(b.why) ?? "",
    });
    const status = request.state === "open" ? "pending" : request.state;
    return { status, request };
  });
};

function pick(b: Body): { value?: string; grants?: string[]; note?: string; expires_at?: string | null } {
  const out: { value?: string; grants?: string[]; note?: string; expires_at?: string | null } = {};
  if (b.value !== undefined) out.value = b.value as string;
  if (b.grants !== undefined) out.grants = b.grants as string[];
  if (b.note !== undefined) out.note = b.note as string;
  if (b.expires_at !== undefined) out.expires_at = b.expires_at as string | null;
  return out;
}

async function exists(s: Services, name: string): Promise<boolean> {
  const e = ext(s);
  if (e.exists) return e.exists(name);
  return (await s.secrets.list()).some((m) => m.name === name);
}
