import type { RunStage, RunStatus } from "../../../shared/types.ts";

const STAGES: Array<{ id: RunStage; label: string }> = [
  { id: "spec", label: "Spec" },
  { id: "build", label: "Build" },
  { id: "checks", label: "Checks" },
  { id: "review", label: "Review" },
  { id: "merge", label: "Merge" },
];

export function StageTrack({ stage, status, compact = false }: { stage: RunStage; status: RunStatus; compact?: boolean }) {
  const curIdx = STAGES.findIndex((s) => s.id === stage);

  return (
    <div className={`flex flex-wrap items-center ${compact ? "gap-1" : "gap-1.5"}`}>
      {STAGES.map((s, idx) => {
        const isDone = status === "done" || idx < curIdx || (status === "ready-for-review" && idx < 4);
        const isCurrent = status !== "done" && idx === curIdx;
        const isError = isCurrent && (status === "blocked" || status === "interrupted");
        const isWaiting = isCurrent && (status === "needs-input" || status === "ready-for-review");

        let pillCls = "bg-zinc-900 text-zinc-500 border-zinc-800";
        let dotCls = "bg-zinc-600";

        if (isDone) {
          pillCls = "bg-emerald-500/10 text-emerald-300 border-emerald-500/25";
          dotCls = "bg-emerald-400";
        } else if (isError) {
          pillCls = "bg-rose-500/15 text-rose-300 border-rose-500/30";
          dotCls = "bg-rose-400";
        } else if (isWaiting && status === "ready-for-review") {
          pillCls = "bg-emerald-500/15 text-emerald-200 border-emerald-400/40";
          dotCls = "bg-emerald-400";
        } else if (isWaiting) {
          pillCls = "bg-amber-500/15 text-amber-200 border-amber-500/30";
          dotCls = "bg-amber-400";
        } else if (isCurrent && status === "running") {
          pillCls = "bg-sky-500/15 text-sky-200 border-sky-400/35";
          dotCls = "bg-sky-400 animate-pulse";
        }

        return (
          <div key={s.id} className="flex items-center gap-1">
            <span
              className={`inline-flex items-center gap-1.5 rounded-md border font-medium ${pillCls} ${
                compact ? "px-1.5 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs"
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
              {s.label}
            </span>
            {idx < STAGES.length - 1 && <span className="text-zinc-700 text-xs">›</span>}
          </div>
        );
      })}
    </div>
  );
}
