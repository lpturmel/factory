// Markdown with YAML front matter: the storage format for every piece of factory state.
// Writes are atomic (temp file + rename) so readers never see half a file.
import { mkdir, readFile, rename, writeFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface MdDoc<T = Record<string, unknown>> { data: T; body: string }

const FM = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function parseMd<T = Record<string, unknown>>(text: string): MdDoc<T> {
  const m = FM.exec(text);
  if (!m) return { data: {} as T, body: text };
  const raw = parseYaml(m[1]);
  const data = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as T;
  return { data, body: text.slice(m[0].length).replace(/^\r?\n/, "") };
}

export function renderMd(data: Record<string, unknown>, body = ""): string {
  const clean = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
  const fm = stringifyYaml(clean, { lineWidth: 0 }).trimEnd();
  const b = body.replace(/^\s*\n/, "");
  return `---\n${fm}\n---\n${b ? "\n" + (b.endsWith("\n") ? b : b + "\n") : ""}`;
}

export async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}

export async function readMd<T = Record<string, unknown>>(path: string): Promise<MdDoc<T>> {
  return parseMd<T>(await readFile(path, "utf8"));
}

export async function readMdOrNull<T = Record<string, unknown>>(path: string): Promise<MdDoc<T> | null> {
  try { return await readMd<T>(path); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export async function writeMd(path: string, data: Record<string, unknown>, body = ""): Promise<void> {
  await atomicWrite(path, renderMd(data, body));
}

/** Read-modify-write of front matter, keeping keys the caller doesn't know. Serialized per path. */
const locks = new Map<string, Promise<unknown>>();
export async function updateMd<T extends Record<string, unknown>>(
  path: string,
  fn: (doc: MdDoc<T>) => MdDoc<T> | void | Promise<MdDoc<T> | void>,
): Promise<MdDoc<T>> {
  const prev = locks.get(path) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const doc = (await readMdOrNull<T>(path)) ?? { data: {} as T, body: "" };
    const out = (await fn(doc)) ?? doc;
    await writeMd(path, out.data, out.body);
    return out;
  });
  locks.set(path, next);
  try { return await next; } finally { if (locks.get(path) === next) locks.delete(path); }
}

/** All `*.md` files directly in `dir` (not dot-files), sorted by name. Missing dir → []. */
export async function listMd(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((n) => n.endsWith(".md") && !n.startsWith(".")).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

export async function removeFile(path: string): Promise<void> { await rm(path, { force: true }); }

export const nowIso = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/** `## Heading` section of a markdown body ("" when absent). */
export function section(body: string, heading: string): string {
  const lines = body.split(/\r?\n/);
  const re = new RegExp(`^#{1,6}\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
  const i = lines.findIndex((l) => re.test(l));
  if (i < 0) return "";
  const out: string[] = [];
  for (const l of lines.slice(i + 1)) { if (/^#{1,6}\s/.test(l)) break; out.push(l); }
  return out.join("\n").trim();
}

/** `- [ ] item` / `- [x] item` lines → item texts. */
export function checklist(text: string): { text: string; checked: boolean }[] {
  const out: { text: string; checked: boolean }[] = [];
  for (const l of text.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+\[( |x|X)\]\s+(.*\S)\s*$/.exec(l);
    if (m) out.push({ text: m[2], checked: m[1] !== " " });
  }
  return out;
}
