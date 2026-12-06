import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TaskMode, TaskRecord, TaskStatus } from "../../shared/types.ts";
import { readMd, withLock, writeFileAtomic, writeMdAtomic } from "../core/md.ts";
import { githubBacklogCachePath, repoBacklogDir, slugify } from "../core/paths.ts";
import { bus } from "../core/bus.ts";
import { loadSettings } from "../core/settings.ts";
import { closeGithubIssue, createGithubIssue, listGithubIssues } from "../git/github.ts";
import { getProject, listProjects } from "./store.ts";

export interface SyncStatus {
  lastSyncAt: string | null;
  syncError: string | null;
}

const syncStatuses = new Map<string, SyncStatus>();

export function getSyncStatus(projectSlug: string): SyncStatus {
  return syncStatuses.get(projectSlug) ?? { lastSyncAt: null, syncError: null };
}

function taskFilePath(repoPath: string, taskSlug: string): string {
  return join(repoBacklogDir(repoPath), `${taskSlug}.md`);
}

function parseDoneWhen(body: string): { cleanBody: string; doneWhen: string[] } {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  const doneWhen: string[] = [];
  let inSection = false;
  for (const line of lines) {
    const h = /^##\s+(.+)$/.exec(line);
    if (h) {
      if (inSection) inSection = false;
      if (/^Done when$/i.test(h[1].trim())) {
        inSection = true;
        continue;
      }
    }
    if (inSection) {
      const m = /^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
      if (m && m[1].trim()) doneWhen.push(m[1].trim());
    } else {
      kept.push(line);
    }
  }
  return { cleanBody: kept.join("\n").trim(), doneWhen };
}

function formatTaskBody(body: string, doneWhen: string[]): string {
  const parts: string[] = [];
  if (body.trim()) parts.push(body.trim());
  if (doneWhen.length) {
    parts.push("## Done when\n\n" + doneWhen.map((item) => `- [ ] ${item}`).join("\n"));
  }
  return parts.join("\n\n");
}

// ---------- GitHub-backed cache in ~/.factory/cache/github-backlog/<slug>.json ----------
// GitHub-synced issues live on the configured GitHub repository ONLY — NEVER written into <repo>/.factory/backlog/.

function readGithubCache(projectSlug: string): TaskRecord[] {
  const path = githubBacklogCachePath(projectSlug);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data) ? (data as TaskRecord[]) : [];
  } catch {
    return [];
  }
}

function writeGithubCache(projectSlug: string, tasks: TaskRecord[]): void {
  writeFileAtomic(githubBacklogCachePath(projectSlug), JSON.stringify(tasks, null, 2));
}

// ---------- Local markdown tasks in <repo>/.factory/backlog/*.md ----------

function loadLocalTaskFile(projectSlug: string, repoPath: string, slug: string): TaskRecord | null {
  const parsed = readMd<Record<string, any>>(taskFilePath(repoPath, slug));
  if (!parsed) return null;
  const d = parsed.data;
  const { cleanBody, doneWhen } = parseDoneWhen(parsed.body);
  const frontDoneWhen = Array.isArray(d.done_when) ? d.done_when.map(String) : [];

  return {
    slug,
    project: projectSlug,
    title: String(d.title ?? slug),
    body: cleanBody,
    mode: d.mode === "goal" ? "goal" : "normal",
    status: (["backlog", "active", "review", "done"].includes(String(d.status)) ? d.status : "backlog") as TaskStatus,
    doneWhen: doneWhen.length ? doneWhen : frontDoneWhen,
    latestRunId: typeof d.latest_run_id === "string" ? d.latest_run_id : undefined,
    createdAt: String(d.created_at ?? new Date().toISOString()),
    updatedAt: String(d.updated_at ?? new Date().toISOString()),
  };
}

function writeLocalTaskFile(repoPath: string, task: TaskRecord): void {
  mkdirSync(repoBacklogDir(repoPath), { recursive: true });
  writeMdAtomic(
    taskFilePath(repoPath, task.slug),
    {
      title: task.title,
      mode: task.mode,
      status: task.status,
      latest_run_id: task.latestRunId,
      created_at: task.createdAt,
      updated_at: task.updatedAt,
    },
    formatTaskBody(task.body, task.doneWhen),
  );
}

