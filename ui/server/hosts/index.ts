// HostService: the hosts registry ($FACTORY_HOME/hosts/<name>.md) and connections to them.
// `local` always exists, implicitly; its file (when present) only holds the latest check.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HarnessId, Host, RepairRule } from "../../src/shared/model.ts";
import { HARNESS_IDS } from "../../src/shared/model.ts";
import { badRequest, HttpError, notFound } from "../core/http.ts";
import { listMd, nowIso, readMdOrNull, removeFile, writeMd } from "../core/md.ts";
import { SLUG } from "../core/paths.ts";
import type { HostConn, HostService, Register, Services } from "../core/services.ts";
import { localConn, REMOTE_CLI_DIR, SSH_TARGET, sshConn } from "./conn.ts";

export { localConn, sshConn, remoteInvocation, remoteScript, sshArgs } from "./conn.ts";
export { runProc, spawnProc, shq } from "./proc.ts";

const LOCAL: Host = { name: "local", kind: "local", label: "this Mac", status: "ok" };

function normalize(name: string, data: Record<string, unknown>): Host {
  const kind = data.kind === "ssh" ? "ssh" : "local";
  const h: Host = { name, kind };
  if (kind === "ssh") {
    h.ssh = typeof data.ssh === "string" ? data.ssh : null;
    h.port = typeof data.port === "number" ? data.port : null;
  }
  if (typeof data.label === "string") h.label = data.label;
  if (data.status === "ok" || data.status === "unreachable" || data.status === "unknown") h.status = data.status;
  else h.status = "unknown";
  if (data.harnesses && typeof data.harnesses === "object") h.harnesses = data.harnesses as Host["harnesses"];
  if (typeof data.checked_at === "string" || data.checked_at === null) h.checked_at = data.checked_at as string | null;
  const repair = repairRules(data.repair);
  if (repair.length) h.repair = repair;
  return h;
}

/** The host file's `repair:` list; entries without a string `match` and `run`, or whose `match` is not a valid regex, are dropped. */
export function repairRules(raw: unknown): RepairRule[] {
  if (!Array.isArray(raw)) return [];
  const out: RepairRule[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const { match, run, max } = r as Record<string, unknown>;
    if (typeof match !== "string" || !match.trim() || typeof run !== "string" || !run.trim()) continue;
    try { new RegExp(match, "im"); } catch { continue; }
    out.push({ match, run, max: Number.isInteger(max) && (max as number) >= 1 && (max as number) <= 5 ? (max as number) : 1 });
  }
  return out;
}

function validate(h: Partial<Host> & { name: string }): void {
  if (!SLUG.test(h.name)) throw badRequest("host name must be lower-case letters, digits and dashes");
  if (h.name === "local" && h.kind && h.kind !== "local") throw badRequest("`local` is this machine");
  if (h.name !== "local" && h.kind !== "ssh") throw badRequest("only `local` can be kind local; other hosts are kind ssh");
  if (h.kind === "ssh") {
    if (!h.ssh || !SSH_TARGET.test(h.ssh) || h.ssh.startsWith("-")) throw badRequest("ssh target must look like user@host");
    if (h.port != null && !(Number.isInteger(h.port) && h.port > 0 && h.port < 65536)) throw badRequest("bad ssh port");
  }
}

