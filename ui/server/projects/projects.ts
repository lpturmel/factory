// ProjectService: the registry, onboarding, and the `.factory/` markdown a project owns.
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import type { OnboardRequest, Project, ProjectSettings, RunSummary, Step, TaskStatus } from "../../src/shared/model.ts";
import { TASK_STATUSES } from "../../src/shared/model.ts";
import { badRequest, conflict, HttpError, notFound } from "../core/http.ts";
import { checklist, nowIso, parseMd, renderMd } from "../core/md.ts";
import { SLUG, slugify, tilde } from "../core/paths.ts";
import type { HostConn, ProjectService, Services } from "../core/services.ts";
import { factoryPath, parseStep, shBlock, STEP_FILE } from "./files.ts";
import { inspectRepo, listTree, templateDir } from "./inspect.ts";
import { listEntries, patchEntry, readEntry, removeEntry, requireEntry, writeEntry, type RegEntry } from "./registry.ts";
import { DEFAULT_SETTINGS, parseSettings, settingsToData, validatePatch } from "./settings.ts";
import { readCards } from "./tasks.ts";
import { errMsg, makeLock, pjoin } from "./util.ts";
import { Watchers } from "./watch.ts";

export interface ProjectServiceImpl extends ProjectService {
  /** Closes every `.factory/` watcher (tests, shutdown). */
  close(): void;
  /** Re-attaches watchers to the registered local projects. */
  syncWatchers(): Promise<void>;
}

const emptyCounts = (): Project["counts"] => ({
  tasks: Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>,
  running: 0,
  needsYou: 0,
});

const PROJECT_MD_BODY = "# Project settings\n\nDefaults for every run of this project. Edit here or in the app's project settings.\n";

/** Replaces the inside of the first ```sh block, or appends one. */
export function withChecks(text: string, checks: string[]): string {
  const lines = checks.map((c) => c.trim()).filter(Boolean);
  const block = "```sh\n" + lines.map((l) => l + "\n").join("") + "```";
  if (shBlock(text) !== null) return text.replace(/^```(?:sh|bash|shell|zsh)[^\n]*\n[\s\S]*?^```/m, () => block);
  const head = text.trim() ? text.replace(/\s*$/, "\n\n") : "# Checks\n\nCommands that must pass before a change is done, run from the repo root.\n\n";
  return head + block + "\n";
}

