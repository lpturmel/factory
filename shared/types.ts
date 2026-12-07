export type HarnessId = "claude-code" | "codex" | "antigravity";
export type EffortLevel = "low" | "medium" | "high" | "xhigh";
export type AgentRole = "spec" | "build" | "review" | "chat";

export const EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh"] as const;
export const ROLES: readonly AgentRole[] = ["spec", "build", "review", "chat"] as const;

export interface RunnerSpec {
  harness: HarnessId;
  model: string;
  effort: EffortLevel;
}

export interface HarnessInfo {
  id: HarnessId;
  label: string;
  models: string[];
  efforts: EffortLevel[];
  installed: boolean;
  version: string | null;
}

export type RoleRunners = Record<AgentRole, RunnerSpec>;

export interface GlobalSettings {
  workspacesDir: string;
  githubPollSeconds: number;
  runners: RoleRunners;
}

export type BacklogBackend = "local" | "github";
export type TaskMode = "normal" | "goal";
export type TaskStatus = "backlog" | "active" | "review" | "done";

export interface NamedCheck {
  name: string;
  command: string;
}

export interface ProjectConfig {
  backlog: BacklogBackend;
  backlogLabel: string;
  baseBranch: string;
  visual: boolean;
  devCommand?: string;
  devUrl?: string;
  maxIterationsNormal: number;
  maxIterationsGoal: number;
  checkTimeoutSeconds?: number;
  checkIdleSeconds?: number;
  runners?: Partial<RoleRunners>;
}

export interface ProjectRecord {
  slug: string;
  name: string;
  path: string;
  repo: string | null; // "owner/repo" when GitHub remote or configured repo exists
  addedAt: string;
  config: ProjectConfig;
  checks: NamedCheck[];
}

export interface ProjectSummary extends ProjectRecord {
  counts: {
    backlog: number;
    active: number;
    readyForReview: number;
    blocked: number;
    done: number;
  };
  lastSyncAt: string | null;
  syncError: string | null;
}

export interface TaskRecord {
  slug: string;
  project: string;
  title: string;
  body: string;
  mode: TaskMode;
  status: TaskStatus;
  doneWhen: string[];
  issueNumber?: number;
  issueUrl?: string;
  issueAuthor?: string;
  issueUpdatedAt?: string;
  issuePending?: boolean;
  latestRunId?: string;
  createdAt: string;
  updatedAt: string;
}

export type RunStage = "spec" | "build" | "checks" | "review" | "ci" | "merge";

export type RunStatus =
  | "queued"
  | "running"
  | "needs-input"       // Spec Writer asked 1-3 clarifying questions
  | "ready-for-review"  // Everything passed! Waiting on human solely because of scope
  | "blocked"           // Hit iteration cap, unresolvable merge conflict, or fatal error
  | "interrupted"       // Server restarted while process was active; 1-click resume
  | "done"              // Merged & cleaned up
  | "cancelled";

export type MergePolicy = "auto-merge" | "human-review";
export type DispatchMergeOverride = "auto" | "force-auto-merge" | "force-human-review";

export interface SpecQuestion {
  id: string;
  question: string;
  options: string[];
}

export interface CheckItemResult {
  failure?: "timeout" | "infrastructure" | "code";
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  durationMs: number;
  excerpt: string;      // Distilled concise error lines (empty when passed)
  logFile: string;      // Relative path inside run dir (e.g. logs/iter-1-tests.log)
}

export interface CheckRunResult {
  iteration: number;
  passed: boolean;
  ranAt: string;
  checks: CheckItemResult[];
}

export interface CiWorkflowRunSummary {
  name: string;
  conclusion: string;
  url?: string;
  attempt?: number;
}

export interface CiGateResult {
  iteration: number;
  passed: boolean;
  skipped?: boolean;
  mode: "script" | "github" | "skipped";
  headSha: string;
  summary: string;
  excerpt: string;
  logFile?: string;
  durationMs: number;
  ranAt: string;
  runs?: CiWorkflowRunSummary[];
}

export interface ChecklistItemResult {
  item: string;
  passed: boolean;
  finding: string;      // 1-line explanation / file:line reference
}

export interface ReviewResult {
  head?: string;
  iteration: number;
  verdict: "PASS" | "FAIL";
  summary: string;
  findings: ChecklistItemResult[];
  downgradedToHumanReview?: boolean;
  downgradeReason?: string;
  reviewedAt: string;
}

export interface ScreenshotItem {
  id: string;           // e.g. "iter-1/dashboard-1280.png"
  iteration: number;
  name: string;         // filename
  label: string;        // human-readable label derived from filename
  url: string;          // local API URL: /api/runs/:id/screenshots/...
  prUrl?: string;       // GitHub blob?raw=true URL once published to PR
  sizeBytes: number;
}

export interface DiffFileSummary {
  path: string;
  additions: number;
  deletions: number;
  status: "added" | "modified" | "deleted" | "renamed";
}

