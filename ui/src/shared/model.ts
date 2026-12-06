// Types that cross HTTP between ui/server and ui/src. docs/architecture.md is the prose version.
// Change additively; a field the client does not know must be ignorable.

export type HarnessId = "claude-code" | "codex" | "antigravity";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** `harness/model/effort`; model "default" means the harness's own default. */
export interface Runner { harness: HarnessId; model: string; effort: Effort }

export type TaskStatus = "ideas" | "backlog" | "doing" | "review" | "done";
export const TASK_STATUSES: TaskStatus[] = ["ideas", "backlog", "doing", "review", "done"];
export type TaskKind = "task" | "goal";

export type RunState =
  | "queued" | "waiting-secrets" | "running" | "needs-you" | "paused" | "done" | "failed" | "cancelled";
export const ACTIVE_RUN_STATES: RunState[] = ["queued", "waiting-secrets", "running", "needs-you", "paused"];

// ---------- hosts ----------

export interface Host {
  name: string;               // "local" always exists
  kind: "local" | "ssh";
  ssh?: string | null;        // user@host
  port?: number | null;
  label?: string;             // "this Mac", "devbox"
  status?: "ok" | "unreachable" | "unknown";
  harnesses?: Partial<Record<HarnessId, { installed: boolean; version?: string | null }>>;
  checked_at?: string | null;
  /** Host repairs, in order. Set only by editing the host's file ($FACTORY_HOME/hosts/<name>.md), never through the API. */
  repair?: RepairRule[];
}

/**
 * When a script step fails and its output matches `match` (a case-insensitive regex), the engine runs `run`
 * with `sh -c` on the host, then runs the step again without spending an iteration. At most `max` times
 * (default 1) per step per iteration; a host error no rule fixes stops the run for you at that step,
 * instead of sending it back to the builder, which cannot fix the host.
 */
export interface RepairRule {
  match: string;
  run: string;
  max?: number;
}

// ---------- harnesses ----------

export interface HarnessInfo {
  id: HarnessId;
  label: string;               // "Claude Code"
  models: string[];            // first is the default shown in pickers
  efforts: Effort[];           // efforts this harness accepts
  installed: boolean;          // on the local host
}

// ---------- projects ----------

export type BacklogSource = "local" | "github";
export const BACKLOG_SOURCES: BacklogSource[] = ["local", "github"];
export const DEFAULT_BACKLOG_LABEL = "factory";

/** The GitHub issues sync of one project (`backlog: github`). */
export interface BacklogSyncStatus {
  project: string;
  source: BacklogSource;
  repo: string | null;
  label: string;
  syncing: boolean;
  last_sync_at: string | null;
  /** Last sync's outcome; null before the first one. */
  last: { added: number; updated: number; closed: number; published: number } | null;
  error: string | null;
}

export interface ProjectSettings {
  runner: Runner;
  merge: "pr" | "pr-auto" | "pr-merge" | "local";
  base_branch: string;
  max_iterations: number;
  goal_max_iterations: number;
  preflight: "agent" | "declared";
  secrets: string[];
  /** Where the board's cards come from: `.factory/backlog/*.md` only, or also the repo's GitHub issues. */
  backlog: BacklogSource;
  /** `backlog: github`: open issues with this label are synced into cards, and new cards become issues with it. */
  backlog_label: string;
  /** Extra CLI args per harness, appended to every turn's command line. */
  harness_args?: Partial<Record<HarnessId, string[]>>;
  /** Extra tools to allow per harness (claude-code only), merged into the turn's single `--allowedTools` value. */
  allowed_tools?: Partial<Record<HarnessId, string[]>>;
}

export interface Project {
  slug: string;
  name: string;
  host: string;
  path: string;
  displayPath: string;         // ~/… form
  repo: string | null;         // owner/name
  added_at: string;
  status: "ok" | "missing" | "unreadable";
  error: string | null;
  settings: ProjectSettings | null;
  counts: { tasks: Record<TaskStatus, number>; running: number; needsYou: number };
}

