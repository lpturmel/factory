import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { SecretMeta } from "../../shared/types.ts";
import { readMd, withLock, writeMdAtomic } from "../core/md.ts";
import { secretsDir } from "../core/paths.ts";
import { bus } from "../core/bus.ts";
import { getSecretBackend } from "./backend.ts";

const NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

export function validateSecretName(name: string): string {
  const trimmed = name.trim();
  if (!NAME_RE.test(trimmed)) {
    throw new Error(`Invalid secret name "${name}". Use UPPER_SNAKE_CASE (e.g. OPENAI_API_KEY).`);
  }
  return trimmed;
}

function metaPath(name: string): string {
  return join(secretsDir(), `${name}.md`);
}

function parseMetaFile(name: string): Omit<SecretMeta, "hasValue"> | null {
  const parsed = readMd<Record<string, any>>(metaPath(name));
  if (!parsed) return null;
  const d = parsed.data;
  const now = new Date().toISOString();
  return {
    name: String(d.name ?? name),
    grants: Array.isArray(d.grants) ? d.grants.map(String) : [],
    note: typeof d.note === "string" ? d.note : "",
    expiresAt: typeof d.expires_at === "string" ? d.expires_at : typeof d.expiresAt === "string" ? d.expiresAt : null,
    createdAt: String(d.created_at ?? d.createdAt ?? now),
    updatedAt: String(d.updated_at ?? d.updatedAt ?? now),
    lastReadAt: typeof d.last_read_at === "string" ? d.last_read_at : typeof d.lastReadAt === "string" ? d.lastReadAt : null,
    lastReadBy: typeof d.last_read_by === "string" ? d.last_read_by : typeof d.lastReadBy === "string" ? d.lastReadBy : null,
  };
}

function writeMetaFile(meta: Omit<SecretMeta, "hasValue">): void {
  mkdirSync(secretsDir(), { recursive: true });
  writeMdAtomic(metaPath(meta.name), {
    name: meta.name,
    grants: meta.grants,
    note: meta.note,
    expires_at: meta.expiresAt,
    created_at: meta.createdAt,
    updated_at: meta.updatedAt,
    last_read_at: meta.lastReadAt,
    last_read_by: meta.lastReadBy,
  });
}

export async function listSecrets(): Promise<SecretMeta[]> {
  const dir = secretsDir();
  if (!existsSync(dir)) return [];
  const backend = getSecretBackend();
  const out: SecretMeta[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md") || file === "audit.md") continue;
    const name = file.slice(0, -3);
    if (!NAME_RE.test(name)) continue;
    const meta = parseMetaFile(name);
    if (!meta) continue;
    let hasValue = false;
    try {
      hasValue = await backend.has(meta.name);
    } catch {
      hasValue = false;
    }
    out.push({ ...meta, hasValue });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function upsertSecret(input: {
  name: string;
  value?: string;
  grants?: string[];
  note?: string;
  expiresAt?: string | null;
}): Promise<SecretMeta> {
  const name = validateSecretName(input.name);
  return withLock(`secret:${name}`, async () => {
    const backend = getSecretBackend();
    const existing = parseMetaFile(name);
    const now = new Date().toISOString();

    if (typeof input.value === "string" && input.value.length > 0) {
      await backend.set(name, input.value);
    } else if (!existing) {
      throw new Error("Secret value is required when creating a new secret.");
    }

    const meta: Omit<SecretMeta, "hasValue"> = {
      name,
      grants: input.grants !== undefined ? [...new Set(input.grants.map((g) => g.trim()).filter(Boolean))] : existing?.grants ?? [],
      note: input.note !== undefined ? input.note.trim() : existing?.note ?? "",
      expiresAt: input.expiresAt !== undefined ? input.expiresAt : existing?.expiresAt ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastReadAt: existing?.lastReadAt ?? null,
      lastReadBy: existing?.lastReadBy ?? null,
    };

    writeMetaFile(meta);
    const hasValue = await backend.has(name);
    bus.emit({ type: "secrets:updated" });
    return { ...meta, hasValue };
  });
}

export async function deleteSecret(name: string): Promise<boolean> {
  const valid = validateSecretName(name);
  return withLock(`secret:${valid}`, async () => {
    const p = metaPath(valid);
    const existed = existsSync(p);
    if (existed) rmSync(p, { force: true });
    await getSecretBackend().delete(valid).catch(() => {});
    bus.emit({ type: "secrets:updated" });
    return existed;
  });
}

function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return !Number.isNaN(ts) && ts <= Date.now();
}

/**
 * Resolves all non-expired secrets granted to `projectSlug` (either explicitly or via `"*"`),
 * records `lastReadAt`/`lastReadBy`, and returns `{ env, values }` for injection & log redaction.
 */
export async function resolveProjectSecrets(
  projectSlug: string,
  runId: string,
): Promise<{ env: Record<string, string>; values: string[] }> {
  const all = await listSecrets();
  const backend = getSecretBackend();
  const env: Record<string, string> = {};
  const values: string[] = [];
  const now = new Date().toISOString();

  for (const s of all) {
    if (!s.grants.includes("*") && !s.grants.includes(projectSlug)) continue;
    if (isExpired(s.expiresAt)) continue;
    let val: string | null = null;
    try {
      val = await backend.get(s.name);
    } catch {
      continue;
    }
    if (!val) continue;
    env[s.name] = val;
    if (val.length >= 4) values.push(val);
    writeMetaFile({ ...s, lastReadAt: now, lastReadBy: runId });
  }

  return { env, values };
}

export function redactSecrets(text: string, secretValues: string[]): string {
  let out = text;
  for (const val of secretValues) {
    if (!val || val.length < 4) continue;
    if (out.includes(val)) out = out.split(val).join("[REDACTED]");
  }
  return out;
}
