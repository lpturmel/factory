// Typed client for every endpoint in docs/architecture.md "HTTP API". Same-origin `/api/…`.
// Mutations send `content-type: application/json` (the server refuses them otherwise).
// In mock mode the same calls go to the in-memory backend in data/mock.ts (loaded on demand).
import type {
  ApiErrorBody, AppState, BacklogSyncStatus, BusEvent, DictationRequest, DictationResult, DictationStatus, DispatchRequest, Host, InboxItem, InspectResult, OnboardRequest, PreflightResult, Project,
  ProjectSettings, RunDetail, RunEvent, RunScreenshot, RunState, RunSummary, SecretAuditLine, SecretMeta, SecretRequest, Step, Task, TaskKind,
  TaskPatch, TaskStatus, UsageReport,
} from "../shared/model.ts";
import { MOCK } from "./mode.ts";
import { mockShotUrl } from "./mock-shot.ts";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface Transport {
  request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
  /** Subscribes to bus events. `status` reports whether the live connection is up. Returns unsubscribe. */
  events(onEvent: (e: BusEvent) => void, status: (connected: boolean) => void): () => void;
}

const UNREACHABLE = "Can't reach the factory server. Is it running? Start it with `bun run dev` in ui/.";

export const httpTransport: Transport = {
  async request(method, path, body, signal) {
    const mutation = method !== "GET" && method !== "HEAD";
    let res: Response;
    try {
      res = await fetch(path, {
        method, signal,
        headers: mutation ? { accept: "application/json", "content-type": "application/json" } : { accept: "application/json" },
        body: mutation ? JSON.stringify(body ?? {}) : undefined,
      });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw new ApiError(0, UNREACHABLE);
    }
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok) {
      let msg = res.statusText || `HTTP ${res.status}`;
      try { msg = type.includes("json") ? ((await res.json()) as ApiErrorBody).error || msg : (await res.text()).slice(0, 300) || msg; } catch { /* body unreadable */ }
      throw new ApiError(res.status, msg);
    }
    if (res.status === 204) return null;
    return type.includes("json") ? res.json() : res.text();
  },
  events(onEvent, status) {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const connect = () => {
      es = new EventSource("/api/events");
      es.onopen = () => status(true);
      es.onerror = () => {
        status(false);
        // EventSource retries on its own unless the server answered with an error; then retry by hand.
        if (es?.readyState === EventSource.CLOSED && !closed) { es.close(); retry = setTimeout(connect, 5_000); }
      };
      es.onmessage = (m) => {
        let ev: BusEvent | { type: "hello" };
        try { ev = JSON.parse(m.data); } catch { return; }
        if (ev.type !== "hello") onEvent(ev);
      };
    };
    connect();
    return () => { closed = true; clearTimeout(retry); es?.close(); };
  },
};

let current: Promise<Transport> | null = null;

/** The transport in use: HTTP, or the mock backend when mock mode is on. */
export function transport(): Promise<Transport> {
  current ??= MOCK ? import("./mock.ts").then((m) => m.createMockTransport()) : Promise.resolve(httpTransport);
  return current;
}

/** Test hook: route every call through `t`. */
export function setTransport(t: Transport): void { current = Promise.resolve(t); }

async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const t = await transport();
  return (await t.request(method, path, body, signal)) as T;
}

/** File endpoints may answer with raw text or `{text}` / `{content}`. */
function asText(x: unknown): string {
  if (typeof x === "string") return x;
  if (x && typeof x === "object") {
    const o = x as { text?: unknown; content?: unknown };
    if (typeof o.text === "string") return o.text;
    if (typeof o.content === "string") return o.content;
  }
  return "";
}

const e = encodeURIComponent;
const qs = (o: Record<string, string | number | undefined | null>) => {
  const p = Object.entries(o).filter(([, v]) => v != null && v !== "").map(([k, v]) => `${k}=${e(String(v))}`);
  return p.length ? `?${p.join("&")}` : "";
};

export type RunAction = "pause" | "resume" | "cancel" | "approve" | "reject" | "message";
export type InboxAction = "read" | "done" | "task" | "send";

export interface NewTask {
  title: string;
  body?: string;
  kind?: TaskKind;
  status?: TaskStatus;
  secrets?: string[];
  source?: string;
  sourceUrl?: string;
}