export function createProjects(s: Services, opts: { watch?: boolean } = {}): ProjectServiceImpl {
  const lock = makeLock();
  const watchers = new Watchers(s.bus);
  const watchOn = opts.watch ?? true;

  const conn = (e: RegEntry): Promise<HostConn> => s.hosts.connect(e.host);
  const fdir = (e: RegEntry) => pjoin(e.path, ".factory");
  const emit = (project: string) => s.bus.emit({ type: "project", project });

  async function usable(slug: string): Promise<{ e: RegEntry; c: HostConn }> {
    const e = await requireEntry(s.paths, slug);
    if (e.error) throw conflict(`Project "${slug}": ${e.error}`);
    return { e, c: await conn(e) };
  }

  async function build(e: RegEntry): Promise<Project> {
    const p: Project = {
      slug: e.slug, name: e.name, host: e.host, path: e.path, displayPath: tilde(e.path), repo: e.repo, added_at: e.added_at,
      status: "ok", error: null, settings: null, counts: emptyCounts(),
    };
    const fail = (status: Project["status"], error: string) => Object.assign(p, { status, error });
    if (e.error) return fail("unreadable", e.error);
    let c: HostConn;
    try { c = await conn(e); } catch (err) { return fail("unreadable", `Can't reach host "${e.host}": ${errMsg(err)}`); }
    try {
      if (!(await c.exists(e.path))) {
        return fail("missing", `No folder at ${p.displayPath} on ${e.host}. If the repo moved, remove this project and add it again from its new path.`);
      }
      const text = await c.readFile(pjoin(fdir(e), "project.md"));
      if (text == null) return fail("missing", `.factory/project.md is missing in ${p.displayPath}. Add the project again to restore the .factory/ folder.`);
      try { p.settings = parseSettings(parseMd(text).data); } catch (err) {
        return fail("unreadable", `.factory/project.md: ${errMsg(err).split("\n")[0]}`);
      }
      for (const card of await readCards(c, e.path, e.slug)) p.counts.tasks[card.task.status]++;
    } catch (err) {
      return fail("unreadable", `Can't read ${p.displayPath}: ${errMsg(err)}`);
    }
    let runs: RunSummary[] = [];
    try { runs = await s.engine.list({ project: e.slug, active: true }); } catch { /* engine not ready: no run counts */ }
    p.counts.running = runs.filter((r) => r.state === "running").length;
    p.counts.needsYou = runs.filter((r) => r.state === "needs-you" || r.state === "waiting-secrets").length;
    return p;
  }

  async function syncWatchers(): Promise<void> {
    if (!watchOn) return;
    const want: { project: string; dir: string }[] = [];
    for (const e of await listEntries(s.paths)) {
      if (e.error) continue;
      const host = await s.hosts.get(e.host).catch(() => null);
      if (host?.kind === "local") want.push({ project: e.slug, dir: join(e.path, ".factory") });
    }
    watchers.sync(want);
  }
  const resync = () => { syncWatchers().catch((err) => console.warn("[projects] watch:", errMsg(err))); };
  if (watchOn) setTimeout(resync, 0);

  async function readProjectMd(c: HostConn, e: RegEntry): Promise<{ data: Record<string, unknown>; body: string } | null> {
    const text = await c.readFile(pjoin(fdir(e), "project.md"));
    if (text == null) return null;
    try { return parseMd(text); } catch (err) {
      throw new HttpError(409, `.factory/project.md: front matter is not valid YAML: ${errMsg(err).split("\n")[0]}`);
    }
  }

  async function uniqueSlug(name: string): Promise<string> {
    const taken = new Set((await listEntries(s.paths)).map((x) => x.slug));
    const base = slugify(name);
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base.slice(0, 60).replace(/-+$/, "")}-${n}`;
    return slug;
  }

  /** `backlog: github` needs a GitHub remote, gh access to the repo with issues on, and the label. 400 otherwise. */
  async function prepareGithub(repo: string | null, label: string): Promise<void> {
    if (!repo) throw badRequest("backlog: GitHub issues need a GitHub remote (origin) on the repo. Add one, or keep the local backlog.");
    if (!s.backlog) return;
    try { await s.backlog.prepare(repo, label); } catch (err) {
      throw badRequest(`backlog: can't use GitHub issues of ${repo}: ${errMsg(err)}`);
    }
  }
  const kickSync = (slug: string) => {
    s.backlog?.sync(slug).catch((err) => console.warn(`[backlog] ${slug}: ${errMsg(err)}`));
  };

  const svc: ProjectServiceImpl = {
    async list() {
      const out = await Promise.all((await listEntries(s.paths)).map(build));
      resync();
      return out;
    },

    async get(slug) {
      const e = await readEntry(s.paths, slug);
      return e ? build(e) : null;
    },

    async require(slug) {
      const p = await svc.get(slug);
      if (!p) throw notFound(`Project "${slug}" not found`);
      return p;
    },

    inspect: (host, path) => inspectRepo(s, host || "local", path),

    async onboard(req: OnboardRequest) {
      if (!req || typeof req !== "object") throw badRequest("Expected a JSON object");
      if (req.host !== undefined && req.host !== null && req.host !== "" && (typeof req.host !== "string" || !SLUG.test(req.host))) throw badRequest("host: not a host name");
      const host = typeof req.host === "string" && req.host ? req.host : "local";
      if (typeof req.path !== "string" || !req.path.trim()) throw badRequest("path: required");
      if (req.name !== undefined && (typeof req.name !== "string")) throw badRequest("name: expected text");
      if (req.checks !== undefined && (!Array.isArray(req.checks) || req.checks.some((x) => typeof x !== "string"))) {
        throw badRequest("checks: expected a list of shell commands");
      }
      const patch = validatePatch((req.settings ?? {}) as Record<string, unknown>);

      return lock("registry", async () => {
        const ins = await inspectRepo(s, host, req.path);
        const dup = ins.problems.find((x) => x.startsWith("Already added"));
        if (dup) throw conflict(dup);
        if (ins.problems.length) throw badRequest(ins.problems.join(" "));
        if (patch.backlog === "github") await prepareGithub(ins.repo, patch.backlog_label ?? DEFAULT_SETTINGS.backlog_label);
        const c = await s.hosts.connect(host);
        const repo = ins.path;
        const dir = pjoin(repo, ".factory");
        const had = async (rel: string) => c.exists(pjoin(dir, rel));
        const hadProjectMd = await had("project.md");
        const hadChecks = await had("checks.md");

        // 1. Template files that aren't there yet (never overwrite what the repo already has).
        // A repo that already has .factory/project.md owns its pipeline: copy nothing into it,
        // or template steps with other names would join its own steps.
        const tdir = templateDir(s);
        for (const rel of hadProjectMd ? [] : await listTree(tdir)) {
          const dest = pjoin(dir, rel);
          if (await c.exists(dest)) continue;
          await c.writeFile(dest, await readFile(join(tdir, ...rel.split("/")), "utf8"));
        }

        // 2. project.md: template/existing front matter + the chosen settings, body kept.
        const pmPath = pjoin(dir, "project.md");
        const pmText = await c.readFile(pmPath);
        let doc: { data: Record<string, unknown>; body: string } = { data: {}, body: PROJECT_MD_BODY };
        if (pmText != null) {
          try { doc = parseMd(pmText); } catch (err) {
            throw badRequest(`.factory/project.md: front matter is not valid YAML: ${errMsg(err).split("\n")[0]}`);
          }
        }
        const raw: Record<string, unknown> = { ...doc.data, ...patch };
        if (patch.base_branch === undefined && (!hadProjectMd || raw.base_branch == null) && ins.defaultBranch) {
          raw.base_branch = ins.defaultBranch;
        }
        const settings = parseSettings(raw);
        await c.writeFile(pmPath, renderMd(settingsToData(doc.data, settings), doc.body || PROJECT_MD_BODY));

        // 3. checks.md: the given (or suggested) checks, unless the repo already had its own.
        if (!hadChecks) {
          const cur = (await c.readFile(pjoin(dir, "checks.md"))) ?? "";
          await c.writeFile(pjoin(dir, "checks.md"), withChecks(cur, req.checks ?? ins.suggestedChecks));
        }

        // 4. Register.
        const name = req.name?.trim() || posix.basename(repo);
        const slug = await uniqueSlug(name);
        await writeEntry(s.paths, { slug, name, host, path: repo, repo: ins.repo, added_at: nowIso() });
        emit(slug);
        resync();
        if (settings.backlog === "github") kickSync(slug);
        return build((await readEntry(s.paths, slug))!);
      });
    },

    async update(slug, patch) {
      await requireEntry(s.paths, slug);
      if (!patch || typeof patch !== "object") throw badRequest("Expected a JSON object");
      if (patch.name !== undefined) {
        if (typeof patch.name !== "string" || !patch.name.trim()) throw badRequest("name: required");
        if (patch.name.length > 100) throw badRequest("name: keep it under 100 characters");
        await patchEntry(s.paths, slug, { name: patch.name.trim() });
      }
      emit(slug);
      return svc.require(slug);
    },

    async remove(slug) {
      await requireEntry(s.paths, slug);
      await removeEntry(s.paths, slug);
      watchers.close(slug);
      emit(slug);
    },

    async settings(slug) {
      const { e, c } = await usable(slug);
      const doc = await readProjectMd(c, e);
      if (!doc) throw notFound(`.factory/project.md not found in ${tilde(e.path)}`);
      try { return parseSettings(doc.data); } catch (err) {
        throw new HttpError(409, `.factory/project.md: ${errMsg(err)}`);
      }
    },

    async saveSettings(slug, p) {
      const patch = validatePatch(p as Record<string, unknown>);
      const { e, c } = await usable(slug);
      let turnedOn = false;
      const out = await lock(`settings:${slug}`, async () => {
        const doc = (await readProjectMd(c, e)) ?? { data: {}, body: PROJECT_MD_BODY };
        let before: ProjectSettings | null = null;
        try { before = parseSettings(doc.data); } catch { /* a broken project.md is what this save fixes */ }
        const settings: ProjectSettings = parseSettings({ ...doc.data, ...patch });
        turnedOn = settings.backlog === "github" && (before?.backlog !== "github" || before.backlog_label !== settings.backlog_label);
        if (turnedOn) await prepareGithub(e.repo, settings.backlog_label);
        await c.writeFile(pjoin(fdir(e), "project.md"), renderMd(settingsToData(doc.data, settings), doc.body));
        return settings;
      });
      emit(slug);
      if (turnedOn) kickSync(slug);
      return out;
    },

    async steps(slug) {
      const { e, c } = await usable(slug);
      const dir = pjoin(fdir(e), "steps");
      const names = (await c.listDir(dir)).filter((n) => STEP_FILE.test(n)).sort();
      const steps = await Promise.all(names.map(async (n) => {
        const text = await c.readFile(pjoin(dir, n));
        return text == null ? null : parseStep(n, text);
      }));
      const out = steps.filter((x): x is Step => x !== null);
      const files = new Set(out.map((x) => x.file));
      for (const st of out) {
        if (st.on_fail && !files.has(st.on_fail)) {
          st.error = [st.error, `on_fail: no step file ${st.on_fail}`].filter(Boolean).join("; ");
        }
      }
      return out;
    },

    async verifyChecklist(slug) {
      const { e, c } = await usable(slug);
      const text = await c.readFile(pjoin(fdir(e), "verify.md"));
      if (text == null) return [];
      let body = text;
      try { body = parseMd(text).body; } catch { /* checklist lines still parse */ }
      return checklist(body).map((x) => x.text);
    },

    async checks(slug) {
      const { e, c } = await usable(slug);
      const text = await c.readFile(pjoin(fdir(e), "checks.md"));
      return text == null ? [] : (shBlock(text) ?? []);
    },

    async readFactoryFile(slug, rel) {
      const { e, c } = await usable(slug);
      const abs = factoryPath(e.path, rel);
      const text = await c.readFile(abs);
      if (text == null) throw notFound(`.factory/${rel} not found`);
      return text;
    },

    async writeFactoryFile(slug, rel, text) {
      const { e, c } = await usable(slug);
      const abs = factoryPath(e.path, rel);
      if (typeof text !== "string") throw badRequest("text: expected the file's content as a string");
      if (text.length > 1_000_000) throw badRequest("text: file too large (1 MB max)");
      await c.writeFile(abs, text);
      const m = /^backlog\/([a-z0-9][a-z0-9-]{0,63})\.md$/.exec(rel);
      if (m) s.bus.emit({ type: "task", project: slug, task: m[1] });
      emit(slug);
    },

    close() { watchers.closeAll(); },
    syncWatchers,
  };
  return svc;
}

export { DEFAULT_SETTINGS };
