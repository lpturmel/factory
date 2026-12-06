import { useState } from "react";
import { CheckCircle2, XCircle, ChevronDown, ChevronRight, Terminal, ExternalLink } from "lucide-react";
import type { CiGateResult } from "../../../shared/types.ts";
import { api } from "../api/client.ts";

export function CiCard({ runId, ci }: { runId: string; ci: CiGateResult | null }) {
  const [showFullLog, setShowFullLog] = useState(false);
  const [fullLog, setFullLog] = useState<string | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);

  if (!ci) return null;

  const toggleLog = async () => {
    if (showFullLog) {
      setShowFullLog(false);
      return;
    }
    setShowFullLog(true);
    if (fullLog === null && ci.logFile) {
      setLoadingLog(true);
      try {
        const res = await api.runLog(runId, ci.logFile);
        setFullLog(res.content);
      } catch (e) {
        setFullLog(e instanceof Error ? e.message : "Failed to load log");
      } finally {
        setLoadingLog(false);
      }
    }
  };

  const secs = (ci.durationMs / 1000).toFixed(1);

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-zinc-100">GitHub CI</h3>
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-medium ${
              ci.passed ? "bg-emerald-500/15 text-emerald-300" : "bg-rose-500/15 text-rose-300"
            }`}
          >
            {ci.skipped ? "Skipped" : ci.passed ? "Passed" : "Failed"}
          </span>
        </div>
        <span className="text-xs text-zinc-500">
          {ci.headSha ? ci.headSha.slice(0, 7) + " · " : ""}
          {secs}s
        </span>
      </div>

      <div
        className={`rounded-lg border ${
          ci.passed ? "border-zinc-800/80 bg-zinc-900/50" : "border-rose-500/35 bg-rose-950/20"
        }`}
      >
        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            {ci.passed ? (
              <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
            ) : (
              <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
            )}
            <span className="text-sm text-zinc-100 truncate">{ci.summary}</span>
          </div>
          {ci.logFile && (
            <button
              type="button"
              onClick={toggleLog}
              className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors cursor-pointer shrink-0"
            >
              <Terminal className="h-3.5 w-3.5" />
              {showFullLog ? "Hide log" : "Full log"}
              {showFullLog ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            </button>
          )}
        </div>

        {ci.runs && ci.runs.length > 0 && (
          <div className="border-t border-zinc-800/70 px-3.5 py-2 flex flex-wrap gap-2">
            {ci.runs.map((r, idx) => {
              const ok = ["success", "skipped", "neutral"].includes(r.conclusion.toLowerCase());
              const badge = (
                <span
                  key={idx}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs ${
                    ok ? "bg-emerald-500/10 text-emerald-300" : "bg-rose-500/15 text-rose-300"
                  }`}
                >
                  {r.name}: {r.conclusion}
                  {r.attempt && r.attempt > 1 ? ` (attempt ${r.attempt})` : ""}
                  {r.url && <ExternalLink className="h-3 w-3" />}
                </span>
              );
              return r.url ? (
                <a key={idx} href={r.url} target="_blank" rel="noreferrer" className="hover:underline">
                  {badge}
                </a>
              ) : (
                badge
              );
            })}
          </div>
        )}

        {!ci.passed && ci.excerpt && !showFullLog && (
          <div className="border-t border-rose-500/20 bg-zinc-950/80 px-3.5 py-3 rounded-b-lg">
            <div className="text-[11px] uppercase tracking-wider text-rose-400/90 font-semibold mb-1.5">
              CI failure summary
            </div>
            <pre className="text-xs font-mono text-rose-200 whitespace-pre-wrap break-words leading-relaxed">
              {ci.excerpt}
            </pre>
          </div>
        )}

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
    </section>
  );
}
