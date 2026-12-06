import { useEffect, useState } from "react";
import type {
  BacklogBackend,
  BusEvent,
  ChatSession,
  DispatchRequest,
  GlobalSettings,
  HarnessInfo,
  InspectRepoResult,
  NamedCheck,
  OverviewResponse,
  UsageReport,
  ProjectConfig,
  ProjectRecord,
  ProjectSummary,
  RunDetail,
  RunEventRecord,
  RunSummary,
  ScheduledTask,
  SecretMeta,
  TaskMode,
  TaskRecord,
} from "../../../shared/types.ts";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  usage: () => req<UsageReport[]>("/api/usage"),
  overview: () => req<OverviewResponse>("/api/overview"),
  settings: () => req<GlobalSettings>("/api/settings"),
  saveSettings: (patch: Partial<GlobalSettings>) =>
    req<GlobalSettings>("/api/settings", { method: "PUT", body: JSON.stringify(patch) }),
  harnesses: () => req<HarnessInfo[]>("/api/harnesses"),

  inspectRepo: (input: { path?: string; githubRepo?: string }) =>
    req<InspectRepoResult>("/api/projects/inspect", { method: "POST", body: JSON.stringify(input) }),
  projects: () => req<ProjectSummary[]>("/api/projects"),
  project: (slug: string) => req<ProjectSummary>(`/api/projects/${encodeURIComponent(slug)}`),
  onboardProject: (body: {
    path?: string;
    githubRepo?: string;
    repo?: string;
    name?: string;
    backlog: BacklogBackend;
    backlogLabel?: string;
    baseBranch?: string;
    visual?: boolean;
    devCommand?: string;
    devUrl?: string;
    checks?: NamedCheck[];
  }) => req<ProjectRecord>("/api/projects", { method: "POST", body: JSON.stringify(body) }),
  updateProject: (
    slug: string,
    patch: { repo?: string | null; config?: Partial<ProjectConfig>; checks?: NamedCheck[] },
  ) => req<ProjectRecord>(`/api/projects/${encodeURIComponent(slug)}`, { method: "PUT", body: JSON.stringify(patch) }),
  removeProject: (slug: string) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(slug)}`, { method: "DELETE" }),

  syncBacklog: (slug: string) =>
    req<{ lastSyncAt: string | null; syncError: string | null }>(`/api/projects/${encodeURIComponent(slug)}/sync`, {
      method: "POST",
    }),
  tasks: (slug: string) => req<TaskRecord[]>(`/api/projects/${encodeURIComponent(slug)}/tasks`),
  createTask: (slug: string, body: { title: string; body?: string; mode?: TaskMode; doneWhen?: string[] }) =>
    req<TaskRecord>(`/api/projects/${encodeURIComponent(slug)}/tasks`, { method: "POST", body: JSON.stringify(body) }),
  updateTask: (slug: string, taskSlug: string, patch: Partial<TaskRecord>) =>
    req<TaskRecord>(`/api/projects/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskSlug)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteTask: (slug: string, taskSlug: string) =>
    req<{ ok: boolean }>(`/api/projects/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskSlug)}`, {
      method: "DELETE",
    }),
  dispatch: (slug: string, body: DispatchRequest) =>
    req<RunSummary>(`/api/projects/${encodeURIComponent(slug)}/dispatch`, { method: "POST", body: JSON.stringify(body) }),

  chats: (slug: string) => req<ChatSession[]>(`/api/projects/${encodeURIComponent(slug)}/chats`),
  sendChat: (slug: string, body: { chatId?: string; message: string }) =>
    req<ChatSession>(`/api/projects/${encodeURIComponent(slug)}/chats/message`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  acceptProposal: (
    slug: string,
    chatId: string,
    proposalId: string,
    body: { title: string; body?: string; mode?: TaskMode; doneWhen?: string[]; dispatch?: boolean },
  ) =>
    req<{ task: TaskRecord; run?: RunSummary }>(
      `/api/projects/${encodeURIComponent(slug)}/chats/${encodeURIComponent(chatId)}/proposals/${encodeURIComponent(proposalId)}/accept`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  runs: (project?: string) => req<RunSummary[]>(project ? `/api/runs?project=${encodeURIComponent(project)}` : "/api/runs"),
  runDetail: (runId: string) => req<RunDetail>(`/api/runs/${encodeURIComponent(runId)}`),
  runEvents: (runId: string, after = 0) =>
    req<RunEventRecord[]>(`/api/runs/${encodeURIComponent(runId)}/events?after=${after}`),
  runDiff: (runId: string) => req<{ diff: string }>(`/api/runs/${encodeURIComponent(runId)}/diff`),
  runLog: (runId: string, relLogPath: string) =>
    req<{ content: string }>(`/api/runs/${encodeURIComponent(runId)}/${relLogPath}`),

  answerQuestions: (runId: string, answers: string) =>
    req<RunSummary>(`/api/runs/${encodeURIComponent(runId)}/answer`, { method: "POST", body: JSON.stringify({ answers }) }),
  approveRun: (runId: string) => req<RunSummary>(`/api/runs/${encodeURIComponent(runId)}/approve`, { method: "POST" }),
  requestChanges: (runId: string, feedback: string) =>
    req<RunSummary>(`/api/runs/${encodeURIComponent(runId)}/changes`, { method: "POST", body: JSON.stringify({ feedback }) }),
  resumeRun: (runId: string, guidance?: string) =>
    req<RunSummary>(`/api/runs/${encodeURIComponent(runId)}/resume`, { method: "POST", body: JSON.stringify({ guidance }) }),
  cancelRun: (runId: string) => req<RunSummary>(`/api/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),

  // Secrets
  secrets: () => req<SecretMeta[]>("/api/secrets"),
  upsertSecret: (body: { name: string; value?: string; grants?: string[]; note?: string; expiresAt?: string | null }) =>
    req<SecretMeta>("/api/secrets", { method: "POST", body: JSON.stringify(body) }),
  updateSecret: (name: string, body: { value?: string; grants?: string[]; note?: string; expiresAt?: string | null }) =>
    req<SecretMeta>(`/api/secrets/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteSecret: (name: string) =>
    req<{ ok: boolean }>(`/api/secrets/${encodeURIComponent(name)}`, { method: "DELETE" }),

  // Schedules
  schedules: (project?: string) =>
    req<ScheduledTask[]>(project ? `/api/schedules?project=${encodeURIComponent(project)}` : "/api/schedules"),
  createSchedule: (body: {
    project: string;
    title: string;
    body?: string;
    mode?: TaskMode;
    doneWhen?: string[];
    cron: string;
    enabled?: boolean;
  }) => req<ScheduledTask>("/api/schedules", { method: "POST", body: JSON.stringify(body) }),
  updateSchedule: (
    id: string,
    patch: Partial<Pick<ScheduledTask, "title" | "body" | "mode" | "doneWhen" | "cron" | "enabled">>,
  ) => req<ScheduledTask>(`/api/schedules/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteSchedule: (id: string) =>
    req<{ ok: boolean }>(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" }),
  runScheduleNow: (id: string) =>
    req<{ skipped?: string; run?: RunSummary }>(`/api/schedules/${encodeURIComponent(id)}/run`, { method: "POST" }),
};

export function useEventStream(onEvent: (ev: BusEvent) => void) {
  const [connected,setConnected]=useState(false);
  useEffect(() => {
    const es = new EventSource("/api/events");
    es.onopen=()=>setConnected(true);
    es.onerror=()=>setConnected(false);
    es.onmessage = (msg) => {
      try {
        onEvent(JSON.parse(msg.data) as BusEvent);
      } catch {
        // ignore keepalive
      }
    };
    return () => es.close();
  }, [onEvent]);
  return connected;
}

export function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function formatElapsed(startIso: string, endIso?: string | null): string {
  const ms = Math.max(0, (endIso ? new Date(endIso).getTime() : Date.now()) - new Date(startIso).getTime());
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m ${s}s`;
}
