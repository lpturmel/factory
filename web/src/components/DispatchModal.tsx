import { useState } from "react";
import { Play, X, Repeat, Zap } from "lucide-react";
import type { DispatchMergeOverride, TaskMode, TaskRecord } from "../../../shared/types.ts";

export function DispatchModal({
  task,
  onClose,
  onConfirm,
}: {
  task: TaskRecord;
  onClose: () => void;
  onConfirm: (opts: { mode: TaskMode; mergeOverride: DispatchMergeOverride }) => Promise<void>;
}) {
  const [mode, setMode] = useState<TaskMode>(task.mode);
  const [mergeOverride, setMergeOverride] = useState<DispatchMergeOverride>("auto");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm({ mode, mergeOverride });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Dispatch failed");
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-5 space-y-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-xs uppercase tracking-wider text-zinc-500 font-semibold">Dispatch Run</div>
            <h2 className="text-base font-semibold text-zinc-100 mt-0.5">{task.title}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-2">
          <div className="text-xs font-medium text-zinc-400">Execution Mode</div>
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setMode("normal")}
              className={`text-left rounded-xl border p-3 transition-colors cursor-pointer ${
                mode === "normal"
                  ? "border-emerald-500/50 bg-emerald-500/10"
                  : "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
              }`}
            >
              <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
                <Zap className="h-4 w-4 text-emerald-400" /> Normal Task
              </div>
              <p className="text-xs text-zinc-400 mt-1">
                Spec → Build → Checks → Higher-model Review for straightforward changes.
              </p>
            </button>

            <button
              type="button"
              onClick={() => setMode("goal")}
              className={`text-left rounded-xl border p-3 transition-colors cursor-pointer ${
                mode === "goal"
                  ? "border-violet-500/50 bg-violet-500/10"
                  : "border-zinc-800 bg-zinc-900/50 hover:border-zinc-700"
              }`}
            >
              <div className="flex items-center gap-1.5 text-sm font-semibold text-zinc-100">
                <Repeat className="h-4 w-4 text-violet-400" /> Goal Loop
              </div>
              <p className="text-xs text-zinc-400 mt-1">
                Starts with <code className="text-violet-300">box-goal</code> to define a strict per-goal Definition of Done (Playwright/screenshots for UI, CI checks, tests) and loops until every item passes.
              </p>
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <div className="text-xs font-medium text-zinc-400">Merge Gate</div>
          <div className="grid grid-cols-3 gap-2">
            {[
              { id: "auto", label: "Let spec decide", desc: "Auto-merge small, ask on large" },
              { id: "force-human-review", label: "Always review", desc: "Always prompt me first" },
              { id: "force-auto-merge", label: "Auto-merge", desc: "Merge once review passes" },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setMergeOverride(opt.id as DispatchMergeOverride)}
                className={`text-left rounded-lg border px-2.5 py-2 transition-colors cursor-pointer ${
                  mergeOverride === opt.id
                    ? "border-emerald-500/50 bg-emerald-500/10 text-zinc-100"
                    : "border-zinc-800 bg-zinc-900/40 text-zinc-400 hover:border-zinc-700"
                }`}
              >
                <div className="text-xs font-semibold">{opt.label}</div>
                <div className="text-[11px] text-zinc-500 mt-0.5">{opt.desc}</div>
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{error}</div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-900 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={handleSubmit}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
          >
            <Play className="h-3.5 w-3.5" />
            {submitting ? "Starting…" : "Start Run"}
          </button>
        </div>
      </div>
    </div>
  );
}
