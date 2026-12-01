// What onboarding finds in a folder: git facts, GitHub repo, suggested checks, what it will write.
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import type { HarnessId, InspectResult } from "../../src/shared/model.ts";
import { slugify } from "../core/paths.ts";
import type { HostConn, Services } from "../core/services.ts";
import { listEntries } from "./registry.ts";
import { errMsg, pjoin } from "./util.ts";

/** "owner/name" from a GitHub remote URL (https, ssh, scp-like, git://); null for anything else. */
export function parseGithubRepo(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?(?:www\.)?github\.com(?::\d+)?\/|[^@\s/]+@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i
    .exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Check commands guessed from the repo's build files. `read` returns a repo-relative file or null. */
export async function suggestChecks(read: (rel: string) => Promise<string | null>): Promise<string[]> {
  const out: string[] = [];
  const pkgText = await read("package.json");
  if (pkgText) {
    let scripts: Record<string, unknown> = {};
    try { scripts = (JSON.parse(pkgText) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { /* not JSON */ }
    const [bunLock, bunLockb, pnpm, yarn] = await Promise.all(["bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock"].map(read));
    const pm = bunLock != null || bunLockb != null ? "bun" : pnpm != null ? "pnpm" : yarn != null ? "yarn" : "npm";
    for (const k of ["test", "lint", "typecheck", "build"]) if (typeof scripts[k] === "string") out.push(`${pm} run ${k}`);
  }
  if ((await read("Cargo.toml")) != null) out.push("cargo test");
  if ((await read("pyproject.toml")) != null) out.push("pytest");
  const make = (await read("Makefile")) ?? (await read("makefile"));
  if (make && /^test\s*:/m.test(make)) out.push("make test");
  return out;
}

/** Every file under `dir`, as POSIX paths relative to it. Missing dir → []. Local fs (the template lives in this repo). */
export async function listTree(dir: string, prefix = ""): Promise<string[]> {
  let ents: import("node:fs").Dirent[];
  try { ents = await readdir(join(dir, prefix), { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await listTree(dir, rel)));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

export const templateDir = (s: Services) => join(s.paths.templates, "project", ".factory");

/** `~` and trailing-slash handling. Remote `~` is resolved with the host's $HOME. */
export async function normalizePath(conn: HostConn | null, path: string): Promise<string> {
  let p = path.trim();
  if (p === "~" || p.startsWith("~/")) {
    let home = homedir();
    if (conn && conn.host.kind !== "local") {
      const r = await conn.exec(["printenv", "HOME"]).catch(() => null);
      if (r && r.code === 0 && r.stdout.trim()) home = r.stdout.trim();
    }
    p = home + p.slice(1);
  }
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p.startsWith("/") ? posix.normalize(p) : p;
}

async function git(conn: HostConn, path: string, args: string[]): Promise<string | null> {
  try {
    const r = await conn.exec(["git", "-C", path, ...args], { timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout.trim() : null;
  } catch { return null; }
}

export async function inspectRepo(s: Services, host: string, rawPath: string): Promise<InspectResult> {
  const res: InspectResult = {
    host, path: rawPath, exists: false, isGitRepo: false, defaultBranch: null, repo: null, hasFactoryFolder: false,
    suggestedName: slugify(posix.basename(rawPath.replace(/\/+$/, "")) || "project"), suggestedChecks: [], harnesses: {},
    willWrite: [], problems: [],
  };
  if (typeof rawPath !== "string" || !rawPath.trim()) { res.problems.push("Enter the path of a git repository."); return res; }
  let conn: HostConn;
  try { conn = await s.hosts.connect(host); } catch (e) {
    res.problems.push(`Can't reach host "${host}": ${errMsg(e)}`);
    return res;
  }
  const path = await normalizePath(conn, rawPath);
  res.path = path;
  res.suggestedName = slugify(posix.basename(path) || "project");
  if (!path.startsWith("/")) { res.problems.push(`Use an absolute path (or ~/…), not "${rawPath}".`); return res; }

  const harnessesP = s.hosts.check(host).then((h) => {
    for (const [id, v] of Object.entries(h.harnesses ?? {})) res.harnesses[id as HarnessId] = !!v?.installed;
  }).catch(() => { /* host check is best effort */ });

  res.exists = await conn.exists(path).catch(() => false);
  if (!res.exists) {
    res.problems.push(`No folder at ${path} on ${host}.`);
    await harnessesP;
    return res;
  }
  const prefix = await git(conn, path, ["rev-parse", "--show-prefix"]);
  if (prefix === null) {
    res.problems.push(`${path} is not a git repository. Run \`git init\` there first.`);
  } else if (prefix !== "") {
    const top = await git(conn, path, ["rev-parse", "--show-toplevel"]);
    res.problems.push(`${path} is a subfolder of the git repository at ${top ?? "a parent folder"}; add the repository root instead.`);
  } else {
    res.isGitRepo = true;
    const originHead = await git(conn, path, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    res.defaultBranch = originHead ? originHead.replace(/^origin\//, "")
      : (await git(conn, path, ["symbolic-ref", "--short", "HEAD"])) ?? (await git(conn, path, ["rev-parse", "--abbrev-ref", "HEAD"]));
    res.repo = parseGithubRepo(await git(conn, path, ["remote", "get-url", "origin"]));
  }

  res.hasFactoryFolder = await conn.exists(pjoin(path, ".factory")).catch(() => false);
  res.suggestedChecks = await suggestChecks((rel) => conn.readFile(pjoin(path, rel)).catch(() => null));

  // A repo that already has .factory/project.md owns its pipeline: onboarding copies no template files into it.
  const owned = await conn.exists(pjoin(path, ".factory", "project.md")).catch(() => false);
  const tpl = owned ? [] : await listTree(templateDir(s));
  const want = [...new Set([...tpl, "project.md", "checks.md"])].sort();
  for (const rel of want) {
    if (!(await conn.exists(pjoin(path, ".factory", rel)).catch(() => false))) res.willWrite.push(`.factory/${rel}`);
  }

  const dup = (await listEntries(s.paths)).find((e) => e.host === host && e.path === path);
  if (dup) res.problems.push(`Already added as "${dup.name}" (${dup.slug}).`);
  await harnessesP;
  return res;
}
