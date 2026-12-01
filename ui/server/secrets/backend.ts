// Where secret VALUES live. Metadata (grants, notes, expiry) is markdown in secrets/<NAME>.md; values never are.
//   keychain  macOS `security` tool, generic password, service "factory", account NAME (default on darwin)
//   file      AES-256-GCM vault at secrets/.vault (tests, non-darwin). Key: FACTORY_VAULT_KEY or secrets/.vault.key (0600)
// Pick with FACTORY_SECRETS_BACKEND=keychain|file. No value ever reaches argv, a log line or an error message.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface SecretBackend {
  readonly kind: "keychain" | "file" | "memory";
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  has(name: string): Promise<boolean>;
}

export const KEYCHAIN_SERVICE = "factory";

// ---------- keychain ----------

interface RunResult { code: number; stdout: string; stderr: string }
type Runner = (argv: string[], stdin?: string) => Promise<RunResult>;

const runProc: Runner = async (argv, stdin) => {
  const p = Bun.spawn(argv, { stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (stdin !== undefined && p.stdin) { p.stdin.write(stdin); await p.stdin.end(); }
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
};

const NOT_FOUND = 44; // errSecItemNotFound as `security` reports it

/** `password: "text"` or `password: 0x6869  "hi"` (stderr of `find-generic-password -g`) → value. */
export function parseSecurityPassword(stderr: string): string | null {
  const line = stderr.split("\n").find((l) => l.startsWith("password:"));
  if (!line) return null;
  const rest = line.slice("password:".length).trim();
  if (rest === "") return "";
  const hex = /^0x([0-9A-Fa-f]*)/.exec(rest);
  if (hex) return Buffer.from(hex[1], "hex").toString("utf8");
  const a = rest.indexOf('"'), b = rest.lastIndexOf('"');
  return a >= 0 && b > a ? rest.slice(a + 1, b) : null;
}

/**
 * The value goes to `security -i` on stdin as hex (`-X`), so it never appears in `ps` and needs no quoting;
 * multi-line values (ssh keys) survive. Reads parse `-g` output, which hex-encodes anything non-printable.
 */
export function keychainBackend(opts: { run?: Runner } = {}): SecretBackend {
  const run = opts.run ?? runProc;
  const fail = (what: string, r: RunResult) =>
    new Error(`keychain ${what} failed (security exit ${r.code})`); // stderr may echo arguments; keep it out
  return {
    kind: "keychain",
    async get(name) {
      const r = await run(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-g"]);
      if (r.code === NOT_FOUND) return null;
      if (r.code !== 0) throw fail("read", r);
      return parseSecurityPassword(r.stderr);
    },
    async has(name) {
      const r = await run(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]);
      if (r.code === NOT_FOUND) return false;
      if (r.code !== 0) throw fail("lookup", r);
      return true;
    },
    async set(name, value) {
      const hex = Buffer.from(value, "utf8").toString("hex");
      const cmd = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${name} -l "factory ${name}" -X ${hex}\n`;
      const r = await run(["security", "-i"], cmd);
      if (r.code !== 0) throw fail("write", r);
    },
    async delete(name) {
      const r = await run(["security", "delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name]);
      if (r.code !== 0 && r.code !== NOT_FOUND) throw fail("delete", r);
    },
  };
}

// ---------- file vault ----------

interface VaultFile { v: 1; iv: string; tag: string; data: string }

function keyFromString(s: string): Buffer {
  const t = s.trim();
  return /^[0-9a-fA-F]{64}$/.test(t) ? Buffer.from(t, "hex") : createHash("sha256").update(t, "utf8").digest();
}

async function writePrivate(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** AES-256-GCM over the whole name→value map, rewritten atomically (0600) on every change. */
export function fileBackend(opts: { dir: string; key?: string | null }): SecretBackend {
  const vaultPath = join(opts.dir, ".vault");
  const keyPath = join(opts.dir, ".vault.key");
  let keyP: Promise<Buffer> | null = null;
  const key = () => (keyP ??= (async () => {
    if (opts.key) return keyFromString(opts.key);
    try { return keyFromString(await readFile(keyPath, "utf8")); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const k = randomBytes(32);
    await writePrivate(keyPath, k.toString("hex") + "\n");
    return k;
  })());

  async function load(): Promise<Record<string, string>> {
    let raw: string;
    try { raw = await readFile(vaultPath, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw e;
    }
    const f = JSON.parse(raw) as VaultFile;
    try {
      const d = createDecipheriv("aes-256-gcm", await key(), Buffer.from(f.iv, "base64"));
      d.setAuthTag(Buffer.from(f.tag, "base64"));
      const plain = Buffer.concat([d.update(Buffer.from(f.data, "base64")), d.final()]).toString("utf8");
      return JSON.parse(plain) as Record<string, string>;
    } catch {
      throw new Error(`secret vault ${vaultPath} could not be decrypted (wrong FACTORY_VAULT_KEY?)`);
    }
  }
  async function save(map: Record<string, string>): Promise<void> {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", await key(), iv);
    const data = Buffer.concat([c.update(JSON.stringify(map), "utf8"), c.final()]);
    const f: VaultFile = { v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
    await writePrivate(vaultPath, JSON.stringify(f) + "\n");
  }
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.catch(() => {}).then(fn);
    chain = next;
    return next;
  };
  return {
    kind: "file",
    get: (name) => serial(async () => (await load())[name] ?? null),
    has: (name) => serial(async () => Object.hasOwn(await load(), name)),
    set: (name, value) => serial(async () => { const m = await load(); m[name] = value; await save(m); }),
    delete: (name) => serial(async () => { const m = await load(); if (Object.hasOwn(m, name)) { delete m[name]; await save(m); } }),
  };
}

/** In-process only; handy for fakes. */
export function memoryBackend(init: Record<string, string> = {}): SecretBackend {
  const m = new Map(Object.entries(init));
  return {
    kind: "memory",
    get: async (n) => m.get(n) ?? null,
    has: async (n) => m.has(n),
    set: async (n, v) => { m.set(n, v); },
    delete: async (n) => { m.delete(n); },
  };
}

/** FACTORY_SECRETS_BACKEND wins; otherwise keychain on darwin, file elsewhere. */
export function chooseBackend(secretsDir: string, env: Record<string, string | undefined> = process.env, platform = process.platform): SecretBackend {
  const want = (env.FACTORY_SECRETS_BACKEND ?? "").trim().toLowerCase() || (platform === "darwin" ? "keychain" : "file");
  if (want === "file") return fileBackend({ dir: secretsDir, key: env.FACTORY_VAULT_KEY ?? null });
  if (want === "keychain") return keychainBackend();
  throw new Error(`FACTORY_SECRETS_BACKEND must be "keychain" or "file", not "${want}"`);
}