export interface InspectResult {
  host: string;
  path: string;
  exists: boolean;
  isGitRepo: boolean;
  defaultBranch: string | null;
  repo: string | null;
  hasFactoryFolder: boolean;
  suggestedName: string;
  suggestedChecks: string[];
  harnesses: Partial<Record<HarnessId, boolean>>;
  willWrite: string[];          // relative paths onboarding will create
  problems: string[];
}

export interface OnboardRequest {
  host: string;
  path: string;
  name?: string;
  settings?: Partial<ProjectSettings>;
  checks?: string[];
}

export interface Step {
  file: string;                 // "03-build.md"
  name: string;                 // "build"
  kind: "agent" | "script" | "human";
  role: string;
  runner: Runner | "inherit";
  writes: string | null;
  verdict: string[];
  on_fail: string | null;
  skills: string[];
  secrets: string[];
  when: "always" | "task" | "goal";
  body: string;
  /** Set when the file is broken (bad YAML or an invalid field); the other fields are best effort. */
  error?: string | null;
  /** Per-step time limit for a script step or an agent turn (minutes); null = the engine default. */
  timeout_minutes?: number | null;
}

// ---------- tasks (board cards) ----------

export interface Task {
  slug: string;                 // file stem
  project: string;
  file: string;                 // ".factory/backlog/<slug>.md"
  title: string;
  status: TaskStatus;
  kind: TaskKind;
  order: number;
  runner: Runner | null;
  secrets: string[];
  source: string | null;        // "gh#31"
  sourceUrl: string | null;
  author: string | null;
  body: string;
  doneWhen: string[];           // goal checks from "## Done when"
  run: RunSummary | null;       // latest run, if any
  updated_at: string;
  /** Set when the card's file can't be parsed; such a card is shown but not moved or edited by the app. */
  error?: string | null;
  /** Recurring dispatch (front matter `schedule`, `schedule_enabled`, ...); null when the card has none. */
  schedule: TaskSchedule | null;
}

export interface TaskSchedule {
  cron: string;                 // 5-field cron, server local time
  enabled: boolean;
  next_at: string | null;       // next due time (in the past when overdue); null when the cron is invalid or can't match
  last_at: string | null;       // last firing
  last: string | null;          // "dispatched <run-id>" | "skipped: <reason>" | "failed: <message>"
  error: string | null;         // set when the cron is invalid
}

export interface TaskPatch {
  title?: string;
  status?: TaskStatus;
  order?: number;
  kind?: TaskKind;
  runner?: Runner | null;
  secrets?: string[];
  body?: string;
  /** Sets the card's schedule; null removes it. */
  schedule?: { cron: string; enabled: boolean } | null;
}

// ---------- runs ----------

export interface DispatchRequest {
  task: string;                 // task slug
  kind?: TaskKind;              // default: the task's kind
  runner?: Runner;              // override the project default for this run
  host?: string;                // default: the project's host
  maxIterations?: number;
  budgetUsd?: number | null;
}

export interface PreflightResult {
  secrets: { name: string; why: string; source: "project" | "step" | "task" | "agent"; status: "granted" | "missing" | "ungranted" }[];
  ready: boolean;
  note: string | null;
}

export interface CheckItem { text: string; state: "pass" | "fail" | "pending" | "running"; note?: string | null }

export interface RunSummary {
  id: string;
  project: string;
  task: string;
  title: string;
  kind: TaskKind;
  state: RunState;
  runner: Runner;
  host: string;
  step: string | null;          // current step file
  iteration: number;
  max_iterations: number;
  checks: { passed: number; total: number } | null;
  waiting_on: { secrets?: string[]; human?: string } | null;
  pr: { number: number; url: string } | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  note: string;                 // one-line status
  /** The harness's own estimate (Claude Code reports usd; Codex and Antigravity tokens only). */
  cost: RunCost;
}

