import { useState } from "react";
import { CheckCircle2, XCircle, ChevronDown, ChevronRight, Terminal } from "lucide-react";
import type { CheckItemResult, CheckRunResult } from "../../../shared/types.ts";
import { api } from "../api/client.ts";

function CheckRow({ runId, item }: { runId: string; item: CheckItemResult }) {
  const [showFullLog, setShowFullLog] = useState(false);
  const [fullLog, setFullLog] = useState<string | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);

  const toggleLog = async () => {
    if (showFullLog) {
      setShowFullLog(false);
      return;
    }
    setShowFullLog(true);
    if (fullLog === null) {
      setLoadingLog(true);
      try {
        const res = await api.runLog(runId, item.logFile);
        setFullLog(res.content);
      } catch (e) {
        setFullLog(e instanceof Error ? e.message : "Failed to load log");
      } finally {
        setLoadingLog(false);
      }
    }
  };

  const secs = (item.durationMs / 1000).toFixed(1);

  return (
    <div
      className={`rounded-lg border ${
        item.passed ? "border-zinc-800/80 bg-zinc-900/50" : "border-rose-500/35 bg-rose-950/20"
      }`}
    >
      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          {item.passed ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
          ) : (
            <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
          )}
          <span className="font-medium text-sm text-zinc-100">{item.name}</span>
          <code className="hidden sm:inline truncate text-xs text-zinc-500 font-mono">{item.command}</code>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <span className={`text-xs font-mono ${item.passed ? "text-zinc-500" : "text-rose-300"}`}>
            {item.passed ? `${secs}s` : `exit ${item.exitCode} · ${secs}s`}
          </span>
          <button
            type="button"
            onClick={toggleLog}
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors cursor-pointer"
          >
            <Terminal className="h-3.5 w-3.5" />
            {showFullLog ? "Hide log" : "Full log"}
            {showFullLog ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
        </div>
      </div>

      {/* Auto-expanded concise error excerpt for failed checks — no walls of noise */}
      {!item.passed && item.excerpt && !showFullLog && (
        <div className="border-t border-rose-500/20 bg-zinc-950/80 px-3.5 py-3 rounded-b-lg">
          <div className="text-[11px] uppercase tracking-wider text-rose-400/90 font-semibold mb-1.5">
            Failure summary
          </div>
          <pre className="text-xs font-mono text-rose-200 whitespace-pre-wrap break-words leading-relaxed">
            {item.excerpt}
          </pre>
        </div>
      )}

      {/* Full raw log only when explicitly requested */}
      {showFullLog && (
        <div className="border-t border-zinc-800 bg-zinc-950 px-3.5 py-3 rounded-b-lg">
          {loadingLog ? (
            <div className="text-xs text-zinc-500">Loading full log…</div>
          ) : (
            <pre className="text-xs font-mono text-zinc-300 whitespace-pre-wrap break-words max-h-96 overflow-y-auto leading-relaxed">
              {fullLog || "(empty log)"}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export function ChecksCard({ runId, checkRun }: { runId: string; checkRun: CheckRunResult | null }) {
  if (!checkRun || checkRun.checks.length === 0) return null;
  const passed = checkRun.checks.filter((c) => c.passed).length;
  const total = checkRun.checks.length;

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-zinc-100">Named Checks</h3>
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-medium ${
              checkRun.passed
                ? "bg-emerald-500/15 text-emerald-300"
                : "bg-rose-500/15 text-rose-300"
            }`}
          >
            {passed}/{total} passed
          </span>
        </div>
        <span className="text-xs text-zinc-500">Iteration {checkRun.iteration}</span>
      </div>

      <div className="space-y-2">
        {checkRun.checks.map((c) => (
          <CheckRow key={c.name} runId={runId} item={c} />
        ))}
      </div>
    </section>
  );
}
