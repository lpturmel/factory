import { providerUsage } from "../harness/providerUsage.ts";
import { existsSync, readFileSync } from "node:fs";
import type { OverviewResponse, ProjectSummary } from "../../shared/types.ts";
import { bus } from "../core/bus.ts";
import { loadSettings, saveSettings } from "../core/settings.ts";
import { listHarnesses } from "../harness/index.ts";
import { computeFullDiff } from "../git/worktree.ts";
import { FactoryEngine } from "../engine/engine.ts";
import { mimeForScreenshot, resolveScreenshotPath } from "../engine/screenshots.ts";
import { findRunLocation, listRuns, loadRunDetail, loadStoredRun, readRunEvents, readRunLogFile } from "../engine/store.ts";
import {
  getProject,
  inspectRepo,
  listProjects,
  onboardProject,
  removeProject,
  updateProjectSettings,
} from "../projects/store.ts";
import {
  createTask,
  deleteTask,
  getSyncStatus,
  getTask,
  listTasks,
  syncGithubBacklog,
  updateTask,
} from "../projects/backlog.ts";
import { listChatSessions, markProposalAdded, sendChatMessage } from "../projects/chat.ts";
import { deleteSecret, listSecrets, upsertSecret } from "../secrets/store.ts";
import { createSchedule, deleteSchedule, listSchedules, updateSchedule } from "../schedule/store.ts";
import { fireScheduleNow } from "../schedule/scheduler.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errJson(message: string, status = 400): Response {
  return json({ error: message }, status);
}

async function readBody<T = Record<string, any>>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

export function createEngine(): FactoryEngine {
  return new FactoryEngine({
    getProject,
    getTask,
    updateTaskStatus: async (projectSlug, taskSlug, status, latestRunId) => {
      try {
        await updateTask(projectSlug, taskSlug, {
          status,
          ...(latestRunId ? { latestRunId } : {}),
        });
      } catch {
        // Ignore if task was deleted while run was active
      }
    },
  });
}

function buildProjectSummaries(): ProjectSummary[] {
  const projects = listProjects();
  const runs = listRuns();

  return projects.map((p) => {
    const tasks = listTasks(p.slug);
    const pRuns = runs.filter((r) => r.project === p.slug);
    const sync = getSyncStatus(p.slug);
    return {
      ...p,
      counts: {
        backlog: tasks.filter((t) => t.status === "backlog").length,
        active: pRuns.filter((r) => r.status === "running" || r.status === "queued").length,
        readyForReview: pRuns.filter((r) => r.status === "ready-for-review").length,
        blocked: pRuns.filter((r) => r.status === "blocked" || r.status === "needs-input" || r.status === "interrupted").length,
        done: tasks.filter((t) => t.status === "done").length,
      },
      lastSyncAt: sync.lastSyncAt,
      syncError: sync.syncError,
    };
  });
}

function buildOverview(): OverviewResponse {
  const runs = listRuns();
  return {
    readyForReview: runs.filter((r) => r.status === "ready-for-review"),
    needsAttention: runs.filter((r) => r.status === "needs-input" || r.status === "blocked" || r.status === "interrupted"),
    running: runs.filter((r) => r.status === "running" || r.status === "queued"),
    recentlyCompleted: runs.filter((r) => r.status === "done").slice(0, 12),
    projects: buildProjectSummaries(),
  };
}

