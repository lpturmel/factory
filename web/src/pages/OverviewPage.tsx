import { useState } from "react";
import { Activity, ArrowRight, ChevronRight, CircleCheck, GitMerge, MessageCircleQuestion, Plus } from "lucide-react";
import type { OverviewResponse, RunSummary } from "../../../shared/types.ts";
import { formatElapsed, formatRelativeTime } from "../api/client.ts";
import { DispatchModal } from "../components/DispatchModal.tsx";
import { ProjectMark, type Route } from "../components/Sidebar.tsx";
import { stages } from "../runProgress.ts";

function RunRow({ run: r }: { run: RunSummary }) {
  const ready = r.status === "ready-for-review",
    live = r.status === "running" || r.status === "queued";
  const action = ready
    ? "Review"
    : r.status === "needs-input"
      ? "Answer"
      : ["blocked", "interrupted"].includes(r.status)
        ? "Inspect"
        : null;
  const reason = ready ? r.scopeReason : (r.questions[0]?.question ?? r.blockerReason);
  const previews = r.screenshots.filter((shot) => shot.iteration === r.iteration).slice(0, 3);
  const diff = r.diffSummary,
    step = stages.indexOf(r.stage);
  return (
    <article>
      <div>
        <div className="meta">
          <strong>
            <ProjectMark slug={r.project} />
            {r.projectName}
          </strong>
          {r.prNumber && <span>· #{r.prNumber}</span>}
          {r.mode === "goal" && (
            <span>
              · Goal loop {r.iteration}/{r.maxIterations}
            </span>
          )}
          {!live && <span>· {formatRelativeTime(r.updatedAt)}</span>}
          {r.costUsd != null && <span title="Reported cost">· ${r.costUsd.toFixed(2)}</span>}
        </div>
        <h3>{r.taskTitle}</h3>
        {action && (
          <p>{reason || (ready ? "Checks and review passed. Confirm the scope before merging." : r.status)}</p>
        )}
        {previews.length > 0 && (
          <div className="flex gap-2 mt-2">
            {previews.map((shot) => (
              <img
                key={shot.id}
                className="rounded-md object-cover w-20 h-12 min-w-0"
                src={shot.url}
                alt={shot.label}
              />
            ))}
          </div>
        )}
      </div>
      <div className={action ? "end" : "run-stage"}>
        {!action && (
          <div className="end">
            <span className="stage capitalize">
              {live ? (r.status === "queued" ? "Queued" : r.stage) : r.status === "done" ? "Merged" : r.status}{" "}
              {live && <small>{formatElapsed(r.startedAt)}</small>}
            </span>
            {live && (
              <div className="pipe">
                {stages.map((s, j) => (
                  <i key={s} className={j < step ? "past" : j === step ? "now" : ""} />
                ))}
              </div>
            )}
          </div>
        )}
        <a
          href={"#/runs/" + encodeURIComponent(r.id)}
          className={action ? "btn decision open" : "open chev"}
          aria-label={(action ?? "Inspect") + " — " + r.taskTitle}
        >
          {action}
          {action ? <ArrowRight /> : <ChevronRight />}
        </a>
        {ready && diff && (
          <div className="diff">
            <small>{diff.filesChanged} files</small> +{diff.additions.toLocaleString()}{" "}
            <span className="minus">−{diff.deletions.toLocaleString()}</span>
          </div>
        )}
      </div>
    </article>
  );
}
export function OverviewPage({
  overview,
  onNavigate,
  filter,
  setFilter,
}: {
  overview: OverviewResponse;
  onNavigate: (route: Route) => void;
  filter: string;
  setFilter: (s: string) => void;
}) {
  const [dispatch, setDispatch] = useState(false);
  const projects = overview.projects.filter((p) => !filter || p.slug === filter);
  const visible = (items: RunSummary[]) => items.filter((r) => !filter || r.project === filter);
  const groups = [
    { name: "Ready for review", Icon: CircleCheck, tone: "green", rows: visible(overview.readyForReview) },
    { name: "Needs input", Icon: MessageCircleQuestion, tone: "amber", rows: visible(overview.needsAttention) },
    { name: "Running", Icon: Activity, tone: "blue", rows: visible(overview.running) },
    { name: "Recently completed", Icon: GitMerge, tone: "muted", rows: visible(overview.recentlyCompleted) },
  ];
  const n = groups[0].rows.length + groups[1].rows.length;
  return (
    <div className="overview">
      <header className="line">
        <div>
          <h1>Overview</h1>
          <p>
            {n === 0 ? "You're caught up" : n === 1 ? "1 run needs your attention" : n + " runs need your attention"} ·{" "}
            {groups[2].rows.length} running
          </p>
        </div>
        <div className="actions">
          <select aria-label="Filter by project" value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All projects</option>
            {overview.projects.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.name}
              </option>
            ))}
          </select>
          <button
            className="btn primary"
            onClick={() => (projects.length ? setDispatch(true) : onNavigate({ page: "onboard" }))}
          >
            <Plus />
            {projects.length ? "Dispatch task" : "Add project"}
          </button>
        </div>
      </header>
      {groups.map(
        ({ name, Icon, tone, rows }, i) =>
          rows.length > 0 && (
            <section key={name} className={tone + (i > 1 ? " compact" : "")}>
              <h2>
                <Icon />
                {name}
                <span className="badge">{rows.length}</span>
              </h2>
              <div className="panel">
                {rows.map((run) => (
                  <RunRow key={run.id} run={run} />
                ))}
              </div>
            </section>
          ),
      )}
      {!groups.some((g) => g.rows.length) && (
        <div className="panel empty">
          <h2>{projects.length ? "No runs yet" : "Welcome to Factory"}</h2>
          <p>
            {projects.length
              ? "Choose a project to add a task or dispatch one from the backlog."
              : "Add a local or GitHub repository to start your first run."}
          </p>
          {projects.length > 0 && (
            <button className="btn" onClick={() => onNavigate({ page: "project", slug: projects[0].slug })}>
              Open {projects[0].name}
              <ArrowRight />
            </button>
          )}
        </div>
      )}
      {dispatch && projects.length > 0 && (
        <DispatchModal
          projects={projects}
          onClose={() => setDispatch(false)}
          onStarted={(runId) => onNavigate({ page: "run", runId })}
        />
      )}
    </div>
  );
}