export function listTasks(projectSlug: string): TaskRecord[] {
  const proj = getProject(projectSlug);
  if (!proj) return [];

  if (proj.config.backlog === "github") {
    return readGithubCache(projectSlug).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  const dir = repoBacklogDir(proj.path);
  if (!existsSync(dir)) return [];

  const tasks: TaskRecord[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md")) continue;
    const t = loadLocalTaskFile(projectSlug, proj.path, file.slice(0, -3));
    if (t) tasks.push(t);
  }
  return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getTask(projectSlug: string, taskSlug: string): TaskRecord | null {
  const proj = getProject(projectSlug);
  if (!proj) return null;
  if (proj.config.backlog === "github") {
    return readGithubCache(projectSlug).find((t) => t.slug === taskSlug) ?? null;
  }
  return loadLocalTaskFile(projectSlug, proj.path, taskSlug);
}

export interface CreateTaskInput {
  title: string;
  body?: string;
  mode?: TaskMode;
  doneWhen?: string[];
}

export async function createTask(projectSlug: string, input: CreateTaskInput): Promise<TaskRecord> {
  const proj = getProject(projectSlug);
  if (!proj) throw new Error(`Project not found: ${projectSlug}`);
  const title = input.title.trim();
  if (!title) throw new Error("Task title is required.");

  return withLock(`backlog:${projectSlug}`, async () => {
    const now = new Date().toISOString();
    const doneWhen = (input.doneWhen ?? []).map((s) => s.trim()).filter(Boolean);

    // GitHub-backed project: create issue directly on the project's configured GitHub repo
    // and NEVER write markdown files into `<repo>/.factory/backlog/`.
    if (proj.config.backlog === "github") {
      if (!proj.repo) {
        throw new Error(`Project "${proj.name}" is set to GitHub Issues backlog, but has no GitHub repo configured.`);
      }
      const created = await createGithubIssue(
        proj.repo,
        title,
        formatTaskBody(input.body ?? "", doneWhen),
        proj.config.backlogLabel,
      );
      const task: TaskRecord = {
        slug: `gh-${created.number}-${slugify(title).slice(0, 40)}`,
        project: projectSlug,
        title,
        body: (input.body ?? "").trim(),
        mode: input.mode === "goal" ? "goal" : "normal",
        status: "backlog",
        doneWhen,
        issueNumber: created.number,
        issueUrl: created.url,
        issueUpdatedAt: now,
        createdAt: now,
        updatedAt: now,
      };
      const cache = readGithubCache(projectSlug).filter((t) => t.issueNumber !== created.number);
      cache.unshift(task);
      writeGithubCache(projectSlug, cache);
      bus.emit({ type: "tasks:updated", project: projectSlug });
      return task;
    }

    // Local markdown backlog inside `<repo>/.factory/backlog/`
    const baseSlug = slugify(title);
    let slug = baseSlug;
    let suffix = 2;
    while (existsSync(taskFilePath(proj.path, slug))) {
      slug = `${baseSlug}-${suffix++}`;
    }

    const task: TaskRecord = {
      slug,
      project: projectSlug,
      title,
      body: (input.body ?? "").trim(),
      mode: input.mode === "goal" ? "goal" : "normal",
      status: "backlog",
      doneWhen,
      createdAt: now,
      updatedAt: now,
    };

    writeLocalTaskFile(proj.path, task);
    bus.emit({ type: "tasks:updated", project: projectSlug });
    return task;
  });
}

export async function updateTask(
  projectSlug: string,
  taskSlug: string,
  patch: Partial<Pick<TaskRecord, "title" | "body" | "mode" | "status" | "doneWhen" | "latestRunId">>,
): Promise<TaskRecord> {
  const proj = getProject(projectSlug);
  if (!proj) throw new Error(`Project not found: ${projectSlug}`);

  return withLock(`backlog:${projectSlug}`, async () => {
    if (proj.config.backlog === "github") {
      const cache = readGithubCache(projectSlug);
      const idx = cache.findIndex((t) => t.slug === taskSlug);
      if (idx === -1) throw new Error(`Task not found: ${taskSlug}`);
      const existing = cache[idx];
      const prevStatus = existing.status;

      const updated: TaskRecord = {
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title.trim() || existing.title } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.doneWhen !== undefined ? { doneWhen: patch.doneWhen.map((s) => s.trim()).filter(Boolean) } : {}),
        ...(patch.latestRunId !== undefined ? { latestRunId: patch.latestRunId } : {}),
        updatedAt: new Date().toISOString(),
      };
      cache[idx] = updated;
      writeGithubCache(projectSlug, cache);

      if (prevStatus !== "done" && updated.status === "done" && proj.repo && updated.issueNumber) {
        await closeGithubIssue(proj.repo, updated.issueNumber, "Completed in Factory.").catch(() => {});
      }

      bus.emit({ type: "tasks:updated", project: projectSlug });
      return updated;
    }

    const existing = loadLocalTaskFile(projectSlug, proj.path, taskSlug);
    if (!existing) throw new Error(`Task not found: ${taskSlug}`);

    const updated: TaskRecord = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title.trim() || existing.title } : {}),
      ...(patch.body !== undefined ? { body: patch.body } : {}),
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.doneWhen !== undefined ? { doneWhen: patch.doneWhen.map((s) => s.trim()).filter(Boolean) } : {}),
      ...(patch.latestRunId !== undefined ? { latestRunId: patch.latestRunId } : {}),
      updatedAt: new Date().toISOString(),
    };

    writeLocalTaskFile(proj.path, updated);
    bus.emit({ type: "tasks:updated", project: projectSlug });
    return updated;
  });
}

