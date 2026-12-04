// The contracts between server modules. Every module codes against these interfaces, never
// another module's internals, so each can be built and tested alone (with fakes) and wired in main.ts.
import type {
  AppState, BacklogSyncStatus, CheckItem, DictationResult, DictationStatus, DispatchRequest, HarnessId, HarnessInfo, HarnessUsage, Host, InboxItem, InspectResult,
  OnboardRequest, PreflightResult, Project, ProjectSettings, Runner, RunDetail, RunEvent, RunSummary, SecretAuditLine,
  SecretMeta, SecretRequest, Step, Task, TaskPatch, UsageReport,
} from "../../src/shared/model.ts";
import type { Bus } from "./bus.ts";
import type { Router } from "./http.ts";
import type { Paths } from "./paths.ts";

// ---------- hosts (ui/server/hosts) ----------

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
}
export interface ExecResult { code: number; stdout: string; stderr: string }

/** A long-running process (a harness turn). Lines arrive as they are printed. */
export interface Proc {
  pid: number | null;
  onStdoutLine(fn: (line: string) => void): void;
  onStderrLine(fn: (line: string) => void): void;
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals): void;
}

export interface HostConn {
  host: Host;
  exec(argv: string[], opts?: ExecOptions): Promise<ExecResult>;
  spawn(argv: string[], opts?: ExecOptions): Proc;
  readFile(path: string): Promise<string | null>;          // null when missing
  /** A regular file's bytes; null when missing, not a regular file (a symlink is never followed) or over `maxBytes`. */
  readBytes(path: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null>;
  writeFile(path: string, text: string): Promise<void>;    // creates parent dirs
  exists(path: string): Promise<boolean>;
  listDir(path: string): Promise<string[]>;                // names; [] when missing
  remove(path: string): Promise<void>;
  /** URL the factory CLI on this host uses to reach the server (ssh hosts get a reverse tunnel). */
  serverUrl(localPort: number): string;
}

export interface HostService {
  list(): Promise<Host[]>;
  get(name: string): Promise<Host | null>;
  upsert(h: Host): Promise<Host>;
  remove(name: string): Promise<void>;
  connect(name: string): Promise<HostConn>;
  /** Reachability + which harness CLIs are installed; saves the result on the host file. */
  check(name: string): Promise<Host>;
}

// ---------- harnesses (ui/server/harness) ----------

export interface TurnSpec {
  runner: Runner;
  prompt: string;
  cwd: string;
  /** Resume this harness session instead of starting a new one. */
  resumeSession?: string | null;
  /** Read-only turn (preflight): no edits, no shell writes where the harness can enforce it. */
  readOnly?: boolean;
  extraArgs?: string[];
  /** Extra tools to allow without a prompt, merged into the harness's own allow list (claude-code only; others ignore it). */
  allowedTools?: string[];
}

/** Normalized event from a harness's stream output. */
export interface HarnessEvent {
  kind: "session" | "text" | "tool" | "tool-result" | "usage" | "error" | "done";
  text?: string;
  sessionId?: string;
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  costUsd?: number;
  /** Rate-limit snapshot when the harness reports one inline (codex does). */
  limits?: HarnessUsage["windows"];
}

export interface Harness {
  info(installed: boolean): HarnessInfo;
  /** argv for one turn; the binary is argv[0] and is looked up on the target host's PATH. */
  command(spec: TurnSpec): string[];
  /** Parse one stdout line; return [] for lines that mean nothing to us. */
  parse(line: string): HarnessEvent[];
  /** Command that prints a version, to detect the harness on a host. */
  versionCommand(): string[];
  /** Variables the harness itself needs on every turn, under the run's env (the run's env wins on a clash). */
  env?(spec: TurnSpec): Record<string, string>;
}

export interface HarnessRegistry {
  get(id: HarnessId): Harness;
  ids(): HarnessId[];
  list(): Promise<HarnessInfo[]>;     // installed = detected on the local host
  parseRunner(s: string): Runner | null; // "codex/default/high"
  formatRunner(r: Runner): string;
}

// ---------- projects + tasks (ui/server/projects) ----------

export interface ProjectService {
  list(): Promise<Project[]>;
  get(slug: string): Promise<Project | null>;
  /** Throws 404 HttpError when missing. */
  require(slug: string): Promise<Project>;
  inspect(host: string, path: string): Promise<InspectResult>;
  onboard(req: OnboardRequest): Promise<Project>;
  update(slug: string, patch: { name?: string }): Promise<Project>;
  remove(slug: string): Promise<void>;   // unregisters; never deletes the repo
  settings(slug: string): Promise<ProjectSettings>;
  saveSettings(slug: string, s: Partial<ProjectSettings>): Promise<ProjectSettings>;
  steps(slug: string): Promise<Step[]>;
  /** `.factory/verify.md` checklist items. */
  verifyChecklist(slug: string): Promise<string[]>;
  /** `.factory/checks.md` sh block lines. */
  checks(slug: string): Promise<string[]>;
  readFactoryFile(slug: string, rel: string): Promise<string>;      // rel under .factory/, *.md only
  writeFactoryFile(slug: string, rel: string, text: string): Promise<void>;
}

export interface TaskService {
  list(project: string): Promise<Task[]>;
  get(project: string, slug: string): Promise<Task | null>;
  create(project: string, t: {
    title: string; body?: string; kind?: Task["kind"]; status?: Task["status"]; source?: string; sourceUrl?: string; author?: string; secrets?: string[];
    /** Extra front-matter fields (server-side callers only, e.g. the backlog sync's issue bookkeeping). */
    meta?: Record<string, string | number | boolean | null>;
  }): Promise<Task>;
  patch(project: string, slug: string, p: TaskPatch): Promise<Task>;
  remove(project: string, slug: string): Promise<void>;
  /** Sets (null: removes) front-matter fields other than title/status/kind/order, and optionally the title and body. */
  setMeta(project: string, slug: string, fields: Record<string, string | number | boolean | null>, content?: { title?: string; body?: string }): Promise<void>;
  /** Engine bookkeeping: latest run id on the card. */
  setRun(project: string, slug: string, runId: string): Promise<void>;
}

// ---------- secrets (ui/server/secrets) ----------

export interface SecretService {
  list(): Promise<SecretMeta[]>;
  upsert(name: string, p: { value?: string; grants?: string[]; note?: string; expires_at?: string | null }): Promise<SecretMeta>;
  remove(name: string): Promise<void>;
  requests(state?: SecretRequest["state"]): Promise<SecretRequest[]>;
  /** Files (or reuses an open) request. */
  request(r: { name: string; project: string; run?: string | null; task?: string | null; harness?: HarnessId | null; why: string }): Promise<SecretRequest>;
  grant(id: string, p: { value?: string; grants: string[] }): Promise<SecretRequest>;
  deny(id: string): Promise<SecretRequest>;
  /** Is `name` usable by `project` right now (value stored, granted, not expired)? */
  status(name: string, project: string): Promise<"granted" | "missing" | "ungranted">;
  /** Values for the names granted to `project`; logs one audit line per name. Missing names are left out. */
  resolve(project: string, names: string[], by: string): Promise<Record<string, string>>;
  /** Every value granted to `project` (for redaction of its runs' logs). */
  redactor(project: string): Promise<(text: string) => string>;
  audit(limit?: number): Promise<SecretAuditLine[]>;
}

// ---------- engine (ui/server/engine) ----------

export interface EngineService {
  preflight(project: string, req: DispatchRequest): Promise<PreflightResult>;
  dispatch(project: string, req: DispatchRequest): Promise<RunSummary>;
  list(filter?: { project?: string; active?: boolean }): Promise<RunSummary[]>;
  get(id: string): Promise<RunDetail | null>;
  events(id: string, after?: number): Promise<RunEvent[]>;
  readOutput(id: string, name: string): Promise<string>;
  /** A screenshot a step or review lane kept as evidence (`output` is its output file, e.g. "review-2-ui.md"). */
  readScreenshot(id: string, output: string, name: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; type: string }>;
  pause(id: string): Promise<RunSummary>;
  resume(id: string): Promise<RunSummary>;
  cancel(id: string): Promise<RunSummary>;
  approve(id: string, note?: string): Promise<RunSummary>;
  reject(id: string, why: string): Promise<RunSummary>;
  /** Human words to the run's current agent: written as feedback-<k>.md, resumes the session. */
  message(id: string, text: string): Promise<RunSummary>;
  /** Called by SecretService after a grant/deny so waiting runs can continue. */
  onSecretsChanged(): Promise<void>;
  /** Called once at startup: re-attach or mark interrupted runs. */
  start(): Promise<void>;
  /** Called on graceful shutdown: pause active runs and stop all spawned process groups. */
  shutdown(): Promise<void>;
  /** Latest verification checklist of a run (goal loops). */
  checklist(id: string): Promise<CheckItem[]>;
  /** Maps an agent run token to its run (for /api/agent/*). */
  runForToken(token: string): Promise<RunSummary | null>;
}

// ---------- inbox + usage ----------

export interface InboxService {
  list(): Promise<InboxItem[]>;
  sync(): Promise<{ added: number; updated: number; error: string | null }>;
  markRead(id: string): Promise<InboxItem>;
  markDone(id: string): Promise<InboxItem>;
  /** Make a backlog task from the item (in its mapped project, or `project`). */
  toTask(id: string, project?: string): Promise<Task>;
  /** Send the item's text to the linked run as feedback. */
  send(id: string): Promise<RunSummary>;
  start(): void;   // begins polling
  stop(): void;
}

export interface UsageService {
  report(): Promise<UsageReport>;
  refresh(): Promise<UsageReport>;
  /** Called by the engine with inline limit snapshots it sees in harness streams. */
  observe(harness: HarnessId, windows: HarnessUsage["windows"]): void;
  start(): void;
  stop(): void;
}

// ---------- backlog: GitHub issues <-> cards (ui/server/backlog) ----------

export interface BacklogService {
  status(project: string): Promise<BacklogSyncStatus>;
  /** Syncs one project (or every `backlog: github` project) now. A sync already in flight is joined. */
  sync(project?: string): Promise<BacklogSyncStatus[]>;
  /** After the app creates a card in a `backlog: github` project: open its issue (or retry on the next sync). */
  afterCreate(project: string, task: Task): Promise<Task>;
  /** Onboarding check: gh can reach `repo`, issues are on, and `label` exists (created if missing). */
  prepare(repo: string, label: string): Promise<void>;
  start(): void;   // begins polling
  stop(): void;
}

// ---------- scheduled cards (ui/server/projects/schedule.ts) ----------

export interface SchedulerService {
  /** Begins the 30 s loop. */
  start(): void;
  stop(): void;
  /** One pass over every project's scheduled cards (tests call it directly). Skipped while one is running. */
  tick(): Promise<void>;
}

// ---------- dictation (ui/server/dictation) ----------

export interface DictationService {
  /** Whether whisper-cli and the model are installed. */
  status(): Promise<DictationStatus>;
  /** Transcribes one WAV clip (16 kHz mono). Clips run one at a time. 503 when dictation isn't set up. */
  transcribe(wav: Uint8Array, opts?: { language?: string }): Promise<DictationResult>;
}

// ---------- wiring ----------

export interface Services {
  paths: Paths;
  bus: Bus;
  hosts: HostService;
  harnesses: HarnessRegistry;
  projects: ProjectService;
  tasks: TaskService;
  secrets: SecretService;
  engine: EngineService;
  inbox: InboxService;
  usage: UsageService;
  backlog: BacklogService;
  scheduler: SchedulerService;
  dictation: DictationService;
  /** Main port: the UI and every /api route except /api/agent/*. */
  port: number;
  /** Agent port: only /api/agent/* (run token required). FACTORY_URL and ssh reverse tunnels use it. */
  agentPort: number;
}

/** Each module exports `register(router, services)` to add its routes. */
export type Register = (r: Router, s: Services) => void;

export type { AppState };
