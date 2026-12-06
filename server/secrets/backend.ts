// Secret value storage:
// - macOS Keychain (`security`, service "factory", account NAME) by default on darwin
//   (compatible with existing Factory v3 Keychain entries!)
// - AES-256-GCM encrypted file vault (`~/.factory/secrets/.vault`) for tests or non-darwin
//   (or when FACTORY_SECRETS_BACKEND=file)
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { platform } from "node:os";
import { secretsDir } from "../core/paths.ts";

export interface SecretBackend {
  readonly kind: "keychain" | "file";
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  has(name: string): Promise<boolean>;
}

export const KEYCHAIN_SERVICE = "factory";
const NOT_FOUND = 44;

interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

type ProcRunner = (argv: string[], stdin?: string) => Promise<ProcResult>;

const defaultProc: ProcRunner = async (argv, stdin) => {
  const proc = Bun.spawn(argv, {
    stdin: stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (stdin !== undefined && proc.stdin) {
    proc.stdin.write(stdin);
    await proc.stdin.end();
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

export function parseSecurityPassword(stderr: string): string | null {
  const line = stderr.split("\n").find((l) => l.startsWith("password:"));
  if (!line) return null;
  const rest = line.slice("password:".length).trim();
  if (rest === "") return "";
  const hex = /^0x([0-9A-Fa-f]*)/.exec(rest);
  if (hex) return Buffer.from(hex[1], "hex").toString("utf8");
  const a = rest.indexOf('"');
  const b = rest.lastIndexOf('"');
  return a >= 0 && b > a ? rest.slice(a + 1, b) : null;
}

export function createKeychainBackend(run: ProcRunner = defaultProc): SecretBackend {
  const fail = (op: string, r: ProcResult) => new Error(`Keychain ${op} failed (security exit ${r.code})`);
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

interface VaultEnvelope {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

function deriveKey(raw: string): Buffer {
  const trimmed = raw.trim();
  return /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, "hex")
    : createHash("sha256").update(trimmed, "utf8").digest();
}

function writePrivateAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
  renameSync(tmp, path);
}

export function createFileVaultBackend(): SecretBackend {
  const vaultPath = () => join(secretsDir(), ".vault");
  const keyPath = () => join(secretsDir(), ".vault.key");

  const getKey = (): Buffer => {
    if (process.env.FACTORY_VAULT_KEY) return deriveKey(process.env.FACTORY_VAULT_KEY);
    const kp = keyPath();
    if (!existsSync(kp)) {
      const generated = randomBytes(32).toString("hex");
      writePrivateAtomic(kp, generated);
      return Buffer.from(generated, "hex");
    }
    return deriveKey(readFileSync(kp, "utf8"));
  };

  const readMap = (): Record<string, string> => {
    const vp = vaultPath();
    if (!existsSync(vp)) return {};
    const env = JSON.parse(readFileSync(vp, "utf8")) as VaultEnvelope;
    const dec = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(env.iv, "hex"));
    dec.setAuthTag(Buffer.from(env.tag, "hex"));
    const plain = Buffer.concat([dec.update(Buffer.from(env.data, "hex")), dec.final()]).toString("utf8");
    return JSON.parse(plain) as Record<string, string>;
  };

  const writeMap = (map: Record<string, string>): void => {
    const iv = randomBytes(12);
    const enc = createCipheriv("aes-256-gcm", getKey(), iv);
    const data = Buffer.concat([enc.update(JSON.stringify(map), "utf8"), enc.final()]);
    const env: VaultEnvelope = {
      v: 1,
      iv: iv.toString("hex"),
      tag: enc.getAuthTag().toString("hex"),
      data: data.toString("hex"),
    };
    writePrivateAtomic(vaultPath(), JSON.stringify(env));
  };

  return {
    kind: "file",
    async get(name) {
      return readMap()[name] ?? null;
    },
    async has(name) {
      return name in readMap();
    },
    async set(name, value) {
      const map = readMap();
      map[name] = value;
      writeMap(map);
    },
    async delete(name) {
      const map = readMap();
      delete map[name];
      writeMap(map);
    },
  };
}

export function getSecretBackend(): SecretBackend {
  const mode = process.env.FACTORY_SECRETS_BACKEND;
  if (mode === "file" || (mode !== "keychain" && platform() !== "darwin")) {
    return createFileVaultBackend();
  }
  return createKeychainBackend();
}