export async function handleApiRequest(req: Request, engine: FactoryEngine): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  try {
    // SSE stream
    if (method === "GET" && path === "/api/events") {
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | null = null;
      let ping: ReturnType<typeof setInterval> | null = null;

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(": connected\n\n"));
          unsubscribe = bus.subscribe((ev) => {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
            } catch {
              // stream closed
            }
          });
          ping = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": ping\n\n"));
            } catch {
              if (ping) clearInterval(ping);
            }
          }, 20_000);
        },
        cancel() {
          unsubscribe?.();
          if (ping) clearInterval(ping);
        },
      });

      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    // Overview
    if (method === "GET" && path === "/api/usage") return json(await providerUsage());
    if (method === "GET" && path === "/api/overview") {
      return json(buildOverview());
    }

    // Secrets
    if (method === "GET" && path === "/api/secrets") {
      return json(await listSecrets());
    }
    if (method === "POST" && path === "/api/secrets") {
      const body = await readBody<any>(req);
      return json(await upsertSecret(body), 201);
    }
    const secretMatch = /^\/api\/secrets\/([^/]+)$/.exec(path);
    if (secretMatch) {
      const name = decodeURIComponent(secretMatch[1]);
      if (method === "PATCH") {
        const body = await readBody<any>(req);
        return json(await upsertSecret({ ...body, name }));
      }
      if (method === "DELETE") {
        return (await deleteSecret(name)) ? json({ ok: true }) : errJson("Secret not found", 404);
      }
    }

    // Scheduled Tasks
    if (method === "GET" && path === "/api/schedules") {
      const project = url.searchParams.get("project") || undefined;
      return json(listSchedules(project));
    }
    if (method === "POST" && path === "/api/schedules") {
      const body = await readBody<any>(req);
      return json(await createSchedule(body), 201);
    }
    const schedMatch = /^\/api\/schedules\/([^/]+)(\/.*)?$/.exec(path);
    if (schedMatch) {
      const id = decodeURIComponent(schedMatch[1]);
      const sub = schedMatch[2] ?? "";
      if (sub === "" && method === "PATCH") {
        const body = await readBody<any>(req);
        return json(await updateSchedule(id, body));
      }
      if (sub === "" && method === "DELETE") {
        return (await deleteSchedule(id)) ? json({ ok: true }) : errJson("Schedule not found", 404);
      }
      if (sub === "/run" && method === "POST") {
        return json(await fireScheduleNow(id, engine));
      }
    }

    // Settings & Harnesses
    if (method === "GET" && path === "/api/settings") {
      return json(loadSettings());
    }
    if (method === "PUT" && path === "/api/settings") {
      const body = await readBody(req);
      return json(saveSettings(body));
    }
    if (method === "GET" && path === "/api/harnesses") {
      return json(await listHarnesses());
    }

    // Projects & Onboarding
    if (method === "POST" && path === "/api/projects/inspect") {
      const body = await readBody<{ path?: string; githubRepo?: string }>(req);
      return json(await inspectRepo(body));
    }
    if (method === "GET" && path === "/api/projects") {
      return json(buildProjectSummaries());
    }
    if (method === "POST" && path === "/api/projects") {
      const body = await readBody<any>(req);
      const proj = await onboardProject(body);
      if (proj.config.backlog === "github" && proj.repo) {
        void syncGithubBacklog(proj.slug);
      }
      return json(proj, 201);
    }

    // Project subroutes: /api/projects/:slug/...
    const projMatch = /^\/api\/projects\/([^/]+)(\/.*)?$/.exec(path);
    if (projMatch) {
      const slug = decodeURIComponent(projMatch[1]);
      const sub = projMatch[2] ?? "";

      if (sub === "" && method === "GET") {
        const proj = buildProjectSummaries().find((p) => p.slug === slug);
        return proj ? json(proj) : errJson("Project not found", 404);
      }
      if (sub === "" && method === "PUT") {
        const body = await readBody<any>(req);
        return json(await updateProjectSettings(slug, body));
      }
      if (sub === "" && method === "DELETE") {
        return removeProject(slug) ? json({ ok: true }) : errJson("Project not found", 404);
      }

      if (sub === "/sync" && method === "POST") {
        return json(await syncGithubBacklog(slug));
      }

      if (sub === "/tasks" && method === "GET") {
        return json(listTasks(slug));
      }
      if (sub === "/tasks" && method === "POST") {
        const body = await readBody<any>(req);
        return json(await createTask(slug, body), 201);
      }

      const taskMatch = /^\/tasks\/([^/]+)$/.exec(sub);
      if (taskMatch) {
        const taskSlug = decodeURIComponent(taskMatch[1]);
        if (method === "PATCH") {
          const body = await readBody<any>(req);
          return json(await updateTask(slug, taskSlug, body));
        }
        if (method === "DELETE") {
          return (await deleteTask(slug, taskSlug)) ? json({ ok: true }) : errJson("Task not found", 404);
        }
      }

      if (sub === "/dispatch" && method === "POST") {
        const body = await readBody<any>(req);
        return json(await engine.dispatch(slug, body), 201);
      }

      // Ask Agent drafting chat
      if (sub === "/chats" && method === "GET") {
        return json(listChatSessions(slug));
      }
      if (sub === "/chats/message" && method === "POST") {
        const body = await readBody<{ chatId?: string; message: string }>(req);
        return json(await sendChatMessage(slug, body));
      }
      const propMatch = /^\/chats\/([^/]+)\/proposals\/([^/]+)\/accept$/.exec(sub);
      if (propMatch && method === "POST") {
        const chatId = decodeURIComponent(propMatch[1]);
        const proposalId = decodeURIComponent(propMatch[2]);
        const body = await readBody<{
          title: string;
          body?: string;
          mode?: "normal" | "goal";
          doneWhen?: string[];
          dispatch?: boolean;
        }>(req);
        const task = await createTask(slug, {
          title: body.title,
          body: body.body,
          mode: body.mode,
          doneWhen: body.doneWhen,
        });
        markProposalAdded(slug, chatId, proposalId, task.slug);
        if (body.dispatch) {
          const run = await engine.dispatch(slug, { taskSlug: task.slug, mode: task.mode });
          return json({ task, run }, 201);
        }
        return json({ task }, 201);
      }
    }

    // Runs
    if (method === "GET" && path === "/api/runs") {
      const project = url.searchParams.get("project") || undefined;
      return json(listRuns({ project }));
    }

    const runMatch = /^\/api\/runs\/([^/]+)(\/.*)?$/.exec(path);
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1]);
      const sub = runMatch[2] ?? "";

      if (sub === "" && method === "GET") {
        const detail = loadRunDetail(runId);
        return detail ? json(detail) : errJson("Run not found", 404);
      }
      if (sub === "/events" && method === "GET") {
        const after = Number(url.searchParams.get("after") ?? 0);
        return json(readRunEvents(runId, after));
      }
      if (sub === "/diff" && method === "GET") {
        const loc = findRunLocation(runId);
        if (!loc) return errJson("Run not found", 404);
        const stored = loadStoredRun(loc.projectSlug, loc.runId);
        if (!stored) return errJson("Run not found", 404);
        const project = getProject(stored.data.project);
        const cwd = stored.data.worktree && existsSync(stored.data.worktree) ? stored.data.worktree : project?.path;
        if (!cwd) return json({ diff: "" });
        const diff = await computeFullDiff(cwd, stored.data.baseRef);
        return json({ diff });
      }
      if (sub.startsWith("/logs/") && method === "GET") {
        const rel = decodeURIComponent(sub.slice(1)); // logs/...
        const content = readRunLogFile(runId, rel);
        return content !== null ? json({ content }) : errJson("Log not found", 404);
      }
      if (sub.startsWith("/screenshots/") && method === "GET") {
        const loc = findRunLocation(runId);
        if (!loc) return errJson("Run not found", 404);
        const rel = decodeURIComponent(sub.slice("/screenshots/".length));
        const filePath = resolveScreenshotPath(loc.projectSlug, loc.runId, rel);
        if (!filePath) return errJson("Screenshot not found", 404);
        return new Response(readFileSync(filePath), {
          headers: {
            "content-type": mimeForScreenshot(filePath),
            "x-content-type-options": "nosniff",
            "cache-control": "public, max-age=3600",
          },
        });
      }

      if (sub === "/answer" && method === "POST") {
        const body = await readBody<{ answers: string }>(req);
        if (!body.answers?.trim()) return errJson("Answers text is required.");
        return json(await engine.answerQuestions(runId, body.answers));
      }
      if (sub === "/approve" && method === "POST") {
        return json(await engine.approveAndMerge(runId));
      }
      if (sub === "/changes" && method === "POST") {
        const body = await readBody<{ feedback: string }>(req);
        if (!body.feedback?.trim()) return errJson("Feedback is required.");
        return json(await engine.requestChanges(runId, body.feedback));
      }
      if (sub === "/resume" && method === "POST") {
        const body = await readBody<{ guidance?: string }>(req);
        return json(await engine.resumeRun(runId, body.guidance));
      }
      if (sub === "/cancel" && method === "POST") {
        return json(await engine.cancelRun(runId));
      }
    }

    return errJson("Not found", 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errJson(message, 400);
  }
}