/** A run's estimated cost: null when unknown (no price, or no usage reported yet). */
export interface RunCost { usd: number | null; tokens: number | null }

export interface RunStepStatus {
  file: string;
  kind: Step["kind"];
  state: "done" | "running" | "failed" | "waiting" | "skipped";
  verdict: string | null;
  iterations: number;           // how many times it ran
  output: string | null;        // latest output file name
  summary: string[];            // "## Summary" bullets of the latest output
  /** Review lanes of a review step (one fresh session per `##` section of verify.md), latest iteration. */
  lanes?: LaneStatus[];
}

export interface LaneStatus {
  key: string;                  // "security"
  title: string;                // "Security"
  state: "waiting" | "running" | "done" | "failed" | "skipped" | "invalid";
  verdict: string | null;
  output: string | null;        // "review-2-security.md"
  passed: number;
  total: number;
  runner: Runner | null;        // the lane's own runner, when verify.md sets one
  note: string | null;          // why it failed or was skipped
}

export interface RunDetail {
  run: RunSummary;
  steps: RunStepStatus[];
  checklist: CheckItem[];       // latest verification, goal loops and verify steps
  iterations: { n: number; passed: number; total: number }[];
  secrets: { name: string; scope: string; when: "preflight" | "mid-run" }[];
  files: { name: string; size: number; mtime: string }[];
  /** Images a step or review lane kept as evidence ($FACTORY_SCREENSHOT_DIR), by output file. */
  screenshots: RunScreenshot[];
  log: string[];                // run.md body lines
  branch: string | null;
  worktree: string | null;
  cost: RunCost;
}

/** One kept screenshot: `GET /api/runs/:id/screenshots/:output/:name`. */
export interface RunScreenshot {
  output: string;               // the step or lane output it belongs to: "review-2-ui.md"
  name: string;                 // "board-390.png"
  size: number;
  mtime: string;
}

/** Run folder for screenshots, and the env var / dir an agent saves them to: one folder per output file. */
export const screenshotStem = (output: string): string => output.replace(/\.md$/, "");

export type RunEventKind ="text" | "tool" | "tool-result" | "status" | "error" | "usage" | "step" | "verdict" | "secret";
export interface RunEvent {
  seq: number;
  at: string;
  kind: RunEventKind;
  step: string | null;
  text: string;                 // already redacted
  data?: Record<string, unknown>;
}

// ---------- secrets ----------

export interface SecretMeta {
  name: string;
  grants: string[];             // project slugs, "*" = all projects
  note: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  last_read_at: string | null;
  last_read_by: string | null;
  hasValue: boolean;
}

export interface SecretRequest {
  id: string;
  name: string;
  project: string;
  run: string | null;
  task: string | null;
  harness: HarnessId | null;
  why: string;
  state: "open" | "granted" | "denied";
  exists: boolean;              // a value is already stored (only the grant is missing)
  created_at: string;
  resolved_at: string | null;
}

export interface SecretAuditLine { at: string; name: string; by: string }

// ---------- inbox ----------

export type InboxKind = "review" | "approved" | "comment" | "issue" | "mention" | "ci" | "other";
export interface InboxItem {
  id: string;
  kind: InboxKind;
  repo: string;
  ref: string;                  // "PR #44", "#212"
  url: string;
  author: string;
  title: string;
  excerpt: string;
  body: string;
  thread: { author: string; what: string; at: string; file: string | null; text: string }[];
  unread: boolean;
  done: boolean;
  project: string | null;
  task: string | null;
  run: string | null;
  updated_at: string;
}

// ---------- usage ----------

