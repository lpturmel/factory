import { useState } from "react";
import {
  CheckCircle2,
  AlertTriangle,
  Activity,
  GitMerge,
  ArrowRight,
  Plus,
  RotateCcw,
  Camera,
  ExternalLink,
} from "lucide-react";
import type { OverviewResponse, RunSummary } from "../../../shared/types.ts";
import { api, formatElapsed, formatRelativeTime } from "../api/client.ts";
import { StageTrack } from "../components/StageTrack.tsx";
import type { Route } from "../components/Sidebar.tsx";

export function OverviewPage({
  overview,
  onNavigate,
  onRefresh,
}: {
  overview: OverviewResponse;
  onNavigate: (r: Route) => void;
  onRefresh: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const quickApprove = async (e: React.MouseEvent, run: RunSummary) => {
    e.stopPropagation();
    setBusyId(run.id);
    setError(null);
    try {
      await api.approveRun(run.id);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to approve & merge");
    } finally {
      setBusyId(null);
    }
  };

  const quickResume = async (e: React.MouseEvent, run: RunSummary) => {
    e.stopPropagation();
    setBusyId(run.id);
    setError(null);
    try {
      await api.resumeRun(run.id);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to resume");
    } finally {
      setBusyId(null);
    }
  };

  const isEmpty =
    overview.readyForReview.length === 0 &&
    overview.needsAttention.length === 0 &&
    overview.running.length === 0 &&
    overview.recentlyCompleted.length === 0;

  return (
    <div className="max-w-5xl mx-auto p-6 space-y-8">
      <header className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-zinc-100">Overview</h1>
          <p className="text-sm text-zinc-400 mt-0.5">
            Everything that passed and needs your review, anything blocked, and live runs across your projects.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate({ page: "onboard" })}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" /> Add Project
        </button>
      </header>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">{error}</div>
      )}

      {/* 1. READY FOR YOUR REVIEW (GREEN — PASSED, WAITING SOLELY FOR SCOPE) */}
      {overview.readyForReview.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-emerald-300 uppercase tracking-wider">
              Ready for Your Review ({overview.readyForReview.length})
            </h2>
            <span className="text-xs text-zinc-500">— all checks & review passed; paused only because of scope</span>
          </div>

          <div className="space-y-3">
            {overview.readyForReview.map((run) => (
              <div
                key={run.id}
                onClick={() => onNavigate({ page: "run", runId: run.id })}
                className="rounded-xl border border-emerald-500/35 bg-emerald-950/15 hover:bg-emerald-950/25 p-4 transition-colors cursor-pointer space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-mono text-zinc-400 bg-zinc-900 border border-zinc-800 px-2 py-0.5 rounded">
                        {run.projectName}
                      </span>
                      <span className="text-xs font-medium text-emerald-300 bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 rounded-full">
                        All passed · Scope review
                      </span>
                      <span className="text-xs text-zinc-500">
                        {run.mode === "goal" ? `Goal Loop (${run.checklistPassed}/${run.checklistTotal})` : "Normal Task"}
                      </span>
                    </div>
                    <h3 className="text-base font-semibold text-zinc-100">{run.taskTitle}</h3>
                    {run.scopeReason && (
                      <p className="text-sm text-emerald-200/90">
                        <span className="text-emerald-400 font-medium">Why it asks for you:</span> {run.scopeReason}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {run.prUrl && (
                      <a
                        href={run.prUrl}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                      >
                        PR #{run.prNumber} <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                    <button
                      type="button"
                      disabled={busyId === run.id}
                      onClick={(e) => quickApprove(e, run)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      {busyId === run.id ? "Merging…" : "Approve & Merge"}
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-emerald-500/15 text-xs text-zinc-400">
                  <div className="flex items-center gap-4">
                    {run.checksTotal > 0 && (
                      <span className="text-emerald-300 font-medium">
                        ✓ {run.checksPassed}/{run.checksTotal} checks
                      </span>
                    )}
                    {run.diffSummary && (
                      <span className="font-mono">
                        {run.diffSummary.filesChanged} files{" "}
                        <span className="text-emerald-400">+{run.diffSummary.additions}</span>{" "}
                        <span className="text-rose-400">-{run.diffSummary.deletions}</span>
                      </span>
                    )}
                    {run.screenshots.length > 0 && (
                      <span className="inline-flex items-center gap-1 text-zinc-300">
                        <Camera className="h-3.5 w-3.5 text-emerald-400" />
                        {run.screenshots.length} visual check{run.screenshots.length === 1 ? "" : "s"}
                      </span>
                    )}
                  </div>
                  <span className="inline-flex items-center gap-1 text-emerald-300 font-medium">
                    Inspect diff & screenshots <ArrowRight className="h-3.5 w-3.5" />
                  </span>
                </div>

                {/* Mini visual check thumbnails right on the Overview review card */}
                {run.screenshots.length > 0 && (
                  <div className="flex items-center gap-2 overflow-x-auto pt-1">
                    {run.screenshots.slice(0, 4).map((shot) => (
                      <img
                        key={shot.id}
                        src={shot.url}
                        alt={shot.label}
                        className="h-16 w-28 object-cover object-top rounded-md border border-emerald-500/25 bg-zinc-950 shrink-0"
                      />
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 2. NEEDS INPUT / BLOCKED / INTERRUPTED */}
      {overview.needsAttention.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-400" />
            <h2 className="text-sm font-semibold text-amber-300 uppercase tracking-wider">
              Needs Input or Blocked ({overview.needsAttention.length})
            </h2>
          </div>

          <div className="space-y-2.5">
            {overview.needsAttention.map((run) => (
              <div
                key={run.id}
                onClick={() => onNavigate({ page: "run", runId: run.id })}
                className="rounded-xl border border-amber-500/30 bg-amber-950/15 hover:bg-amber-950/25 p-4 transition-colors cursor-pointer flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono text-zinc-400 bg-zinc-900 border border-zinc-800 px-2 py-0.5 rounded">
                      {run.projectName}
                    </span>
                    <span className="text-xs font-medium uppercase tracking-wide text-amber-300 bg-amber-500/15 px-2 py-0.5 rounded-full">
                      {run.status === "needs-input"
                        ? "Spec Questions"
                        : run.status === "interrupted"
                          ? "Interrupted"
                          : "Blocked"}
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-zinc-100">{run.taskTitle}</div>
                  {run.blockerReason && <div className="text-xs text-amber-200/85">{run.blockerReason}</div>}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {run.status === "interrupted" && (
                    <button
                      type="button"
                      disabled={busyId === run.id}
                      onClick={(e) => quickResume(e, run)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 cursor-pointer"
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> Resume
                    </button>
                  )}
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-zinc-300">
                    Open <ArrowRight className="h-3.5 w-3.5" />
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 3. RUNNING NOW */}
      {overview.running.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-sky-300 uppercase tracking-wider">
              Running Now ({overview.running.length})
            </h2>
          </div>

          <div className="space-y-2.5">
            {overview.running.map((run) => (
              <div
                key={run.id}
                onClick={() => onNavigate({ page: "run", runId: run.id })}
                className="rounded-xl border border-zinc-800 bg-zinc-900/50 hover:border-zinc-700 p-4 transition-colors cursor-pointer space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-xs font-mono text-zinc-400 bg-zinc-950 border border-zinc-800 px-2 py-0.5 rounded">
                      {run.projectName}
                    </span>
                    <span className="text-sm font-semibold text-zinc-100 truncate">{run.taskTitle}</span>
                    <span
                      className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
                        run.mode === "goal"
                          ? "bg-violet-500/15 text-violet-300"
                          : "bg-zinc-800 text-zinc-400"
                      }`}
                    >
                      {run.mode === "goal" ? `Goal ${run.iteration}/${run.maxIterations}` : "Normal"}
                    </span>
                  </div>
                  <span className="text-xs font-mono text-zinc-500">{formatElapsed(run.startedAt)}</span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <StageTrack stage={run.stage} status={run.status} compact />
                  {run.currentActivity && (
                    <span className="text-xs text-zinc-400 truncate max-w-md">{run.currentActivity}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 4. RECENTLY COMPLETED */}
      {overview.recentlyCompleted.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">Recently Completed</h2>
          <div className="rounded-xl border border-zinc-800/80 divide-y divide-zinc-800/80 bg-zinc-900/30">
            {overview.recentlyCompleted.map((run) => (
              <div
                key={run.id}
                onClick={() => onNavigate({ page: "run", runId: run.id })}
                className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-zinc-900/70 transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                  <span className="text-xs font-mono text-zinc-500">{run.projectName}</span>
                  <span className="text-sm text-zinc-200 truncate">{run.taskTitle}</span>
                </div>
                <div className="flex items-center gap-3 shrink-0 text-xs">
                  <span className="rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 px-2 py-0.5">
                    {run.mergedVia === "auto-merged" ? "Auto-merged" : "Approved"}
                  </span>
                  <span className="text-zinc-500">{formatRelativeTime(run.finishedAt ?? run.updatedAt)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {isEmpty && (
        <div className="rounded-2xl border border-dashed border-zinc-800 p-12 text-center space-y-3">
          <div className="text-base font-medium text-zinc-200">
            {overview.projects.length === 0 ? "No projects onboarded yet" : "All clear — no active runs"}
          </div>
          <p className="text-sm text-zinc-400 max-w-md mx-auto">
            {overview.projects.length === 0
              ? "Add a local git repository or paste a GitHub repo to choose local markdown or synced GitHub Issues and start dispatching tasks."
              : "Pick a project from the sidebar to write a task, brainstorm with Ask Agent, or dispatch a Goal Loop."}
          </p>
          {overview.projects.length === 0 && (
            <button
              type="button"
              onClick={() => onNavigate({ page: "onboard" })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 cursor-pointer mt-2"
            >
              <Plus className="h-4 w-4" /> Onboard Your First Project
            </button>
          )}
        </div>
      )}
    </div>
  );
}
