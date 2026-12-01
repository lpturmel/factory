// SecretService: metadata in secrets/<NAME>.md, requests in secrets/requests/<id>.md, one audit line per read in
// secrets/audit.md, values in a SecretBackend (backend.ts). Values never go into a file here, a response or an error.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { HarnessId, SecretAuditLine, SecretMeta, SecretRequest } from "../../src/shared/model.ts";
import { HARNESS_IDS } from "../../src/shared/model.ts";
import { badRequest, conflict, notFound } from "../core/http.ts";
import { listMd, nowIso, readMdOrNull, removeFile, updateMd } from "../core/md.ts";
import type { SecretService, Services } from "../core/services.ts";
import type { SecretBackend } from "./backend.ts";

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const REQUEST_ID = /^[a-z0-9][a-z0-9-]{0,95}$/;
const MAX_VALUE = 64 * 1024;
const REDACT_MIN = 4;

export interface SecretServiceExt extends SecretService {
  readonly backendKind: SecretBackend["kind"];
  /** Does `name` exist as metadata? */
  exists(name: string): Promise<boolean>;
  get(name: string): Promise<SecretMeta | null>;
}

type Deps = Pick<Services, "paths" | "bus"> & { engine: Pick<Services["engine"], "onSecretsChanged"> };

interface MetaFm {
  name?: string; grants?: unknown; note?: unknown; expires_at?: unknown;
  created_at?: string; updated_at?: string; last_read_at?: string | null; last_read_by?: string | null;
  [k: string]: unknown;
}
interface RequestFm {
  id?: string; name?: string; project?: string; run?: string | null; task?: string | null; harness?: string | null;
  why?: string; state?: string; created_at?: string; resolved_at?: string | null;
  [k: string]: unknown;
}

export function validName(name: unknown): string {
  if (typeof name !== "string" || !SECRET_NAME.test(name)) {
    throw badRequest("Secret names are UPPER_SNAKE_CASE: a letter, then 1-63 of A-Z, 0-9 or _");
  }
  return name;
}

function validValue(v: unknown): string {
  if (typeof v !== "string" || v.length === 0) throw badRequest("value must be a non-empty string");
  if (v.length > MAX_VALUE) throw badRequest(`value is longer than ${MAX_VALUE} characters`);
  return v;
}

function validGrants(g: unknown): string[] {
  if (!Array.isArray(g) || g.some((x) => typeof x !== "string" || !(x === "*" || /^[a-z0-9][a-z0-9-]{0,63}$/.test(x)))) {
    throw badRequest('grants must be a list of project slugs, or ["*"]');
  }
  return normGrants(g as string[]);
}

const normGrants = (g: string[]): string[] => (g.includes("*") ? ["*"] : [...new Set(g)].sort());