export async function deleteTask(projectSlug: string, taskSlug: string): Promise<boolean> {
  const proj = getProject(projectSlug);
  if (!proj) return false;

  if (proj.config.backlog === "github") {
    return withLock(`backlog:${projectSlug}`, async () => {
      const cache = readGithubCache(projectSlug);
      const target = cache.find((t) => t.slug === taskSlug);
      if (!target) return false;
      if (proj.repo && target.issueNumber) {
        await closeGithubIssue(proj.repo, target.issueNumber, "Closed from Factory.").catch(() => {});
      }
      writeGithubCache(
        projectSlug,
        cache.filter((t) => t.slug !== taskSlug),
      );
      bus.emit({ type: "tasks:updated", project: projectSlug });
      return true;
    });
  }

  const p = taskFilePath(proj.path, taskSlug);
  if (!existsSync(p)) return false;
  rmSync(p, { force: true });
  bus.emit({ type: "tasks:updated", project: projectSlug });
  return true;
}

/**
 * Syncs issues labeled `backlogLabel` (default `factory`) strictly from `proj.repo` (the configured
 * GitHub repository for this project) into Factory's local cache under `~/.factory/cache/github-backlog/`.
 * Never writes synced issues into `<repo>/.factory/backlog/`.
 */
export async function syncGithubBacklog(projectSlug: string): Promise<SyncStatus> {
  const proj = getProject(projectSlug);
  if (!proj || proj.config.backlog !== "github" || !proj.repo) {
    return { lastSyncAt: null, syncError: null };
  }

  return withLock(`backlog:${projectSlug}`, async () => {
    try {
      const issues = await listGithubIssues(proj.repo!, proj.config.backlogLabel);
      const existing = readGithubCache(projectSlug);
      const byIssueNumber = new Map<number, TaskRecord>();
      for (const t of existing) {
        if (t.issueNumber) byIssueNumber.set(t.issueNumber, t);
      }

      const nextList: TaskRecord[] = [];
      let changed = false;

      for (const issue of issues) {
        const card = byIssueNumber.get(issue.number);
        const isClosed = issue.state === "CLOSED";
        const { cleanBody, doneWhen } = parseDoneWhen(issue.body);
        const modeFromLabels: TaskMode = issue.labels.some((l) => l.toLowerCase() === "goal") ? "goal" : "normal";

        if (!card) {
          if (isClosed) continue;
          const now = new Date().toISOString();
          nextList.push({
            slug: `gh-${issue.number}-${slugify(issue.title).slice(0, 40)}`,
            project: projectSlug,
            title: issue.title,
            body: cleanBody,
            mode: doneWhen.length > 0 ? "goal" : modeFromLabels,
            status: "backlog",
            doneWhen,
            issueNumber: issue.number,
            issueUrl: issue.url,
            issueAuthor: issue.author,
            issueUpdatedAt: issue.updatedAt,
            createdAt: now,
            updatedAt: now,
          });
          changed = true;
          continue;
        }

        const updated: TaskRecord = { ...card };
        if (issue.updatedAt && issue.updatedAt !== updated.issueUpdatedAt) {
          updated.title = issue.title;
          updated.body = cleanBody;
          if (doneWhen.length) updated.doneWhen = doneWhen;
          updated.issueUpdatedAt = issue.updatedAt;
          updated.updatedAt = new Date().toISOString();
          changed = true;
        }
        if (isClosed && updated.status !== "done" && updated.status !== "active") {
          updated.status = "done";
          updated.updatedAt = new Date().toISOString();
          changed = true;
        } else if (!isClosed && updated.status === "done") {
          updated.status = "backlog";
          updated.updatedAt = new Date().toISOString();
          changed = true;
        }
        nextList.push(updated);
      }

      if (nextList.length !== existing.length) changed = true;
      writeGithubCache(projectSlug, nextList);

      const status: SyncStatus = { lastSyncAt: new Date().toISOString(), syncError: null };
      syncStatuses.set(projectSlug, status);
      if (changed) bus.emit({ type: "tasks:updated", project: projectSlug });
      return status;
    } catch (err) {
      const status: SyncStatus = {
        lastSyncAt: new Date().toISOString(),
        syncError: err instanceof Error ? err.message : String(err),
      };
      syncStatuses.set(projectSlug, status);
      return status;
    }
  });
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

export function startBacklogPoller(): void {
  stopBacklogPoller();
  const intervalSec = loadSettings().githubPollSeconds;
  if (intervalSec <= 0) return;

  const tick = async () => {
    for (const proj of listProjects()) {
      if (proj.config.backlog === "github" && proj.repo) {
        await syncGithubBacklog(proj.slug);
      }
    }
  };

  void tick();
  pollTimer = setInterval(() => {
    void tick();
  }, intervalSec * 1000);
}

export function stopBacklogPoller(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
