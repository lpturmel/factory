import { useCallback, useEffect, useState, useRef } from "react";
import {
  Plus,
  Sparkles,
  RefreshCw,
  Play,
  Trash2,
  Github,
  FileText,
  Repeat,
  Zap,
  Eye,
  Save,
  ExternalLink,
  CheckCircle2,
} from "lucide-react";
import type {
  BacklogBackend,
  NamedCheck,
  ProjectSummary,
  RunSummary,
  TaskMode,
  TaskRecord,
} from "../../../shared/types.ts";
import { api, formatRelativeTime } from "../api/client.ts";
import { AskAgentDrawer } from "../components/AskAgentDrawer.tsx";
import { DispatchModal } from "../components/DispatchModal.tsx";
import { StageTrack } from "../components/StageTrack.tsx";
import type { Route } from "../components/Sidebar.tsx";

function taskPreview(body: string) {
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^#{1,6}\s|^---$|^```/.test(line))
    .join(" ")
    .replace(/[*`]/g, "");
}
export function ProjectPage({
  slug,
  onNavigate,
  onProjectsChanged,
  refreshTick,
}: {
  slug: string;
  onNavigate: (r: Route) => void;
  onProjectsChanged: () => void;
  refreshTick: number;
}) {
  const [project, setProject] = useState<ProjectSummary | null>(null);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [tab, setTab] = useState<"backlog" | "runs" | "settings">("backlog");
  const [filter, setFilter] = useState<"open" | "all" | "done">("open");
  const [askOpen, setAskOpen] = useState(false);
  const [dispatchTask, setDispatchTask] = useState<TaskRecord | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [showNewForm, setShowNewForm] = useState(false);

  // New task form
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newMode, setNewMode] = useState<TaskMode>("normal");
  const [newDoneWhen, setNewDoneWhen] = useState("");
  const [creating, setCreating] = useState(false);

  // Settings form state
  const [cfgRepo, setCfgRepo] = useState("");
  const [cfgBacklog, setCfgBacklog] = useState<BacklogBackend>("local");
  const [cfgLabel, setCfgLabel] = useState("factory");
  const [cfgBaseBranch, setCfgBaseBranch] = useState("main");
  const [cfgVisual, setCfgVisual] = useState(false);
  const [cfgDevUrl, setCfgDevUrl] = useState("");
  const [cfgMaxNormal, setCfgMaxNormal] = useState(3);
  const [cfgMaxGoal, setCfgMaxGoal] = useState(8);
  const [cfgChecks, setCfgChecks] = useState<NamedCheck[]>([]);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const initialized = useRef(false);
  const load = useCallback(async () => {
    try {
      const [p, t, r] = await Promise.all([api.project(slug), api.tasks(slug), api.runs(slug)]);
      setProject(p);
      setTasks(t);
      setRuns(r);
      if (initialized.current) return;
      initialized.current = true;
      setCfgRepo(p.repo ?? "");
      setCfgBacklog(p.config.backlog);
      setCfgLabel(p.config.backlogLabel);
      setCfgBaseBranch(p.config.baseBranch);
      setCfgVisual(p.config.visual);
      setCfgDevUrl(p.config.devUrl ?? "");
      setCfgMaxNormal(p.config.maxIterationsNormal);
      setCfgMaxGoal(p.config.maxIterationsGoal);
      setCfgChecks(p.checks);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load project");
    }
  }, [slug]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleSync = async () => {
    setSyncing(true);
    setError(null);
    try {
      await api.syncBacklog(slug);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sync failed");
    } finally {
      setSyncing(false);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    setCreating(true);
    setError(null);
    try {
      await api.createTask(slug, {
        title: newTitle.trim(),
        body: newBody.trim(),
        mode: newMode,
        doneWhen: newDoneWhen
          .split(/\r?\n/)
          .map((l) => l.replace(/^[-*]\s*(?:\[[ xX]\]\s*)?/, "").trim())
          .filter(Boolean),
      });
      setNewTitle("");
      setNewBody("");
      setNewDoneWhen("");
      setNewMode("normal");
      setShowNewForm(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create task");
    } finally {
      setCreating(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setError(null);
    try {
      await api.updateProject(slug, {
        repo: cfgRepo.trim() || null,
        config: {
          backlog: cfgBacklog,
          backlogLabel: cfgLabel.trim() || "factory",
          baseBranch: cfgBaseBranch.trim() || "main",
          visual: cfgVisual,
          devUrl: cfgDevUrl.trim() || undefined,
          maxIterationsNormal: cfgMaxNormal,
          maxIterationsGoal: cfgMaxGoal,
        },
        checks: cfgChecks.filter((c) => c.name.trim() && c.command.trim()),
      });
      initialized.current = false;
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2000);
      await load();
      onProjectsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save project settings");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleDeleteProject = async () => {
    if (!confirm(`Unregister "${project?.name}" from Factory? (Repository files on disk are NOT deleted.)`)) return;
    await api.removeProject(slug);
    onProjectsChanged();
    onNavigate({ page: "overview" });
  };

  if (!project) return <div className="text-sm text-zinc-500">{error ?? "Loading project…"}</div>;

  const visibleTasks = tasks.filter((t) => {
    if (filter === "done") return t.status === "done";
    if (filter === "open") return t.status !== "done";
    return true;
  });

  return (
    <div className="secondary-page">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-xl font-semibold tracking-tight text-zinc-100">{project.name}</h1>
            <span className="inline-flex items-center gap-1 rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-0.5 text-xs text-zinc-300">
              {project.config.backlog === "github" ? (
                <>
                  <Github className="h-3 w-3 text-emerald-400" /> {project.repo ?? "GitHub"} Issues (
                  {project.config.backlogLabel})
                </>
              ) : (
                <>
                  <FileText className="h-3 w-3 text-zinc-400" /> Local Markdown
                </>
              )}
            </span>
            {project.config.visual && (
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-xs text-emerald-300">
                <Eye className="h-3 w-3" /> Visual Checks
              </span>
            )}
          </div>
          <div className="text-xs font-mono text-zinc-500 line-clamp-2" title={project.path}>
            {project.path}
            {project.repo ? ` · ${project.repo}` : ""} · base: {project.config.baseBranch}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {project.config.backlog === "github" && (
            <button
              type="button"
              disabled={syncing}
              onClick={handleSync}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              <span className="max-sm:hidden">Sync issues</span>
              <span className="sm:hidden">Sync</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setAskOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5" /> Ask Agent
          </button>
          <button
            type="button"
            onClick={() => {
              setTab("backlog");
              setShowNewForm((v) => !v);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> New Task
          </button>
        </div>
      </header>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">
          {error}
        </div>
      )}
      {project.syncError && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-950/20 px-4 py-2.5 text-xs text-amber-200">
          GitHub sync notice: {project.syncError}
        </div>
      )}

      {/* Tabs */}
      <div className="project-tabs flex items-center justify-between border-b border-zinc-800">
        <div className="tabs">
          {[
            { id: "backlog", label: `Backlog (${tasks.filter((t) => t.status !== "done").length})` },
            { id: "runs", label: `Runs (${runs.length})` },
            { id: "settings", label: "Settings & Checks" },
          ].map((t) => (
            <button key={t.id} type="button" aria-pressed={tab === t.id} onClick={() => setTab(t.id as typeof tab)}>
              {t.id === "settings" ? (
                <>
                  <span className="sm:hidden">Settings</span>
                  <span className="max-sm:hidden">{t.label}</span>
                </>
              ) : (
                t.label
              )}
            </button>
          ))}
        </div>

        {tab === "backlog" && (
          <div className="project-filter flex items-center gap-1 pb-1.5">
            {(["open", "done", "all"] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={`rounded-md px-2.5 py-1 text-xs capitalize cursor-pointer ${
                  filter === f ? "bg-zinc-800 text-zinc-100 font-medium" : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* TAB 1: BACKLOG */}
      {tab === "backlog" && (
        <div className="space-y-4">
          {showNewForm && (
            <form
              onSubmit={handleCreateTask}
              className="rounded-xl border border-emerald-500/30 bg-zinc-900/60 p-4 space-y-3"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-emerald-400">New Task</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setNewMode("normal")}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                      newMode === "normal" ? "bg-zinc-100 text-zinc-950" : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    Normal Task
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewMode("goal")}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                      newMode === "goal" ? "bg-violet-500 text-white" : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    Goal Loop
                  </button>
                </div>
              </div>

              <input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="Task title (e.g. Fix empty state on onboarding screen)"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/50"
                autoFocus
              />
              <textarea
                rows={3}
                value={newBody}
                onChange={(e) => setNewBody(e.target.value)}
                placeholder="Context, requirements, or links (the Spec Writer will ground this against the codebase)…"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-emerald-500/50"
              />
              {newMode === "goal" && (
                <div>
                  <label className="block text-xs text-zinc-400 mb-1">
                    Task-specific Done When items (optional, one per line — verified alongside the repo checklist)
                  </label>
                  <textarea
                    rows={3}
                    value={newDoneWhen}
                    onChange={(e) => setNewDoneWhen(e.target.value)}
                    placeholder="Zero console errors when toggling dark mode&#10;All Playwright smoke tests green"
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs font-mono text-zinc-200 placeholder:text-zinc-600"
                  />
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowNewForm(false)}
                  className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating || !newTitle.trim()}
                  className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
                >
                  {creating
                    ? "Saving…"
                    : project.config.backlog === "github"
                      ? "Create & Open Issue"
                      : "Save to Backlog"}
                </button>
              </div>
            </form>
          )}

          {visibleTasks.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-800 p-10 text-center space-y-2">
              <div className="text-sm font-medium text-zinc-300">No tasks in this view</div>
              <p className="text-xs text-zinc-500">
                Click <strong>New Task</strong>, brainstorm with <strong>Ask Agent</strong>
                {project.config.backlog === "github"
                  ? `, or open a GitHub issue labeled "${project.config.backlogLabel}".`
                  : "."}
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {visibleTasks.map((task) => {
                const activeRun = task.latestRunId ? runs.find((r) => r.id === task.latestRunId) : undefined;
                return (
                  <div
                    key={task.slug}
                    className="rounded-xl border border-zinc-800/90 bg-zinc-900/40 hover:border-zinc-700 p-4 flex flex-wrap items-start justify-between gap-4 transition-colors"
                  >
                    <div className="space-y-1.5 min-w-0 flex-1 max-sm:basis-full">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                            task.mode === "goal"
                              ? "bg-violet-500/15 text-violet-300 border border-violet-500/25"
                              : "bg-zinc-800 text-zinc-300"
                          }`}
                        >
                          {task.mode === "goal" ? <Repeat className="h-3 w-3" /> : <Zap className="h-3 w-3" />}
                          {task.mode === "goal" ? "Goal Loop" : "Normal"}
                        </span>
                        {task.issueNumber && (
                          <a
                            href={task.issueUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-xs font-mono text-zinc-400 hover:text-zinc-200"
                          >
                            #{task.issueNumber} <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                        {task.status === "done" && (
                          <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                            <CheckCircle2 className="h-3.5 w-3.5" /> Done
                          </span>
                        )}
                        {activeRun && activeRun.status !== "done" && activeRun.status !== "cancelled" && (
                          <button
                            type="button"
                            onClick={() => onNavigate({ page: "run", runId: activeRun.id })}
                            className={`rounded-full px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                              activeRun.status === "ready-for-review"
                                ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                                : activeRun.status === "running"
                                  ? "bg-sky-500/15 text-sky-300"
                                  : "bg-amber-500/15 text-amber-300"
                            }`}
                          >
                            {activeRun.status === "ready-for-review"
                              ? "Ready for review"
                              : activeRun.status.replaceAll("-", " ")}{" "}
                            →
                          </button>
                        )}
                      </div>

                      <div className="text-base font-semibold text-zinc-100">{task.title}</div>
                      {task.body && <p className="text-xs text-zinc-400 line-clamp-2">{taskPreview(task.body)}</p>}
                      {task.doneWhen.length > 0 && (
                        <div className="text-[11px] text-violet-300/80">
                          +{task.doneWhen.length} custom Done When item{task.doneWhen.length === 1 ? "" : "s"}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {activeRun && (
                        <button
                          type="button"
                          onClick={() => onNavigate({ page: "run", runId: activeRun.id })}
                          className="rounded-lg border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                        >
                          Last run
                        </button>
                      )}
                      {task.status !== "done" && (
                        <button
                          type="button"
                          onClick={() => setDispatchTask(task)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600/90 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer"
                        >
                          <Play className="h-3 w-3" /> Dispatch
                        </button>
                      )}
                      <button
                        type="button"
                        title="Delete task"
                        onClick={async () => {
                          await api.deleteTask(slug, task.slug);
                          await load();
                        }}
                        className="rounded-lg p-1.5 text-zinc-600 hover:text-rose-400 hover:bg-zinc-900 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: RUNS */}
      {tab === "runs" && (
        <div className="space-y-2.5">
          {runs.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-800 p-10 text-center text-sm text-zinc-500">
              No runs yet for this project. Dispatch a task from the Backlog tab.
            </div>
          ) : (
            runs.map((run) => (
              <a key={run.id} href={"#/runs/" + encodeURIComponent(run.id)} className="project-run rounded-xl border">
                <div className="line">
                  <small>
                    {run.mode === "goal"
                      ? "Goal loop · Iteration " + run.iteration + " of " + run.maxIterations
                      : "Normal task"}
                  </small>
                  <small>{formatRelativeTime(run.updatedAt)}</small>
                </div>
                <h3>{run.taskTitle}</h3>
                <StageTrack stage={run.stage} status={run.status} />
              </a>
            ))
          )}
        </div>
      )}

      {/* TAB 3: SETTINGS & CHECKS */}
      {tab === "settings" && (
        <form onSubmit={handleSaveSettings} className="space-y-5">
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1">Backlog Backend</label>
                <select
                  value={cfgBacklog}
                  onChange={(e) => setCfgBacklog(e.target.value as BacklogBackend)}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
                >
                  <option value="local">Local Markdown</option>
                  <option value="github" disabled={!cfgRepo.trim()}>
                    GitHub Issues
                  </option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1">GitHub Repository (owner/repo)</label>
                <input
                  value={cfgRepo}
                  onChange={(e) => setCfgRepo(e.target.value)}
                  placeholder="owner/repo"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1">GitHub Sync Label</label>
                <input
                  value={cfgLabel}
                  onChange={(e) => setCfgLabel(e.target.value)}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1">Base Branch</label>
                <input
                  value={cfgBaseBranch}
                  onChange={(e) => setCfgBaseBranch(e.target.value)}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1">Max Iterations (Normal Task)</label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={cfgMaxNormal}
                  onChange={(e) => setCfgMaxNormal(Number(e.target.value) || 3)}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1">Max Iterations (Goal Loop)</label>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={cfgMaxGoal}
                  onChange={(e) => setCfgMaxGoal(Number(e.target.value) || 8)}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono text-zinc-100"
                />
              </div>
            </div>

            <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3.5 space-y-2">
              <label className="flex items-center gap-2.5 text-sm font-medium text-zinc-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={cfgVisual}
                  onChange={(e) => setCfgVisual(e.target.checked)}
                  className="accent-emerald-500"
                />
                Visual / UI App — capture check screenshots in Factory UI & PRs
              </label>
              {cfgVisual && (
                <input
                  value={cfgDevUrl}
                  onChange={(e) => setCfgDevUrl(e.target.value)}
                  placeholder="Local dev URL hint (e.g. http://127.0.0.1:5173)"
                  className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-mono text-zinc-100"
                />
              )}
            </div>

            {/* Named Checks */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-zinc-400">Named Checks (.factory/checks.md)</label>
                <button
                  type="button"
                  onClick={() => setCfgChecks((prev) => [...prev, { name: "", command: "" }])}
                  className="text-xs text-emerald-400 hover:text-emerald-300 cursor-pointer"
                >
                  + Add check
                </button>
              </div>
              {cfgChecks.map((c, idx) => (
                <div key={idx} className="flex gap-2">
                  <input
                    value={c.name}
                    onChange={(e) =>
                      setCfgChecks((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))
                    }
                    placeholder="name"
                    className="w-32 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs font-mono text-zinc-100"
                  />
                  <input
                    value={c.command}
                    onChange={(e) =>
                      setCfgChecks((prev) => prev.map((x, i) => (i === idx ? { ...x, command: e.target.value } : x)))
                    }
                    placeholder="command"
                    className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs font-mono text-zinc-100"
                  />
                  <button
                    type="button"
                    onClick={() => setCfgChecks((prev) => prev.filter((_, i) => i !== idx))}
                    className="rounded-lg p-1.5 text-zinc-500 hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>

            <div className="rounded-lg border border-violet-500/20 bg-violet-950/15 px-3.5 py-2.5 text-xs text-violet-200/90">
              Goal Loop verification checklists are generated per goal at dispatch time by the{" "}
              <code className="font-mono text-violet-300">box-goal</code> skill (tailored to whether the goal touches
              UI/Playwright/screenshots, CI workflows, APIs, etc.).
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={handleDeleteProject}
                className="text-xs text-rose-400 hover:text-rose-300 cursor-pointer"
              >
                Remove project from Factory
              </button>
              <button
                type="submit"
                disabled={savingSettings}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                {savedNotice ? "Saved!" : savingSettings ? "Saving…" : "Save Changes"}
              </button>
            </div>
          </div>
        </form>
      )}

      <AskAgentDrawer
        projectSlug={project.slug}
        projectName={project.name}
        open={askOpen}
        onClose={() => setAskOpen(false)}
        onTaskAdded={() => void load()}
        onDispatch={(task) => {
          setAskOpen(false);
          setDispatchTask(task);
        }}
      />

      {dispatchTask && (
        <DispatchModal
          task={dispatchTask}
          onClose={() => setDispatchTask(null)}
          projects={[project]}
          onStarted={(runId) => {
            setDispatchTask(null);
            onNavigate({ page: "run", runId });
          }}
        />
      )}
    </div>
  );
}