export function createHosts(s: Services): HostService {
  /** Every host name that becomes a path goes through here. */
  const file = (name: string) => {
    if (typeof name !== "string" || !SLUG.test(name)) throw badRequest("host name must be lower-case letters, digits and dashes");
    return join(s.paths.hosts, `${name}.md`);
  };

  async function read(name: string): Promise<Host | null> {
    const doc = await readMdOrNull(file(name));
    if (name === "local") return { ...LOCAL, ...(doc ? normalize("local", doc.data) : {}), kind: "local", name: "local", status: doc?.data.status === "unreachable" ? "unreachable" : "ok" };
    return doc ? normalize(name, doc.data) : null;
  }

  async function save(h: Host): Promise<Host> {
    const prev = await readMdOrNull(file(h.name));
    // Repairs run unsandboxed shell commands: only a hand edit of the file sets them, so its list is kept as written.
    const { repair: _repair, ...rest } = h;
    const data: Record<string, unknown> = { ...(prev?.data ?? {}), ...rest };
    if (h.kind === "local") { delete data.ssh; delete data.port; }
    await writeMd(file(h.name), data, prev?.body ?? "");
    s.bus.emit({ type: "host", host: h.name });
    return (await read(h.name))!;
  }

  const svc: HostService = {
    async list() {
      const names = (await listMd(s.paths.hosts)).map((n) => n.slice(0, -3)).filter((n) => n !== "local" && SLUG.test(n));
      const out: Host[] = [(await read("local"))!];
      for (const n of names) { const h = await read(n); if (h) out.push(h); }
      return out;
    },
    get: (name) => read(name),
    async upsert(h) {
      if (!h || typeof h.name !== "string") throw badRequest("host needs a name");
      const prev = await read(h.name);
      const merged: Host = { ...(prev ?? {}), ...h, kind: h.name === "local" ? "local" : (h.kind ?? prev?.kind ?? "ssh") };
      validate(merged);
      if (prev && prev.kind === "ssh" && (prev.ssh !== merged.ssh || prev.port !== merged.port)) {
        merged.status = "unknown"; merged.harnesses = {}; merged.checked_at = null;
      }
      if (!prev && merged.kind === "ssh") merged.status = "unknown";
      return save(merged);
    },
    async remove(name) {
      if (name === "local") throw badRequest("`local` cannot be removed");
      if (!(await read(name))) throw notFound(`no host ${name}`);
      await removeFile(file(name));
      s.bus.emit({ type: "host", host: name });
    },
    async connect(name) {
      const h = await read(name);
      if (!h) throw notFound(`no host ${name}`);
      return h.kind === "ssh" ? sshConn(h, () => s.agentPort) : localConn(h);
    },
    async check(name) {
      const h = await read(name);
      if (!h) throw notFound(`no host ${name}`);
      const conn = await svc.connect(name);
      const reach = h.kind === "local" ? { code: 0, stdout: "", stderr: "" } : await conn.exec(["true"], { timeoutMs: 20_000 });
      const out: Host = { ...h, checked_at: nowIso() };
      if (reach.code !== 0) {
        out.status = "unreachable";
        return save(out);
      }
      out.status = "ok";
      out.harnesses = await detectHarnesses(s, conn);
      if (h.kind === "ssh") await installCli(s, conn);
      return save(out);
    },
  };
  return svc;
}

async function detectHarnesses(s: Services, conn: HostConn): Promise<NonNullable<Host["harnesses"]>> {
  const ids: HarnessId[] = (() => { try { return s.harnesses.ids(); } catch { return HARNESS_IDS; } })();
  const found = await Promise.all(ids.map(async (id) => {
    let argv: string[];
    try { argv = s.harnesses.get(id).versionCommand(); } catch { return [id, { installed: false, version: null }] as const; }
    const r = await conn.exec(argv, { timeoutMs: 20_000 });
    const version = r.code === 0 ? (r.stdout.trim().split("\n")[0] || null) : null;
    return [id, { installed: r.code === 0, version }] as const;
  }));
  return Object.fromEntries(found);
}

/** Copies bin/factory to ~/.factory-cli/factory on an ssh host, so agents there can call it. */
async function installCli(s: Services, conn: HostConn): Promise<void> {
  if (!existsSync(s.paths.cli)) return;
  const text = readFileSync(s.paths.cli, "utf8");
  const dir = REMOTE_CLI_DIR;
  await conn.exec(["sh", "-c", `mkdir -p ${dir} && cat > ${dir}/factory && chmod +x ${dir}/factory`], { stdin: text, timeoutMs: 30_000 });
}

export const register: Register = (r, s) => {
  r.get("/api/hosts", () => s.hosts.list());
  r.post("/api/hosts", async (c) => {
    const body = await c.json<Host>();
    if (await s.hosts.get(body.name)) throw new HttpError(409, `host ${body.name} exists`);
    return s.hosts.upsert({ ...body, kind: body.kind ?? "ssh" });
  });
  r.patch("/api/hosts/:name", async (c) => {
    const prev = await s.hosts.get(c.params.name);
    if (!prev) throw notFound(`no host ${c.params.name}`);
    const body = await c.json<Partial<Host>>();
    const patch: Partial<Host> = {};
    for (const k of ["label", "ssh", "port"] as const) if (k in body) (patch as Record<string, unknown>)[k] = body[k];
    return s.hosts.upsert({ ...prev, ...patch, name: prev.name });
  });
  r.delete("/api/hosts/:name", async (c) => { await s.hosts.remove(c.params.name); return { ok: true }; });
  r.post("/api/hosts/:name/check", (c) => s.hosts.check(c.params.name));
};
