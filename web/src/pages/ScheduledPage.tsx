import { useCallback, useEffect, useState } from "react";
import { CalendarClock, Plus, Play, Trash2, Repeat, Zap, ArrowRight } from "lucide-react";
import { CRON_PRESETS } from "../../../shared/cron.ts";
import type { ProjectSummary, ScheduledTask, TaskMode } from "../../../shared/types.ts";
import { api, formatRelativeTime } from "../api/client.ts";
import type { Route } from "../components/Sidebar.tsx";

export function ScheduledPage({
  projects,
  refreshTick,
  onNavigate,
}: {
  projects: ProjectSummary[];
  refreshTick: number;
  onNavigate: (r: Route) => void;
}) {
  const [schedules, setSchedules] = useState<ScheduledTask[]>([]);
  const [showNew, setShowNew] = useState(false);
  const [project, setProject] = useState(projects[0]?.slug ?? "");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [mode, setMode] = useState<TaskMode>("normal");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!project && projects.length > 0) setProject(projects[0].slug);
  }, [projects, project]);

  const load = useCallback(async () => {
    try {
      setSchedules(await api.schedules());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load schedules");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || !title.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await api.createSchedule({
        project,
        title: title.trim(),
        body: body.trim(),
        mode,
        cron: cron.trim(),
        enabled: true,
      });
      setTitle("");
      setBody("");
      setShowNew(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create schedule");
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (s: ScheduledTask) => {
    setError(null);
    try {
      await api.updateSchedule(s.id, { enabled: !s.enabled });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update schedule");
    }
  };

  const handleRunNow = async (s: ScheduledTask) => {
    setRunningId(s.id);
    setError(null);
    try {
      const res = await api.runScheduleNow(s.id);
      await load();
      if (res.run) onNavigate({ page: "run", runId: res.run.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to trigger run");
    } finally {
      setRunningId(null);
    }
  };

  return (
    <div className="secondary-page">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-zinc-100">Scheduled Tasks</h1>
          <p className="text-sm text-zinc-400 mt-0.5">
            Recurring Normal Tasks or Goal Loops dispatched automatically on a 5-field cron schedule (local time). Runs never stack.
          </p>
        </div>
        <button
          type="button"
          disabled={projects.length === 0}
          onClick={() => setShowNew((v) => !v)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40 cursor-pointer shrink-0"
        >
          <Plus className="h-3.5 w-3.5" /> New Schedule
        </button>
      </header>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">{error}</div>
      )}

      {showNew && (
        <form onSubmit={handleCreate} className="rounded-xl border border-emerald-500/30 bg-zinc-900/60 p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Project</label>
              <select
                value={project}
                onChange={(e) => setProject(e.target.value)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
              >
                {projects.map((p) => (
                  <option key={p.slug} value={p.slug}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1">Mode</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setMode("normal")}
                  className={`rounded-lg border py-2 text-xs font-medium cursor-pointer ${
                    mode === "normal"
                      ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-200"
                      : "border-zinc-800 bg-zinc-950 text-zinc-400"
                  }`}
                >
                  Normal Task
                </button>
                <button
                  type="button"
                  onClick={() => setMode("goal")}
                  className={`rounded-lg border py-2 text-xs font-medium cursor-pointer ${
                    mode === "goal"
                      ? "border-violet-500/50 bg-violet-500/15 text-violet-200"
                      : "border-zinc-800 bg-zinc-950 text-zinc-400"
                  }`}
                >
                  Goal Loop (box-goal)
                </button>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Task Title</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Weekly dependency & security audit"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1">Instructions</label>
            <textarea
              rows={3}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Check outdated packages, run tests, and fix any low-risk security advisories…"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-200"
            />
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-zinc-400">Cron Expression (min hour dom month dow)</label>
            <div className="flex flex-wrap gap-1.5">
              {CRON_PRESETS.map((p) => (
                <button
                  key={p.cron}
                  type="button"
                  onClick={() => setCron(p.cron)}
                  className={`rounded-md border px-2 py-1 text-xs cursor-pointer ${
                    cron === p.cron
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <input
              value={cron}
              onChange={(e) => setCron(e.target.value)}
              placeholder="0 9 * * 1-5"
              className="w-48 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs font-mono text-zinc-100"
              required
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowNew(false)}
              className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !title.trim()}
              className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
            >
              {saving ? "Creating…" : "Save Schedule"}
            </button>
          </div>
        </form>
      )}

      {schedules.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 p-12 text-center space-y-2">
          <CalendarClock className="h-6 w-6 text-zinc-500 mx-auto" />
          <div className="text-sm font-medium text-zinc-200">No scheduled tasks yet</div>
          <p className="text-xs text-zinc-500 max-w-md mx-auto">
            Create a recurring schedule to automatically dispatch maintenance, audits, or nightly Goal Loops.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {schedules.map((s) => (
            <div key={s.id} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1.5 min-w-0 flex-1 max-sm:basis-full">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-mono text-zinc-400 bg-zinc-950 border border-zinc-800 px-2 py-0.5 rounded">
                    {s.projectName}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      s.mode === "goal"
                        ? "bg-violet-500/15 text-violet-300 border border-violet-500/25"
                        : "bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    {s.mode === "goal" ? <Repeat className="h-3 w-3" /> : <Zap className="h-3 w-3" />}
                    {s.mode === "goal" ? "Goal Loop" : "Normal"}
                  </span>
                  <code className="text-xs font-mono text-emerald-300 bg-emerald-500/10 px-2 py-0.5 rounded">{s.cron}</code>
                </div>

                <div className="text-base font-semibold text-zinc-100">{s.title}</div>
                {s.body && <p className="text-xs text-zinc-400 line-clamp-2">{s.body}</p>}

                <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500 pt-0.5">
                  <span>
                    Next:{" "}
                    <strong className="text-zinc-300 font-normal">
                      {s.enabled && s.nextRunAt ? new Date(s.nextRunAt).toLocaleString() : "Paused"}
                    </strong>
                  </span>
                  {s.lastRunAt && <span>Last: {formatRelativeTime(s.lastRunAt)}</span>}
                  {s.lastStatus && <span className="font-mono text-zinc-400">{s.lastStatus}</span>}
                  {s.lastRunId && (
                    <button
                      type="button"
                      onClick={() => onNavigate({ page: "run", runId: s.lastRunId! })}
                      className="inline-flex items-center gap-0.5 text-emerald-400 hover:underline cursor-pointer"
                    >
                      Last run <ArrowRight className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => handleToggle(s)}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                    s.enabled
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-zinc-800 bg-zinc-950 text-zinc-500"
                  }`}
                >
                  {s.enabled ? "On" : "Off"}
                </button>
                <button
                  type="button"
                  disabled={runningId === s.id}
                  onClick={() => handleRunNow(s)}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50 cursor-pointer"
                >
                  <Play className="h-3 w-3" /> {runningId === s.id ? "Running…" : "Run now"}
                </button>
                <button
                  type="button"
                  title="Delete schedule"
                  onClick={async () => {
                    await api.deleteSchedule(s.id);
                    await load();
                  }}
                  className="rounded-lg p-1.5 text-zinc-600 hover:text-rose-400 hover:bg-zinc-900 cursor-pointer"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
