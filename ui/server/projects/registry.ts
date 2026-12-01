// `$FACTORY_HOME/projects/<slug>.md`: which repos the app knows about. Lives on this Mac, so plain fs is fine.
import { join } from "node:path";
import type { Paths } from "../core/paths.ts";
import { SLUG } from "../core/paths.ts";
import { listMd, readMdOrNull, removeFile, updateMd } from "../core/md.ts";
import { notFound } from "../core/http.ts";
import { errMsg, strOrNull } from "./util.ts";

export interface RegEntry {
  slug: string;
  name: string;
  host: string;
  path: string;
  repo: string | null;
  added_at: string;
  /** Set when the registry file itself can't be read. */
  error: string | null;
}

export const regFile = (p: Paths, slug: string) => join(p.projects, `${slug}.md`);

function toEntry(slug: string, data: Record<string, unknown>): RegEntry {
  return {
    slug,
    name: typeof data.name === "string" && data.name.trim() ? data.name : slug,
    host: typeof data.host === "string" && data.host ? data.host : "local",
    path: typeof data.path === "string" ? data.path : "",
    repo: strOrNull(data.repo),
    added_at: strOrNull(data.added_at) ?? "",
    error: typeof data.path === "string" && data.path ? null : `registry file ${slug}.md has no path`,
  };
}

export async function readEntry(p: Paths, slug: string): Promise<RegEntry | null> {
  if (!SLUG.test(slug)) return null;
  try {
    const doc = await readMdOrNull(regFile(p, slug));
    return doc ? toEntry(slug, doc.data) : null;
  } catch (e) {
    return { slug, name: slug, host: "local", path: "", repo: null, added_at: "", error: `registry file is unreadable: ${errMsg(e)}` };
  }
}

export async function requireEntry(p: Paths, slug: string): Promise<RegEntry> {
  const e = await readEntry(p, slug);
  if (!e) throw notFound(`Project "${slug}" not found`);
  return e;
}

export async function listEntries(p: Paths): Promise<RegEntry[]> {
  const files = await listMd(p.projects);
  const out = await Promise.all(files.map((f) => readEntry(p, f.slice(0, -3))));
  return out.filter((x): x is RegEntry => x !== null);
}

export async function writeEntry(p: Paths, e: Omit<RegEntry, "error">): Promise<void> {
  await updateMd(regFile(p, e.slug), (doc) => ({
    data: { ...doc.data, name: e.name, slug: e.slug, host: e.host, path: e.path, repo: e.repo, added_at: e.added_at },
    body: doc.body,
  }));
}

export async function patchEntry(p: Paths, slug: string, patch: Record<string, unknown>): Promise<void> {
  await updateMd(regFile(p, slug), (doc) => ({ data: { ...doc.data, ...patch }, body: doc.body }));
}

export async function removeEntry(p: Paths, slug: string): Promise<void> {
  await removeFile(regFile(p, slug));
}
