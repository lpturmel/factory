import { useState } from "react";
import { ChevronDown, ChevronRight, FileCode2, ExternalLink } from "lucide-react";
import type { DiffSummary } from "../../../shared/types.ts";
import { api } from "../api/client.ts";

interface FileDiffChunk {
  file: string;
  lines: string[];
}

function splitDiffByFile(rawDiff: string): FileDiffChunk[] {
  const chunks: FileDiffChunk[] = [];
  const parts = rawDiff.split(/^diff --git /m).filter((p) => p.trim());
  for (const part of parts) {
    const lines = part.split(/\r?\n/);
    const header = lines[0] ?? "";
    const m = /b\/(.+)$/.exec(header);
    const file = m ? m[1] : header;
    chunks.push({ file, lines: lines.slice(1) });
  }
  return chunks;
}

export function DiffViewer({
  runId,
  whatChanged,
  diffSummary,
  prUrl,
}: {
  runId: string;
  whatChanged: string[];
  diffSummary: DiffSummary | null;
  prUrl: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rawDiff, setRawDiff] = useState<string | null>(null);

  const toggleDiff = async () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (rawDiff === null) {
      setLoading(true);
      try {
        const res = await api.runDiff(runId);
        setRawDiff(res.diff);
      } catch {
        setRawDiff("");
      } finally {
        setLoading(false);
      }
    }
  };

  if (!whatChanged.length && !diffSummary && !prUrl) return null;
  const chunks = rawDiff ? splitDiffByFile(rawDiff) : [];

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <FileCode2 className="h-4 w-4 text-zinc-400" />
          <h3 className="text-sm font-semibold text-zinc-100">What Changed</h3>
          {diffSummary && (
            <span className="text-xs font-mono text-zinc-400">
              {diffSummary.filesChanged} file{diffSummary.filesChanged === 1 ? "" : "s"} ·{" "}
              <span className="text-emerald-400">+{diffSummary.additions}</span>{" "}
              <span className="text-rose-400">-{diffSummary.deletions}</span>
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {prUrl && (
            <a
              href={prUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800/80 px-2.5 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-700 transition-colors"
            >
              Open PR on GitHub
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
          {diffSummary && diffSummary.filesChanged > 0 && (
            <button
              type="button"
              onClick={toggleDiff}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors cursor-pointer"
            >
              {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              {expanded ? "Hide inline diff" : "Inspect inline diff"}
            </button>
          )}
        </div>
      </div>

      {whatChanged.length > 0 && (
        <ul className="space-y-1 text-sm text-zinc-300 list-disc pl-5">
          {whatChanged.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
      )}

      {diffSummary && diffSummary.files.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1 max-h-80 overflow-auto">
          {diffSummary.files.map((f) => (
            <div
              key={f.path}
              className="flex items-center justify-between gap-2 rounded-md border border-zinc-800/80 bg-zinc-950/60 px-2.5 py-1.5 text-xs font-mono"
            >
              <span className="text-zinc-300">{f.path}</span>
              <span className="shrink-0">
                <span className="text-emerald-400">+{f.additions}</span>{" "}
                <span className="text-rose-400">-{f.deletions}</span>
              </span>
            </div>
          ))}
        </div>
      )}

      {expanded && (
        <div className="space-y-3 pt-2 border-t border-zinc-800">
          {rawDiff && /\[diff truncated at \d+ chars\]$/.test(rawDiff) && (
            <p className="text-sm text-amber-300">
              This preview covers only part of the diff.{" "}
              {prUrl && (
                <a className="underline" href={prUrl} target="_blank" rel="noreferrer">
                  View the full pull request
                </a>
              )}
            </p>
          )}
          {loading ? (
            <div className="text-xs text-zinc-500">Loading diff…</div>
          ) : chunks.length === 0 ? (
            <div className="text-xs text-zinc-500">No diff available (branch may already be merged & cleaned up).</div>
          ) : (
            chunks.map((chunk, index) => (
              <details
                key={chunk.file}
                open={index === 0}
                className="rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden"
              >
                <summary className="bg-zinc-900 border-b border-zinc-800 font-mono text-zinc-300">{chunk.file}</summary>
                <div className="overflow-x-auto max-h-[420px] overflow-y-auto text-xs font-mono leading-5">
                  {chunk.lines.map((line, i) => {
                    let cls = "text-zinc-400 px-3";
                    if (line.startsWith("+") && !line.startsWith("+++")) {
                      cls = "bg-emerald-500/10 text-emerald-200 px-3";
                    } else if (line.startsWith("-") && !line.startsWith("---")) {
                      cls = "bg-rose-500/10 text-rose-200 px-3";
                    } else if (line.startsWith("@@")) {
                      cls = "bg-sky-500/10 text-sky-300 px-3 py-0.5";
                    }
                    return (
                      <div key={i} className={`whitespace-pre ${cls}`}>
                        {line || " "}
                      </div>
                    );
                  })}
                </div>
              </details>
            ))
          )}
        </div>
      )}
    </section>
  );
}
