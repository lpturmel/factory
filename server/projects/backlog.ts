import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TaskMode, TaskRecord, TaskStatus } from "../../shared/types.ts";
import { readMd, withLock, writeMdAtomic } from "../core/md.ts";
import { repoBacklogDir, slugify } from "../core/paths.ts";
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

function loadTaskFile(projectSlug: string, repoPath: string, slug: string): TaskRecord | null {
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
    issueNumber: typeof d.issue_number === "number" ? d.issue_number : undefined,
    issueUrl: typeof d.issue_url === "string" ? d.issue_url : undefined,
    issueAuthor: typeof d.issue_author === "string" ? d.issue_author : undefined,
    issueUpdatedAt: typeof d.issue_updated_at === "string" ? d.issue_updated_at : undefined,
    issuePending: Boolean(d.issue_pending),
    latestRunId: typeof d.latest_run_id === "string" ? d.latest_run_id : undefined,
    createdAt: String(d.created_at ?? new Date().toISOString()),
    updatedAt: String(d.updated_at ?? new Date().toISOString()),
  };
}

function writeTaskFile(repoPath: string, task: TaskRecord): void {
  mkdirSync(repoBacklogDir(repoPath), { recursive: true });
  writeMdAtomic(
    taskFilePath(repoPath, task.slug),
    {
      title: task.title,
      mode: task.mode,
      status: task.status,
      issue_number: task.issueNumber,
      issue_url: task.issueUrl,
      issue_author: task.issueAuthor,
      issue_updated_at: task.issueUpdatedAt,
      issue_pending: task.issuePending || undefined,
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
  const dir = repoBacklogDir(proj.path);
  if (!existsSync(dir)) return [];

  const tasks: TaskRecord[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".md")) continue;
    const t = loadTaskFile(projectSlug, proj.path, file.slice(0, -3));
    if (t) tasks.push(t);
  }
  return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getTask(projectSlug: string, taskSlug: string): TaskRecord | null {
  const proj = getProject(projectSlug);
  if (!proj) return null;
  return loadTaskFile(projectSlug, proj.path, taskSlug);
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
    const baseSlug = slugify(title);
    let slug = baseSlug;
    let suffix = 2;
    while (existsSync(taskFilePath(proj.path, slug))) {
      slug = `${baseSlug}-${suffix++}`;
    }

    const now = new Date().toISOString();
    const task: TaskRecord = {
      slug,
      project: projectSlug,
      title,
      body: (input.body ?? "").trim(),
      mode: input.mode === "goal" ? "goal" : "normal",
      status: "backlog",
      doneWhen: (input.doneWhen ?? []).map((s) => s.trim()).filter(Boolean),
      createdAt: now,
      updatedAt: now,
    };

    if (proj.config.backlog === "github" && proj.repo) {
      try {
        const created = await createGithubIssue(
          proj.repo,
          task.title,
          formatTaskBody(task.body, task.doneWhen),
          proj.config.backlogLabel,
        );
        task.issueNumber = created.number;
        task.issueUrl = created.url;
        task.issueUpdatedAt = now;
      } catch {
        // Offline or gh hiccup: mark pending so next sync opens it automatically
        task.issuePending = true;
      }
    }

    writeTaskFile(proj.path, task);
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
    const existing = loadTaskFile(projectSlug, proj.path, taskSlug);
    if (!existing) throw new Error(`Task not found: ${taskSlug}`);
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

    writeTaskFile(proj.path, updated);

    // If manually moved to done and linked to a GitHub issue, close it once
    if (prevStatus !== "done" && updated.status === "done" && proj.config.backlog === "github" && proj.repo && updated.issueNumber) {
      await closeGithubIssue(proj.repo, updated.issueNumber, "Completed in Factory.").catch(() => {});
    }

    bus.emit({ type: "tasks:updated", project: projectSlug });
    return updated;
  });
}

export async function deleteTask(projectSlug: string, taskSlug: string): Promise<boolean> {
  const proj = getProject(projectSlug);
  if (!proj) return false;
  const p = taskFilePath(proj.path, taskSlug);
  if (!existsSync(p)) return false;
  rmSync(p, { force: true });
  bus.emit({ type: "tasks:updated", project: projectSlug });
  return true;
}

/**
 * Two-way sync between `<repo>/.factory/backlog/*.md` and GitHub Issues tagged with `backlogLabel` (default `factory`).
 */
export async function syncGithubBacklog(projectSlug: string): Promise<SyncStatus> {
  const proj = getProject(projectSlug);
  if (!proj || proj.config.backlog !== "github" || !proj.repo) {
    return { lastSyncAt: null, syncError: null };
  }

  return withLock(`backlog:${projectSlug}`, async () => {
    try {
      const existingTasks = listTasks(projectSlug);

      // 1. Retry creating any pending local cards on GitHub
      for (const t of existingTasks) {
        if (t.issuePending && !t.issueNumber) {
          try {
            const created = await createGithubIssue(
              proj.repo!,
              t.title,
              formatTaskBody(t.body, t.doneWhen),
              proj.config.backlogLabel,
            );
            t.issueNumber = created.number;
            t.issueUrl = created.url;
            t.issuePending = false;
            t.issueUpdatedAt = new Date().toISOString();
            writeTaskFile(proj.path, t);
          } catch {
            // Keep pending for next tick
          }
        }
      }

      // 2. Pull GitHub issues labeled `factory`
      const issues = await listGithubIssues(proj.repo!, proj.config.backlogLabel);
      const byIssueNumber = new Map<number, TaskRecord>();
      for (const t of listTasks(projectSlug)) {
        if (t.issueNumber) byIssueNumber.set(t.issueNumber, t);
      }

      let changed = false;
      for (const issue of issues) {
        const card = byIssueNumber.get(issue.number);
        const isClosed = issue.state === "CLOSED";
        const { cleanBody, doneWhen } = parseDoneWhen(issue.body);
        const modeFromLabels: TaskMode = issue.labels.some((l) => l.toLowerCase() === "goal") ? "goal" : "normal";

        if (!card) {
          if (isClosed) continue; // Don't import already-closed historical issues
          const slug = `gh-${issue.number}-${slugify(issue.title).slice(0, 40)}`;
          const now = new Date().toISOString();
          const newTask: TaskRecord = {
            slug,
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
          };
          writeTaskFile(proj.path, newTask);
          changed = true;
          continue;
        }

        // Update existing card when issue changed on GitHub
        if (issue.updatedAt && issue.updatedAt !== card.issueUpdatedAt) {
          card.title = issue.title;
          card.body = cleanBody;
          if (doneWhen.length) card.doneWhen = doneWhen;
          card.issueUpdatedAt = issue.updatedAt;
          card.updatedAt = new Date().toISOString();
          changed = true;
        }

        if (isClosed && card.status !== "done" && card.status !== "active") {
          card.status = "done";
          card.updatedAt = new Date().toISOString();
          changed = true;
        } else if (!isClosed && card.status === "done") {
          card.status = "backlog";
          card.updatedAt = new Date().toISOString();
          changed = true;
        }

        if (changed) writeTaskFile(proj.path, card);
      }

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
