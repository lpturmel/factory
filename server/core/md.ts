import { mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import YAML from "yaml";

export interface ParsedMd<T extends Record<string, unknown> = Record<string, unknown>> {
  data: T;
  body: string;
}

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/;

export function parseMd<T extends Record<string, unknown> = Record<string, unknown>>(content: string): ParsedMd<T> {
  const m = FM_RE.exec(content);
  if (!m) return { data: {} as T, body: content.trim() };
  let parsed: unknown = {};
  try {
    parsed = YAML.parse(m[1]) ?? {};
  } catch {
    parsed = {};
  }
  const data = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as T;
  return { data, body: (m[2] ?? "").replace(/^\r?\n/, "") };
}

export function formatMd(data: Record<string, unknown>, body = ""): string {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) clean[k] = v;
  }
  const yamlText = YAML.stringify(clean, { lineWidth: 0 }).trimEnd();
  const trimmedBody = body.replace(/^\r?\n+/, "").trimEnd();
  return trimmedBody ? `---\n${yamlText}\n---\n\n${trimmedBody}\n` : `---\n${yamlText}\n---\n`;
}

/** Atomic write via temp file in same directory + rename, preventing torn/corrupted markdown files. */
export function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

export function writeMdAtomic(filePath: string, data: Record<string, unknown>, body = ""): void {
  writeFileAtomic(filePath, formatMd(data, body));
}

export function readMd<T extends Record<string, unknown> = Record<string, unknown>>(filePath: string): ParsedMd<T> | null {
  if (!existsSync(filePath)) return null;
  return parseMd<T>(readFileSync(filePath, "utf8"));
}

export function appendJsonl(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

export function readJsonl<T = unknown>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  const out: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // Skip malformed trailing line after crash
    }
  }
  return out;
}

/** In-process per-key async mutex to serialize mutations to the same run or project file. */
const locks = new Map<string, Promise<unknown>>();

export async function withLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => next);
  locks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}