function validExpiry(e: unknown): string | null {
  if (e === null || e === undefined || e === "") return null;
  if (typeof e !== "string" || Number.isNaN(Date.parse(e))) throw badRequest("expires_at must be an ISO 8601 time or null");
  return new Date(Date.parse(e)).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const strOr = (v: unknown, d: string | null): string | null => (typeof v === "string" ? v : v instanceof Date ? v.toISOString() : d);
const grantsOf = (v: unknown): string[] => (Array.isArray(v) ? normGrants(v.filter((x): x is string => typeof x === "string")) : []);

export const covers = (grants: string[], project: string): boolean => grants.includes("*") || grants.includes(project);
export const isExpired = (expiresAt: string | null, now = Date.now()): boolean =>
  !!expiresAt && !Number.isNaN(Date.parse(expiresAt)) && Date.parse(expiresAt) <= now;

/** Replaces every value of length ≥ 4 with ‹NAME›, longest value first so overlaps redact fully. */
export function makeRedactor(pairs: { name: string; value: string }[]): (text: string) => string {
  const list = pairs.filter((p) => p.value.length >= REDACT_MIN).sort((a, b) => b.value.length - a.value.length);
  if (!list.length) return (t) => t;
  return (text) => {
    let out = text;
    for (const p of list) if (out.includes(p.value)) out = out.split(p.value).join(`‹${p.name}›`);
    return out;
  };
}

export function createSecretService(s: Deps, backend: SecretBackend): SecretServiceExt {
  const dir = s.paths.secrets;
  const reqDir = s.paths.secretRequests;
  const auditPath = join(dir, "audit.md");
  const metaPath = (name: string) => join(dir, `${name}.md`);
  const reqPath = (id: string) => join(reqDir, `${id}.md`);

  async function readMeta(name: string): Promise<SecretMeta | null> {
    const doc = await readMdOrNull<MetaFm>(metaPath(name));
    if (!doc) return null;
    const d = doc.data;
    return {
      name,
      grants: grantsOf(d.grants),
      note: strOr(d.note, "") ?? "",
      expires_at: strOr(d.expires_at, null),
      created_at: strOr(d.created_at, "") ?? "",
      updated_at: strOr(d.updated_at, "") ?? "",
      last_read_at: strOr(d.last_read_at, null),
      last_read_by: strOr(d.last_read_by, null),
      hasValue: await backend.has(name),
    };
  }

  function toRequest(d: RequestFm, exists: boolean): SecretRequest | null {
    if (!d.id || !d.name || !d.project) return null;
    const st = d.state === "granted" || d.state === "denied" ? d.state : "open";
    const h = HARNESS_IDS.includes(d.harness as HarnessId) ? (d.harness as HarnessId) : null;
    return {
      id: d.id, name: d.name, project: d.project,
      run: strOr(d.run, null), task: strOr(d.task, null), harness: h,
      why: strOr(d.why, "") ?? "", state: st, exists,
      created_at: strOr(d.created_at, "") ?? "", resolved_at: strOr(d.resolved_at, null),
    };
  }

  async function readRequest(id: string): Promise<SecretRequest | null> {
    if (!REQUEST_ID.test(id)) return null;
    const doc = await readMdOrNull<RequestFm>(reqPath(id));
    if (!doc) return null;
    return toRequest(doc.data, doc.data.name ? await backend.has(doc.data.name) : false);
  }

  async function allRequests(): Promise<SecretRequest[]> {
    const out: SecretRequest[] = [];
    const has = new Map<string, boolean>();
    for (const f of await listMd(reqDir)) {
      const doc = await readMdOrNull<RequestFm>(join(reqDir, f));
      if (!doc?.data.name) continue;
      const n = doc.data.name;
      if (!has.has(n)) has.set(n, await backend.has(n));
      const r = toRequest(doc.data, has.get(n)!);
      if (r) out.push(r);
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  }

  async function writeRequest(r: SecretRequest): Promise<void> {
    await updateMd<RequestFm>(reqPath(r.id), (doc) => {
      const { exists: _e, ...fm } = r;
      return { data: { ...doc.data, ...fm }, body: doc.body || `${r.why}\n` };
    });
  }

  async function status(name: string, project: string): Promise<"granted" | "missing" | "ungranted"> {
    if (!SECRET_NAME.test(name)) return "missing";
    if (!(await backend.has(name))) return "missing";
    const m = await readMeta(name);
    if (!m || !covers(m.grants, project) || isExpired(m.expires_at)) return "ungranted";
    return "granted";
  }

  /** Marks open requests that became satisfiable as granted. Returns how many changed. */
  async function settleOpen(onlyName?: string): Promise<number> {
    let n = 0;
    for (const r of await allRequests()) {
      if (r.state !== "open" || (onlyName && r.name !== onlyName)) continue;
      if ((await status(r.name, r.project)) !== "granted") continue;
      await writeRequest({ ...r, state: "granted", resolved_at: nowIso() });
      s.bus.emit({ type: "secret", name: r.name, request: r.id });
      n++;
    }
    return n;
  }

  async function notifyEngine(): Promise<void> {
    try { await s.engine.onSecretsChanged(); } catch (e) {
      console.warn(`[secrets] engine.onSecretsChanged failed: ${(e as Error).message}`);
    }
  }

  async function grantedValues(project: string): Promise<{ name: string; value: string }[]> {
    const out: { name: string; value: string }[] = [];
    for (const f of await listMd(dir)) {
      const name = f.slice(0, -3);
      if (!SECRET_NAME.test(name)) continue;
      const doc = await readMdOrNull<MetaFm>(metaPath(name));
      if (!doc || !covers(grantsOf(doc.data.grants), project) || isExpired(strOr(doc.data.expires_at, null))) continue;
      const v = await backend.get(name);
      if (v) out.push({ name, value: v });
    }
    return out;
  }

  const svc: SecretServiceExt = {
    backendKind: backend.kind,

    async list() {
      const out: SecretMeta[] = [];
      for (const f of await listMd(dir)) {
        const name = f.slice(0, -3);
        if (!SECRET_NAME.test(name)) continue;
        const m = await readMeta(name);
        if (m) out.push(m);
      }
      return out;
    },

    async get(name) { return SECRET_NAME.test(name) ? readMeta(name) : null; },
    async exists(name) { return SECRET_NAME.test(name) && (await readMdOrNull(metaPath(name))) !== null; },

    async upsert(name, p) {
      validName(name);
      const value = p.value === undefined ? undefined : validValue(p.value);
      const grants = p.grants === undefined ? undefined : validGrants(p.grants);
      const expires = p.expires_at === undefined ? undefined : validExpiry(p.expires_at);
      if (p.note !== undefined && typeof p.note !== "string") throw badRequest("note must be a string");
      if (value !== undefined) await backend.set(name, value);
      const now = nowIso();
      await updateMd<MetaFm>(metaPath(name), (doc) => {
        const d = doc.data;
        return {
          data: {
            ...d,
            name,
            grants: grants ?? grantsOf(d.grants),
            note: p.note ?? strOr(d.note, "") ?? "",
            expires_at: expires !== undefined ? expires : strOr(d.expires_at, null),
            created_at: strOr(d.created_at, null) ?? now,
            updated_at: now,
            last_read_at: strOr(d.last_read_at, null),
            last_read_by: strOr(d.last_read_by, null),
          },
          body: doc.body,
        };
      });
      s.bus.emit({ type: "secret", name });
      if ((await settleOpen(name)) > 0 || grants !== undefined || value !== undefined || expires !== undefined) await notifyEngine();
      return (await readMeta(name))!;
    },

    async remove(name) {
      validName(name);
      if (!(await readMdOrNull(metaPath(name))) && !(await backend.has(name))) throw notFound(`No secret ${name}`);
      await backend.delete(name);
      await removeFile(metaPath(name));
      s.bus.emit({ type: "secret", name });
    },

    async requests(state) {
      const all = await allRequests();
      return state ? all.filter((r) => r.state === state) : all;
    },

    async request(r) {
      const name = validName(r.name);
      if (typeof r.project !== "string" || !r.project) throw badRequest("project is required");
      const run = r.run ?? null;
      const why = typeof r.why === "string" ? r.why.trim().slice(0, 2000) : "";
      const all = await allRequests();
      const same = (x: SecretRequest) => x.name === name && x.project === r.project && x.run === run;
      const usable = (await status(name, r.project)) === "granted";
      const open = all.find((x) => same(x) && x.state === "open");
      if (open) {
        if (!usable) return open;
        const done: SecretRequest = { ...open, state: "granted", resolved_at: nowIso(), exists: true };
        await writeRequest(done);
        s.bus.emit({ type: "secret", name, request: done.id });
        return done;
      }
      if (usable) {
        const prev = all.find((x) => same(x) && x.state === "granted");
        if (prev) return prev;
      }
      const now = nowIso();
      const id = `${name.toLowerCase().replace(/_/g, "-").slice(0, 60)}-${now.replace(/[-:TZ]/g, "").slice(0, 14)}-${randomBytes(2).toString("hex")}`;
      const created: SecretRequest = {
        id, name, project: r.project, run, task: r.task ?? null, harness: r.harness ?? null, why,
        state: usable ? "granted" : "open", exists: await backend.has(name),
        created_at: now, resolved_at: usable ? now : null,
      };
      await writeRequest(created);
      s.bus.emit({ type: "secret", name, request: id });
      return created;
    },

    async grant(id, p) {
      const req = await readRequest(id);
      if (!req) throw notFound(`No secret request ${id}`);
      const value = p.value === undefined || p.value === null || p.value === "" ? undefined : validValue(p.value);
      const extra = p.grants === undefined ? [] : validGrants(p.grants);
      if (value !== undefined) await backend.set(req.name, value);
      else if (!(await backend.has(req.name))) throw badRequest(`${req.name} has no stored value yet; provide one to grant it`);
      const now = nowIso();
      await updateMd<MetaFm>(metaPath(req.name), (doc) => {
        const d = doc.data;
        const grants = normGrants([...grantsOf(d.grants), ...extra, req.project]);
        return {
          data: {
            ...d, name: req.name, grants,
            note: strOr(d.note, "") ?? "",
            expires_at: strOr(d.expires_at, null),
            created_at: strOr(d.created_at, null) ?? now, updated_at: now,
            last_read_at: strOr(d.last_read_at, null), last_read_by: strOr(d.last_read_by, null),
          },
          body: doc.body,
        };
      });
      const done: SecretRequest = { ...req, state: "granted", resolved_at: now, exists: true };
      await writeRequest(done);
      s.bus.emit({ type: "secret", name: req.name, request: id });
      await settleOpen(req.name);
      await notifyEngine();
      return (await readRequest(id)) ?? done;
    },

    async deny(id) {
      const req = await readRequest(id);
      if (!req) throw notFound(`No secret request ${id}`);
      if (req.state === "granted") throw conflict(`Request ${id} is already granted; remove the grant on the secret instead`);
      const done: SecretRequest = { ...req, state: "denied", resolved_at: nowIso() };
      await writeRequest(done);
      s.bus.emit({ type: "secret", name: req.name, request: id });
      await notifyEngine();
      return done;
    },

    status,

    async resolve(project, names, by) {
      const out: Record<string, string> = {};
      const now = nowIso();
      for (const name of [...new Set(names)]) {
        if ((await status(name, project)) !== "granted") continue;
        const v = await backend.get(name);
        if (v === null) continue;
        out[name] = v;
        await mkdir(dir, { recursive: true });
        await appendFile(auditPath, `- ${now} ${name} ${oneLine(by)}\n`, "utf8");
        await updateMd<MetaFm>(metaPath(name), (doc) => ({ data: { ...doc.data, last_read_at: now, last_read_by: oneLine(by) }, body: doc.body }));
      }
      return out;
    },

    async redactor(project) {
      return makeRedactor(await grantedValues(project));
    },

    async audit(limit = 200) {
      let text: string;
      try { text = await readFile(auditPath, "utf8"); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
      }
      const out: SecretAuditLine[] = [];
      for (const l of text.split("\n")) {
        const m = /^- (\S+) (\S+) (.*)$/.exec(l);
        if (m) out.push({ at: m[1], name: m[2], by: m[3] });
      }
      return out.reverse().slice(0, Math.max(0, limit));
    },
  };
  return svc;
}

const oneLine = (s: string): string => (String(s ?? "").replace(/\s+/g, " ").trim() || "unknown").slice(0, 200);