export interface UsageWindow {
  label: string;                // "5-hour session", "Weekly"
  usedPercent: number | null;   // 0..100
  resetsAt: string | null;
  detail?: string | null;
}
export interface HarnessUsage {
  harness: HarnessId;
  label: string;
  plan: string | null;
  available: boolean;
  reason: string | null;        // why not available
  windows: UsageWindow[];
  running: number;
  defaultFor: number;           // projects defaulting to it
  fetched_at: string;
}
export interface UsageReport {
  harnesses: HarnessUsage[];
  byProject: { project: string; runs: number; usd: number; tokens: Partial<Record<HarnessId, number>> }[];
  /** Estimated spend by run start: today (server-local day), the last 7×24 h and all time.
   *  `unpricedRuns`: runs with tokens but no dollar figure (Codex, Antigravity). */
  spend: UsageSpend;
}
export interface UsageSpend { today: number; week: number; total: number; unpricedRuns: number }

// ---------- dictation (local whisper.cpp) ----------

export interface DictationStatus {
  available: boolean;
  /** Why not available, with what to run. */
  reason: string | null;
  /** Model file name, e.g. "ggml-large-v3-turbo-q5_0.bin". */
  model: string | null;
  modelBytes: number | null;
}
export interface DictationRequest {
  /** A WAV file (16 kHz mono 16-bit), base64. */
  audio: string;
  /** "auto" (default) or a Whisper language code ("en", "fr"). */
  language?: string;
}
export interface DictationResult {
  text: string;
  /** Detected (or requested) language code. */
  language: string | null;
  ms: number;
}
/** The longest recording the UI sends (it stops by itself there) and the WAV size that allows. */
export const DICTATION_MAX_SECONDS = 600;
export const DICTATION_RATE = 16_000;
export const DICTATION_MAX_BYTES = 44 + DICTATION_MAX_SECONDS * DICTATION_RATE * 2;

// ---------- app state + events ----------

export interface AppState {
  home: string;
  projects: Project[];
  hosts: Host[];
  harnesses: HarnessInfo[];
  counts: { running: number; needsYou: number; secretRequests: number; inboxUnread: number };
}

export type BusEvent =
  | { type: "project"; project: string }
  | { type: "task"; project: string; task: string }
  | { type: "run"; run: string; project: string }
  | { type: "run-event"; run: string; event: RunEvent }
  | { type: "secret"; name?: string; request?: string }
  | { type: "inbox"; id?: string }
  | { type: "usage" }
  | { type: "host"; host: string }
  | { type: "backlog"; project: string };

export interface ApiErrorBody { error: string }

// ---------- pure helpers shared by server and UI ----------

export const HARNESS_IDS: HarnessId[] = ["claude-code", "codex", "antigravity"];
export const HARNESS_LABELS: Record<HarnessId, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" };

/** "codex/default/high" → Runner; "claude-code/opus" → effort "high"; null when malformed. */
export function parseRunner(s: string | null | undefined): Runner | null {
  if (typeof s !== "string") return null;
  const [h, model = "default", effort = "high", ...rest] = s.trim().split("/").map((x) => x.trim());
  if (rest.length || !HARNESS_IDS.includes(h as HarnessId) || !model || !EFFORTS.includes(effort as Effort)) return null;
  return { harness: h as HarnessId, model, effort: effort as Effort };
}

/**
 * The issue number of `repo` a card is linked to (`source: gh#N`), or null. A card whose URL names a pull
 * request or another repo (an inbox card) is not linked; a card with no URL is trusted.
 */
export function linkedIssue(t: { source: string | null; sourceUrl: string | null }, repo: string | null): number | null {
  const m = /^gh#(\d+)$/.exec(t.source ?? "");
  if (!m || !repo) return null;
  const n = Number(m[1]);
  const url = t.sourceUrl?.toLowerCase().replace(/\/+$/, "");
  return !url || url === `https://github.com/${repo}/issues/${n}`.toLowerCase() ? n : null;
}

export const formatRunner = (r: Runner): string => `${r.harness}/${r.model}/${r.effort}`;
export const describeRunner = (r: Runner): string =>
  `${HARNESS_LABELS[r.harness]} · ${r.model === "default" ? "default model" : r.model} · ${r.effort}`;
