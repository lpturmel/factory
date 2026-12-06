import { useCallback, useEffect, useRef, useState } from "react";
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
  Circle,
  Clock,
  Activity,
} from "lucide-react";
import type { RunDetail, RunEventRecord } from "../../../shared/types.ts";
import { api, formatElapsed } from "../api/client.ts";
import { progress, stageLabel, stages } from "../runProgress.ts";
import { ProjectMark } from "../components/Sidebar.tsx";

import { ChecksCard } from "../components/ChecksCard.tsx";
import { CiCard } from "../components/CiCard.tsx";
import { VisualGallery } from "../components/VisualGallery.tsx";
import { DiffViewer } from "../components/DiffViewer.tsx";
import type { Route } from "../components/Sidebar.tsx";

function Status({ label }: { label: string }) {
  const [Icon, tone] = ["Merged", "Passed"].includes(label)
    ? ([CheckCircle2, "green"] as const)
    : ["Failed", "Blocked"].includes(label)
      ? ([XCircle, "red"] as const)
      : label === "Running"
        ? ([Activity, "blue"] as const)
        : ["Input", "Approval", "Paused"].includes(label)
          ? ([Clock, "amber"] as const)
          : ([Circle, "muted"] as const);
  return (
    <span className={"status " + tone}>
      <Icon />
      <em>{label}</em>
    </span>
  );
}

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
  const [tab, setTab] = useState<"Evidence" | "Changes" | "Spec" | "Transcript">("Evidence");
  const [selected, setSelected] = useState<number | null>(null);
  const [eventError, setEventError] = useState("");

  // Interactive forms
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState("");
  const [showChangesBox, setShowChangesBox] = useState(false);
  const [guidance, setGuidance] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const request = useRef(0);
  const load = useCallback(async () => {
    const ticket = ++request.current;
    try {
      const detail = await api.runDetail(runId);
      if (ticket === request.current) setRun(detail);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load run");
    }
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  useEffect(() => {
    if (tab === "Transcript") {
      let active = true;
      api
        .runEvents(runId)
        .then((data) => {
          if (active) setEvents(data);
        })
        .catch((e) => {
          if (active) setEventError(String(e));
        });
      return () => {
        active = false;
      };
    }
  }, [tab, runId, refreshTick]);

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

  const iteration = selected ?? run.iteration;
  const { record, states, current } = progress(run, iteration);
  const review = record?.review;
  const findings: { item: string; passed: boolean | null; finding: string }[] = [...(review?.findings ?? [])];
  if (findings.length < run.definitionOfDone.length) {
    const missing = run.definitionOfDone.filter((item) => !findings.some((f) => f.item === item));
    for (const item of missing) findings.push({ item, passed: null, finding: "" });
  }
  const scoped = events.some((e) => e.iteration != null);
  const transcript = scoped ? events.filter((e) => e.iteration === iteration || e.iteration == null) : events;
  const count = findings.filter((f) => f.passed).length;
  const attempts = Array.from({ length: run.iteration }, (_, j) => run.iteration - j);
  const focus = current ? stages.indexOf(run.stage) : states.indexOf("Failed");
  const ready = current && run.status === "ready-for-review";
  const title = !current
    ? "Iteration " + iteration + " · Historical results"
    : {
        "ready-for-review": "Waiting for merge approval",
        "needs-input": "Spec needs your input",
        running: stageLabel(run.stage) + " in progress",
        queued: "Queued",
        blocked: "Run blocked",
        interrupted: "Run interrupted",
        cancelled: "Run cancelled",
        done: "Merged",
      }[run.status];
  const agents = (
    <div className="panel">
      {(["spec", "build", "review"] as const).map((role) => {
        const runner = run.runners?.[role];
        return (
          <div className="item line" key={role}>
            <small className="capitalize">{role}</small>
            <div className="text-right">
              {runner
                ? { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" }[runner.harness]
                : "Unavailable"}
              {runner && (
                <small className="block">
                  {runner.model} · {runner.effort} reasoning
                </small>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
  const choose = (n: number) => {
    setSelected(n === run.iteration ? null : n);
    setTab("Evidence");
  };
  const history = attempts.map((n) => {
    const { states, record } = progress(run, n);
    const result = states.includes("Failed")
      ? "Failed"
      : record?.review?.verdict === "PASS" && record?.ci?.passed !== false
        ? "Passed"
        : n === run.iteration
          ? states[stages.indexOf(run.stage)]
          : "Incomplete";
    return {
      n,
      result,
      summary:
        record?.ci?.passed === false
          ? "GitHub CI failed: " + record.ci.summary
          : (record?.review?.summary ??
            (record?.checks?.passed === false
              ? "Named checks failed"
              : (record?.buildSummary ?? (n === run.iteration ? run.currentActivity : "")))),
    };
  });
  return (
    <div id="task">
      <button className="crumb" onClick={() => onNavigate({ page: "overview" })}>
        <ArrowLeft />
        Overview
      </button>
      <div className="line task-title">
        <h1>{run.taskTitle}</h1>
        {current && run.status === "running" && (
          <button className="btn text-rose-300" disabled={busy} onClick={() => doAction(() => api.cancelRun(run.id))}>
            <Square />
            Cancel run
          </button>
        )}
        {ready && (
          <div className="actions">
            <button className="btn" onClick={() => setShowChangesBox((v) => !v)}>
              <MessageSquare />
              Request changes
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => {
                if (window.confirm("Approve and merge “" + run.taskTitle + "”?"))
                  void doAction(() => api.approveRun(run.id));
              }}
            >
              <GitMerge />
              {busy ? "Working…" : "Approve & merge"}
            </button>
          </div>
        )}
      </div>
      <div className="meta">
        <button onClick={() => onNavigate({ page: "project", slug: run.project })}>
          <ProjectMark slug={run.project} />
          {run.projectName}
        </button>
        <span>
          {run.mode === "goal" ? "Goal loop" : "Normal task"} · Iteration {iteration} of {run.maxIterations}
        </span>
        <span className="branch">{run.branch}</span>
        {run.costUsd != null && <span>${run.costUsd.toFixed(2)} reported</span>}
        {run.prUrl && (
          <a href={run.prUrl} target="_blank" rel="noreferrer">
            PR #{run.prNumber} <ExternalLink size={14} />
          </a>
        )}
      </div>
      <div className="state">
        <strong>{title}</strong>
        <small>
          {current
            ? "Step " + (focus + 1) + " of " + stages.length + " · " + formatElapsed(run.startedAt, run.finishedAt)
            : "Latest iteration " + run.iteration}
        </small>
      </div>
      <div className="steps">
        {states.map((state, j) => (
          <button
            key={j}
            aria-current={focus === j ? "step" : undefined}
            onClick={() => {
              setTab((["Spec", "Changes", "Evidence", "Evidence", "Evidence", "Transcript"] as const)[j]);
              requestAnimationFrame(() =>
                document
                  .getElementById(j === 2 ? "checks" : j === 4 ? "ci" : "inspection")
                  ?.scrollIntoView({ block: "nearest" }),
              );
            }}
          >
            <span>
              <b>0{j + 1}</b>
              {stageLabel(stages[j])}
            </span>
            <Status label={state} />
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {ready && (
        <>
          <p className="context">
            {run.scopeReason || "Checks and review passed. Confirm the scope before merging."}
            {run.downgradedByReviewer && " The reviewer requested human approval."}
          </p>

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
        </>
      )}

      {/* AMBER: Spec Writer Questions */}
      {current && run.status === "needs-input" && run.questions.length > 0 && (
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
      {current && (run.status === "blocked" || run.status === "interrupted") && (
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

      {current && run.status === "running" && (
        <p className="context activity" title={run.currentActivity ?? ""}>
          {run.currentActivity}
        </p>
      )}
      {current && run.status === "done" && (
        <p className="context">{run.mergedVia === "auto-merged" ? "Auto-merged" : "Merged after approval"}</p>
      )}
      <div className="mobilePick">
        {attempts.length > 1 && (
          <select aria-label="Iteration" value={iteration} onChange={(e) => choose(+e.target.value)}>
            {history.map(({ n, result }) => (
              <option key={n} value={n}>
                Iteration {n} · {result}
              </option>
            ))}
          </select>
        )}
        <details>
          <summary>Agents and reasoning</summary>
          {agents}
        </details>
      </div>
      <div className="workspace">
        <div id="inspection">
          <div className="tabs" aria-label="Run inspection">
            {(["Evidence", "Changes", "Transcript", "Spec"] as const).map((name) => (
              <button
                key={name}
                aria-pressed={tab === name}
                onClick={(event) => {
                  const panel = event.currentTarget.closest("#inspection");
                  if (panel && panel.getBoundingClientRect().top < 0) panel.scrollIntoView();
                  setTab(name);
                }}
              >
                {name}
              </button>
            ))}
          </div>
          {tab === "Evidence" && (
            <>
              <div className="line inspect">
                <h2>{run.mode === "goal" ? "Definition of done" : "Agent review"}</h2>
                {review && findings.length ? (
                  <span className={count === findings.length ? "text-emerald-300" : "text-rose-300"}>
                    {count} of {findings.length} passed
                  </span>
                ) : (
                  <Status label={states[3]} />
                )}
              </div>
              {review && <p className="context">{review.summary}</p>}
              {!!findings.length && (
                <div className="panel findings">
                  {findings.map((f, j) => (
                    <div className="item" key={j}>
                      <div className="line">
                        <strong>{f.item}</strong>
                        <Status
                          label={
                            f.passed == null
                              ? states[3] === "Skipped"
                                ? "Skipped"
                                : "Pending"
                              : f.passed
                                ? "Passed"
                                : "Failed"
                          }
                        />
                      </div>
                      {f.finding && <p>{f.finding}</p>}
                    </div>
                  ))}
                </div>
              )}
              <div id="checks" className="mt-5">
                {record?.checks?.checks.length ? (
                  <ChecksCard key={iteration} runId={run.id} checkRun={record.checks} />
                ) : (
                  <div className="line">
                    <h2>Named checks</h2>
                    <small>{record?.checks ? "No checks configured" : states[2]}</small>
                  </div>
                )}
              </div>
              <div id="ci" className="mt-5">
                {record?.ci ? (
                  <CiCard key={iteration} runId={run.id} ci={record.ci} />
                ) : (
                  <div className="line">
                    <h2>GitHub CI</h2>
                    <small>{states[4]}</small>
                  </div>
                )}
              </div>
              <VisualGallery key={iteration} screenshots={run.screenshots.filter((s) => s.iteration === iteration)} />
            </>
          )}
          {tab === "Changes" && (
            <>
              <h2 className="inspect">Build · Iteration {iteration}</h2>
              <pre>{record?.buildSummary || "No build summary for this iteration."}</pre>
              <h2 className="inspect">Run-wide changes</h2>
              <DiffViewer
                runId={run.id}
                whatChanged={run.whatChanged}
                diffSummary={run.diffSummary}
                prUrl={run.prUrl}
              />
              {!run.whatChanged.length && !run.diffSummary && !run.prUrl && <small>No diff available yet.</small>}
            </>
          )}
          {tab === "Spec" && (
            <>
              <h2 className="inspect">Task specification</h2>
              <pre>{run.specText || "No specification yet."}</pre>
            </>
          )}
          {tab === "Transcript" && (
            <>
              <details className="mt-4">
                <summary>Run timeline ({run.timeline.length})</summary>
                {run.timeline.map((t, i) => (
                  <p key={i}>
                    <small>
                      {new Date(t.at).toLocaleTimeString()} · {t.stage}
                    </small>{" "}
                    {t.message}
                  </p>
                ))}
              </details>
              <h2 className="inspect">Agent transcript · {scoped ? "Iteration " + iteration : "Entire run"}</h2>
              {transcript.length === 0 ? (
                <small>{eventError || "No recorded events yet."}</small>
              ) : (
                <div className="panel">
                  {transcript.map((ev) => (
                    <div className="item" key={ev.seq}>
                      <small>
                        {new Date(ev.at).toLocaleTimeString()} · {ev.stage} · {ev.kind}
                      </small>
                      <p className="whitespace-pre-wrap">{ev.text}</p>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="history">
          <h2>{run.mode === "goal" ? "Loop history" : "Run history"}</h2>
          <div className="panel attempts">
            {history.map(({ n, result, summary }) => (
              <button key={n} className="attempt" aria-pressed={iteration === n} onClick={() => choose(n)}>
                <div className="line">
                  Iteration {n}
                  <Status label={result} />
                </div>
                <small className="line-clamp-3">{summary}</small>
              </button>
            ))}
          </div>
          <h2 className="inspect">Agents</h2>
          {agents}
        </div>
      </div>
    </div>
  );
}
