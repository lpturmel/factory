// Small helpers shared by ProjectService and TaskService.
import { posix } from "node:path";
import type { Runner } from "../../src/shared/model.ts";
import { formatRunner, parseRunner } from "../../src/shared/model.ts";
import { badRequest } from "../core/http.ts";

/** Repo paths live on the project's host, which is always POSIX (macOS or Linux over ssh). */
export const pjoin = (...parts: string[]): string => posix.join(...parts);

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Serializes async work per key (read-modify-write of files that share an invariant). */
export function makeLock() {
  const tails = new Map<string, Promise<unknown>>();
  return async function lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = tails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    tails.set(key, next);
    try { return await next; } finally { if (tails.get(key) === next) tails.delete(key); }
  };
}

/** Runner from a Runner object or a "harness/model/effort" string; 400 naming `field` when invalid. */
export function coerceRunner(v: unknown, field: string): Runner {
  const r = typeof v === "string" ? parseRunner(v)
    : v && typeof v === "object" ? parseRunner(formatRunner(v as Runner)) : null;
  if (!r) throw badRequest(`${field}: expected harness/model/effort (e.g. claude-code/opus/high), got ${JSON.stringify(v)}`);
  return r;
}

/** Secret names list; 400 naming `field` on a bad entry. Dedupes, keeps order. */
export function coerceSecretNames(v: unknown, field: string): string[] {
  if (v == null) return [];
  const arr = typeof v === "string" ? v.split(/[,\s]+/).filter(Boolean) : v;
  if (!Array.isArray(arr)) throw badRequest(`${field}: expected a list of secret names`);
  const out: string[] = [];
  for (const x of arr) {
    if (typeof x !== "string" || !SECRET_NAME.test(x)) {
      throw badRequest(`${field}: ${JSON.stringify(x)} is not a secret name (UPPER_SNAKE_CASE, 2-64 characters)`);
    }
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

/** A list of strings from a YAML value that may be a string, a list, or missing. */
export function stringList(v: unknown): string[] {
  if (v == null || v === "") return [];
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
  if (Array.isArray(v)) return v.filter((x) => x != null && x !== "").map(String);
  return [String(v)];
}

export const strOrNull = (v: unknown): string | null =>
  v == null || v === "" ? null : typeof v === "string" ? v : String(v);

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