export const api = {
  state: (s?: AbortSignal) => call<AppState>("GET", "/api/state", undefined, s),

  hosts: () => call<Host[]>("GET", "/api/hosts"),
  addHost: (h: Partial<Host> & { name: string }) => call<Host>("POST", "/api/hosts", h),
  updateHost: (name: string, h: Partial<Host>) => call<Host>("PATCH", `/api/hosts/${e(name)}`, h),
  removeHost: (name: string) => call<unknown>("DELETE", `/api/hosts/${e(name)}`),
  checkHost: (name: string) => call<Host>("POST", `/api/hosts/${e(name)}/check`, {}),

  projects: () => call<Project[]>("GET", "/api/projects"),
  project: (p: string) => call<Project>("GET", `/api/projects/${e(p)}`),
  inspect: (host: string, path: string) => call<InspectResult>("POST", "/api/projects/inspect", { host, path }),
  onboard: (req: OnboardRequest) => call<Project>("POST", "/api/projects", req),
  updateProject: (p: string, patch: { name?: string }) => call<Project>("PATCH", `/api/projects/${e(p)}`, patch),
  removeProject: (p: string) => call<unknown>("DELETE", `/api/projects/${e(p)}`),
  settings: (p: string) => call<ProjectSettings>("GET", `/api/projects/${e(p)}/settings`),
  saveSettings: (p: string, s: Partial<ProjectSettings>) => call<ProjectSettings>("PUT", `/api/projects/${e(p)}/settings`, s),
  /** A `.factory/*.md` file; `path` is relative to `.factory/` (e.g. "steps/03-build.md"). */
  file: async (p: string, path: string, s?: AbortSignal) => asText(await call<unknown>("GET", `/api/projects/${e(p)}/files${qs({ path })}`, undefined, s)),
  saveFile: (p: string, path: string, text: string) => call<unknown>("PUT", `/api/projects/${e(p)}/files${qs({ path })}`, { path, text }),
  steps: (p: string, s?: AbortSignal) => call<Step[]>("GET", `/api/projects/${e(p)}/steps`, undefined, s),
  backlog: (p: string, s?: AbortSignal) => call<BacklogSyncStatus>("GET", `/api/projects/${e(p)}/backlog`, undefined, s),
  syncBacklog: (p: string) => call<BacklogSyncStatus>("POST", `/api/projects/${e(p)}/backlog/sync`, {}),

  tasks: (p: string, s?: AbortSignal) => call<Task[]>("GET", `/api/projects/${e(p)}/tasks`, undefined, s),
  createTask: (p: string, t: NewTask) => call<Task>("POST", `/api/projects/${e(p)}/tasks`, t),
  patchTask: (p: string, t: string, patch: TaskPatch) => call<Task>("PATCH", `/api/projects/${e(p)}/tasks/${e(t)}`, patch),
  deleteTask: (p: string, t: string) => call<unknown>("DELETE", `/api/projects/${e(p)}/tasks/${e(t)}`),
  dispatch: (p: string, req: DispatchRequest) => call<RunSummary>("POST", `/api/projects/${e(p)}/dispatch`, req),
  preflight: (p: string, req: DispatchRequest) => call<PreflightResult>("POST", `/api/projects/${e(p)}/preflight`, req),

  runs: (f: { project?: string; state?: RunState | "active" } = {}, s?: AbortSignal) => call<RunSummary[]>("GET", `/api/runs${qs(f)}`, undefined, s),
  run: (id: string, s?: AbortSignal) => call<RunDetail>("GET", `/api/runs/${e(id)}`, undefined, s),
  runEvents: (id: string, after = 0, s?: AbortSignal) => call<RunEvent[]>("GET", `/api/runs/${e(id)}/events${qs({ after })}`, undefined, s),
  runFile: async (id: string, name: string, s?: AbortSignal) => asText(await call<unknown>("GET", `/api/runs/${e(id)}/files/${e(name)}`, undefined, s)),
  /** Where an `<img>` loads a kept screenshot (mock mode draws a stand-in page). */
  screenshotUrl: (id: string, shot: RunScreenshot) => MOCK
    ? mockShotUrl(shot.name)
    : `/api/runs/${e(id)}/screenshots/${e(shot.output)}/${e(shot.name)}${qs({ v: shot.mtime })}`,
  runAction: (id: string, action: RunAction, body: { text?: string; why?: string; note?: string } = {}) =>
    call<RunSummary>("POST", `/api/runs/${e(id)}/${action}`, body),

  secrets: () => call<SecretMeta[]>("GET", "/api/secrets"),
  addSecret: (b: { name: string; value?: string; grants: string[]; note?: string; expires_at?: string | null }) => call<SecretMeta>("POST", "/api/secrets", b),
  patchSecret: (name: string, b: { value?: string; grants?: string[]; note?: string; expires_at?: string | null }) => call<SecretMeta>("PATCH", `/api/secrets/${e(name)}`, b),
  deleteSecret: (name: string) => call<unknown>("DELETE", `/api/secrets/${e(name)}`),
  secretRequests: (state?: SecretRequest["state"]) => call<SecretRequest[]>("GET", `/api/secrets/requests${qs({ state })}`),
  grant: (id: string, b: { value?: string; grants: string[] }) => call<SecretRequest>("POST", `/api/secrets/requests/${e(id)}/grant`, b),
  deny: (id: string) => call<SecretRequest>("POST", `/api/secrets/requests/${e(id)}/deny`, {}),
  /** Recent secret reads. Not in the documented API yet: callers treat a 404 as "no data". */
  audit: () => call<SecretAuditLine[]>("GET", "/api/secrets/audit"),

  inbox: () => call<InboxItem[]>("GET", "/api/inbox"),
  syncInbox: () => call<{ added: number; updated: number; error: string | null }>("POST", "/api/inbox/sync", {}),
  inboxAction: <T = InboxItem>(id: string, action: InboxAction, body: { project?: string } = {}) => call<T>("POST", `/api/inbox/${e(id)}/${action}`, body),

  usage: () => call<UsageReport>("GET", "/api/usage"),
  refreshUsage: () => call<UsageReport>("POST", "/api/usage/refresh", {}),

  dictationStatus: () => call<DictationStatus>("GET", "/api/dictation"),
  /** Transcribes a WAV clip with the local whisper model. */
  dictate: (req: DictationRequest) => call<DictationResult>("POST", "/api/dictation", req),
};

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