export interface DiffSummary {
  filesChanged: number;
  additions: number;
  deletions: number;
  files: DiffFileSummary[];
}

export interface RunTimelineEntry {
  at: string;
  stage: RunStage | "system";
  message: string;
}

export interface RunIterationRecord {
  iteration: number;
  buildSummary?: string;
  checks?: CheckRunResult;
  review?: ReviewResult;
  ci?: CiGateResult;
}

export interface RunSummary {
  costUsd?: number;
  id: string;
  project: string;
  projectName: string;
  taskSlug: string;
  taskTitle: string;
  mode: TaskMode;
  stage: RunStage;
  status: RunStatus;
  iteration: number;
  maxIterations: number;
  mergePolicy: MergePolicy | null;
  mergeOverride: DispatchMergeOverride;
  scopeReason: string | null;
  downgradedByReviewer: boolean;
  mergedVia: "auto-merged" | "approved" | null;
  currentActivity: string | null;
  blockerReason: string | null;
  branch: string;
  prUrl: string | null;
  prNumber: number | null;
  issueNumber: number | null;
  checksPassed: number;
  checksTotal: number;
  checklistPassed: number;
  checklistTotal: number;
  diffSummary: DiffSummary | null;
  screenshots: ScreenshotItem[];
  questions: SpecQuestion[];
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface RunDetail extends RunSummary {
  worktree: string | null;
  runners: RoleRunners;
  specText: string | null;
  definitionOfDone: string[]; // Per-goal strict DoD generated by box-goal skill on Goal Loop start
  whatChanged: string[];
  latestChecks: CheckRunResult | null;
  latestReview: ReviewResult | null;
  latestCi: CiGateResult | null;
  iterations: RunIterationRecord[];
  timeline: RunTimelineEntry[];
}

export interface RunEventRecord {
  iteration?: number;
  seq: number;
  at: string;
  stage: RunStage | "system";
  kind: "stage" | "text" | "tool" | "tool-result" | "check" | "error" | "info";
  text: string;
}

export interface ProposedTask {
  id: string;
  title: string;
  body: string;
  mode: TaskMode;
  doneWhen: string[];
  addedSlug?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  proposals?: ProposedTask[];
  at: string;
}

export interface ChatSession {
  id: string;
  project: string;
  harnessSessionId?: string;
  messages: ChatMessage[];
  updatedAt: string;
}

export interface InspectRepoResult {
  path: string;
  name: string;
  slug: string;
  isGitRepo: boolean;
  baseBranch: string;
  repo: string | null;
  hasGithubCli: boolean;
  githubIssuesEnabled: boolean;
  visual: boolean;
  visualReason: string | null;
  hasCi: boolean;
  devCommand?: string;
  devUrl?: string;
  suggestedChecks: NamedCheck[];
  existingFactory: boolean;
}

export interface SecretMeta {
  name: string;
  grants: string[]; // project slugs or ["*"] for all projects
  note: string;
  hasValue: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastReadAt: string | null;
  lastReadBy: string | null;
}

export interface ScheduledTask {
  id: string;
  project: string;
  projectName: string;
  title: string;
  body: string;
  mode: TaskMode;
  doneWhen: string[];
  cron: string;
  enabled: boolean;
  since: string;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchRequest {
  taskSlug: string;
  mode?: TaskMode;
  mergeOverride?: DispatchMergeOverride;
  runners?: Partial<RoleRunners>;
}

export interface UsageReport {
  harness: HarnessId;
  windows: readonly UsageWindow[];
  reason?: string;
}

export interface UsageWindow {
  label?: string;
  harness: HarnessId;
  percent: number;
  resetsAt: number;
  observedAt: number;
}

export interface OverviewResponse {
  readyForReview: RunSummary[];
  needsAttention: RunSummary[]; // needs-input, blocked, interrupted
  running: RunSummary[];        // queued, running
  recentlyCompleted: RunSummary[];
  projects: ProjectSummary[];
}

export type BusEvent =
  | { type: "run:updated"; run: RunSummary }
  | { type: "run:event"; runId: string; event: RunEventRecord }
  | { type: "project:updated"; project: string }
  | { type: "tasks:updated"; project: string }
  | { type: "secrets:updated" }
  | { type: "schedules:updated" }
  | { type: "settings:updated" };

export function runnerToString(r: RunnerSpec): string {
  return `${r.harness}/${r.model}/${r.effort}`;
}

export function parseRunnerString(raw: string): RunnerSpec | null {
  const parts = raw.trim().split("/").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 1) return null;
  const harness = parts[0] as HarnessId;
  if (harness !== "claude-code" && harness !== "codex" && harness !== "antigravity") return null;
  const model = parts[1] || "default";
  const effort = (parts[2] as EffortLevel) || "high";
  if (!EFFORTS.includes(effort)) return null;
  return { harness, model, effort };
}
