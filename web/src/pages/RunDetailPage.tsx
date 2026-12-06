import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  XCircle,
  GitMerge,
  MessageSquare,
  RotateCcw,
  Square,
  ExternalLink,
  AlertTriangle,
  HelpCircle,
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import type { RunDetail, RunEventRecord } from "../../../shared/types.ts";
import { api, formatElapsed } from "../api/client.ts";
import { StageTrack } from "../components/StageTrack.tsx";
import { ChecksCard } from "../components/ChecksCard.tsx";
import { VisualGallery } from "../components/VisualGallery.tsx";
import { DiffViewer } from "../components/DiffViewer.tsx";
import type { Route } from "../components/Sidebar.tsx";

export function RunDetailPage({
  runId,
  onNavigate,
  refreshTick,
}: {
  runId: string;
  onNavigate: (r: Route) => void;
  refreshTick: number;
}) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [events, setEvents] = useState<RunEventRecord[]>([]);
  const [drawerTab, setDrawerTab] = useState<"none" | "spec" | "iterations" | "transcript">("none");

  // Interactive forms
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState("");
  const [showChangesBox, setShowChangesBox] = useState(false);
  const [guidance, setGuidance] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const detail = await api.runDetail(runId);
      setRun(detail);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load run");
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  useEffect(() => {
    if (drawerTab === "transcript") {
      api.runEvents(runId).then(setEvents).catch(() => {});
    }
  }, [drawerTab, runId, refreshTick]);

  if (!run) {
    return <div className="p-6 text-sm text-zinc-500">{error ?? "Loading run…"}</div>;
  }

  const doAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const submitAnswers = () => {
    const formatted = run.questions
      .map((q, idx) => `${idx + 1}. ${q.question}\nAnswer: ${answers[q.id]?.trim() || "(use sensible default)"}`)
      .join("\n\n");
    void doAction(() => api.answerQuestions(run.id, formatted));
  };

  return (
    <div className="max-w-5xl mx-auto p-6 space-y-5">
      {/* Top breadcrumb + title */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => onNavigate({ page: "project", slug: run.project })}
            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-100 cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> {run.projectName}
          </button>
          <div className="flex items-center gap-2 text-xs font-mono text-zinc-500">
            <span>{run.branch}</span>
            <span>·</span>
            <span>{formatElapsed(run.startedAt, run.finishedAt)}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-xl font-semibold tracking-tight text-zinc-100">{run.taskTitle}</h1>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  run.mode === "goal"
                    ? "bg-violet-500/15 text-violet-300 border border-violet-500/25"
                    : "bg-zinc-800 text-zinc-300"
                }`}
              >
                {run.mode === "goal" ? `Goal Loop · iter ${run.iteration}/${run.maxIterations}` : `Normal · iter ${run.iteration}/${run.maxIterations}`}
              </span>
            </div>
          </div>

          {run.status === "running" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => doAction(() => api.cancelRun(run.id))}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-950/60 cursor-pointer"
            >
              <Square className="h-3 w-3" /> Cancel Run
            </button>
          )}
        </div>

        <StageTrack stage={run.stage} status={run.status} />
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/35 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">{error}</div>
      )}

      {/* ==================== OUTCOME BANNER (SIGNAL FIRST) ==================== */}

      {/* GREEN: Everything passed — asking for review ONLY because of scope */}
      {run.status === "ready-for-review" && (
        <div className="rounded-2xl border border-emerald-500/40 bg-emerald-950/20 p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5 max-w-2xl">
              <div className="inline-flex items-center gap-2 text-emerald-300 font-semibold text-sm">
                <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                Everything passed — waiting for your review because of scope
              </div>
              <p className="text-sm text-zinc-200">
                {run.scopeReason || "All named checks and the independent higher-model review passed. Review the changes below to merge."}
                {run.downgradedByReviewer && (
                  <span className="ml-2 inline-block rounded bg-amber-500/15 text-amber-300 text-[11px] px-1.5 py-0.5 font-medium">
                    Downgraded from auto-merge by Reviewer
                  </span>
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {run.prUrl && (
                <a
                  href={run.prUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800"
                >
                  Open PR #{run.prNumber} <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
              <button
                type="button"
                onClick={() => setShowChangesBox((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 cursor-pointer"
              >
                <MessageSquare className="h-3.5 w-3.5" /> Request Changes
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => doAction(() => api.approveRun(run.id))}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
              >
                <GitMerge className="h-3.5 w-3.5" />
                {busy ? "Merging…" : "Approve & Merge"}
              </button>
            </div>
          </div>

          {showChangesBox && (
            <div className="pt-3 border-t border-emerald-500/20 flex gap-2">
              <input
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                placeholder="Tell the Builder what to adjust before re-running checks & review…"
                className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
              />
              <button
                type="button"
                disabled={busy || !feedback.trim()}
                onClick={() =>
                  doAction(async () => {
                    await api.requestChanges(run.id, feedback);
                    setFeedback("");
                    setShowChangesBox(false);
                  })
                }
                className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50 cursor-pointer"
              >
                Send to Builder
              </button>
            </div>
          )}
        </div>
      )}

      {/* AMBER: Spec Writer Questions */}
      {run.status === "needs-input" && run.questions.length > 0 && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-950/20 p-5 space-y-4">
          <div className="flex items-center gap-2 text-amber-300 font-semibold text-sm">
            <HelpCircle className="h-5 w-5 text-amber-400" />
            Spec Writer needs quick clarification before building
          </div>
          <div className="space-y-4">
            {run.questions.map((q, idx) => (
              <div key={q.id} className="space-y-2">
                <div className="text-sm font-medium text-zinc-100">
                  {idx + 1}. {q.question}
                </div>
                {q.options.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {q.options.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt }))}
                        className={`rounded-lg border px-3 py-1.5 text-xs cursor-pointer transition-colors ${
                          answers[q.id] === opt
                            ? "border-amber-400 bg-amber-500/20 text-amber-100 font-medium"
                            : "border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700"
                        }`}
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                )}
                <input
                  value={answers[q.id] ?? ""}
                  onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                  placeholder="Or type a custom answer…"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100"
                />
              </div>
            ))}
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              disabled={busy}
              onClick={submitAnswers}
              className="rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 cursor-pointer"
            >
              Submit Answers & Continue
            </button>
          </div>
        </div>
      )}

      {/* RED/AMBER: Blocked or Interrupted */}
      {(run.status === "blocked" || run.status === "interrupted") && (
        <div className="rounded-2xl border border-rose-500/40 bg-rose-950/20 p-5 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-rose-300 font-semibold text-sm">
                <AlertTriangle className="h-5 w-5 text-rose-400" />
                {run.status === "interrupted" ? "Run interrupted by restart" : "Run paused — needs attention"}
              </div>
              {run.blockerReason && <p className="text-sm text-rose-100/90">{run.blockerReason}</p>}
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => doAction(() => api.cancelRun(run.id))}
              className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-100 cursor-pointer"
            >
              Cancel
            </button>
          </div>
          <div className="flex gap-2">
            <input
              value={guidance}
              onChange={(e) => setGuidance(e.target.value)}
              placeholder="Optional guidance for the Builder before resuming…"
              className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                doAction(async () => {
                  await api.resumeRun(run.id, guidance);
                  setGuidance("");
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Resume
            </button>
          </div>
        </div>
      )}

      {/* SKY: Running live status strip */}
      {run.status === "running" && run.currentActivity && (
        <div className="rounded-xl border border-sky-500/30 bg-sky-950/20 px-4 py-3 flex items-center gap-2.5 text-sm text-sky-200">
          <span className="h-2 w-2 rounded-full bg-sky-400 animate-pulse shrink-0" />
          <span className="truncate">{run.currentActivity}</span>
        </div>
      )}

      {/* EMERALD: Completed */}
      {run.status === "done" && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/15 px-4 py-3 flex items-center justify-between gap-3 text-sm text-emerald-200">
          <span className="inline-flex items-center gap-2 font-medium">
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            Completed & {run.mergedVia === "auto-merged" ? "auto-merged" : "merged after your approval"}
          </span>
          {run.prUrl && (
            <a
              href={run.prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs text-emerald-300 hover:underline"
            >
              PR #{run.prNumber} <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      )}

      {/* ==================== STRUCTURED SIGNAL CARDS ==================== */}

      {/* 1. Named Checks (auto-expanded distilled failure excerpts, raw logs collapsed) */}
      <ChecksCard runId={run.id} checkRun={run.latestChecks} />

      {/* 2. Per-Goal Definition of Done (boxed by box-goal skill before Review completes) */}
      {run.mode === "goal" && run.definitionOfDone.length > 0 && !run.latestReview && (
        <section className="rounded-xl border border-violet-500/30 bg-violet-950/15 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-violet-200">Goal Definition of Done (box-goal)</h3>
              <span className="rounded-full bg-violet-500/20 text-violet-300 px-2 py-0.5 text-xs font-medium">
                {run.definitionOfDone.length} checks locked
              </span>
            </div>
            <span className="text-xs text-zinc-500">Runs until all pass</span>
          </div>
          <div className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800/80 bg-zinc-950/60">
            {run.definitionOfDone.map((item, i) => (
              <div key={i} className="px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-zinc-200">
                <span className="h-3.5 w-3.5 rounded-full border border-violet-400/50 shrink-0 mt-0.5" />
                <span>{item}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 3. Review / Goal Loop Checklist */}
      {run.latestReview && (
        <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-zinc-100">
                {run.mode === "goal" ? "Goal Definition of Done (box-goal)" : "Independent Review"}
              </h3>
              <span
                className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                  run.latestReview.verdict === "PASS"
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "bg-rose-500/15 text-rose-300"
                }`}
              >
                {run.latestReview.verdict}
              </span>
            </div>
            <span className="text-xs font-mono text-zinc-500">
              {run.runners.review.harness}/{run.runners.review.model}
            </span>
          </div>

          <p className="text-sm text-zinc-300">{run.latestReview.summary}</p>

          {run.latestReview.findings.length > 0 && (
            <div className="divide-y divide-zinc-800/70 rounded-lg border border-zinc-800/80 bg-zinc-950/60">
              {run.latestReview.findings.map((f, i) => (
                <div key={i} className="px-3.5 py-2.5 flex items-start gap-2.5">
                  {f.passed ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
                  )}
                  <div className="text-xs space-y-0.5 min-w-0">
                    <div className={f.passed ? "text-zinc-200 font-medium" : "text-rose-200 font-medium"}>{f.item}</div>
                    {f.finding && <div className="text-zinc-400">{f.finding}</div>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 3. Visual Checks Gallery (for Visual / UI apps — same shots embedded in PR) */}
      <VisualGallery screenshots={run.screenshots} />

      {/* 4. What Changed + Inline Expandable Diff Viewer */}
      <DiffViewer runId={run.id} whatChanged={run.whatChanged} diffSummary={run.diffSummary} prUrl={run.prUrl} />

      {/* 5. Progressive Disclosure Tabs (Spec | Iterations | Raw Transcript) */}
      <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/25 overflow-hidden">
        <div className="flex items-center gap-1 px-3 py-2 border-b border-zinc-800/80 bg-zinc-950/60">
          {(
            [
              ["spec", "Spec"],
              ["iterations", `Timeline (${run.timeline.length})`],
              ["transcript", "Raw Transcript"],
            ] as const
          ).map(([id, label]) => {
            const active = drawerTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setDrawerTab(active ? "none" : id)}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                  active ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {active ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                {label}
              </button>
            );
          })}
        </div>

        {drawerTab === "spec" && (
          <div className="p-4 max-h-[460px] overflow-y-auto">
            <pre className="text-xs font-mono text-zinc-300 whitespace-pre-wrap leading-relaxed">
              {run.specText || "(Spec not written yet.)"}
            </pre>
          </div>
        )}

        {drawerTab === "iterations" && (
          <div className="p-4 space-y-1.5 max-h-[400px] overflow-y-auto">
            {run.timeline.map((t, i) => (
              <div key={i} className="flex items-start gap-2.5 text-xs font-mono">
                <span className="text-zinc-600 shrink-0">{new Date(t.at).toLocaleTimeString()}</span>
                <span className="text-zinc-400 uppercase w-14 shrink-0">{t.stage}</span>
                <span className="text-zinc-200">{t.message}</span>
              </div>
            ))}
          </div>
        )}

        {drawerTab === "transcript" && (
          <div className="p-4 space-y-1 max-h-[460px] overflow-y-auto font-mono text-xs">
            {events.length === 0 ? (
              <div className="text-zinc-500">No transcript events yet.</div>
            ) : (
              events.map((ev) => (
                <div key={ev.seq} className="flex gap-2">
                  <span className="text-zinc-600 shrink-0">{ev.stage}</span>
                  <span
                    className={
                      ev.kind === "error"
                        ? "text-rose-300"
                        : ev.kind === "tool"
                          ? "text-sky-300"
                          : ev.kind === "check"
                            ? "text-emerald-300"
                            : "text-zinc-400"
                    }
                  >
                    {ev.text}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </section>
    </div>
  );
}
