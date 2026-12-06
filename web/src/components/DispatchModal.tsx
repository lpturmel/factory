import { useEffect, useRef, useState } from "react";
import { ArrowRight, X } from "lucide-react";
import type {
  DispatchMergeOverride,
  HarnessInfo,
  ProjectSummary,
  RoleRunners,
  RunnerSpec,
  TaskMode,
  TaskRecord,
} from "../../../shared/types.ts";
import { api } from "../api/client.ts";

const roles = ["spec", "build", "review"] as const;
const effortLabels = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };
export function DispatchModal({
  projects,
  task,
  onClose,
  onStarted,
}: {
  projects: ProjectSummary[];
  task?: TaskRecord;
  onClose: () => void;
  onStarted: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [slug, setSlug] = useState(task?.project ?? projects[0].slug);
  const [tasks, setTasks] = useState<TaskRecord[]>(task ? [task] : []);
  const [chosen, setChosen] = useState(task?.slug ?? "");
  const [mode, setMode] = useState<TaskMode>(task?.mode ?? "normal");
  const [gate, setGate] = useState<DispatchMergeOverride>("auto");
  const [settings, setSettings] = useState<RoleRunners>();
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([]);
  const [custom, setCustom] = useState<Partial<RoleRunners>>({});
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(!task);
  const [error, setError] = useState("");
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let active = true;
    Promise.all([api.settings(), api.harnesses()])
      .then(([s, h]) => {
        if (active) {
          setSettings(s.runners);
          setHarnesses(h);
        }
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
      el.close();
    };
  }, []);
  useEffect(() => {
    if (task) return;
    let active = true;
    setLoading(true);
    api
      .tasks(slug)
      .then((list) => {
        if (!active) return;
        const available = list.filter((t) => t.status === "backlog");
        setTasks(available);
        setChosen(available[0]?.slug ?? "");
        setMode(available[0]?.mode ?? "normal");
      })
      .catch((e) => {
        if (active) setError(String(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [slug, task]);
  const project = projects.find((p) => p.slug === slug);
  const defaults = { ...settings, ...project?.config.runners };
  const runners = { ...defaults, ...custom };
  const valid = roles.every((role) =>
    harnesses.some((h) => h.installed && h.id === runners[role]?.harness && h.efforts.includes(runners[role]!.effort)),
  );
  const changed = roles.filter(
    (role) => runners[role]?.harness !== defaults[role]?.harness || runners[role]?.effort !== defaults[role]?.effort,
  );
  function update(role: (typeof roles)[number], harness: RunnerSpec["harness"], effort: RunnerSpec["effort"]) {
    const h = harnesses.find((h) => h.id === harness)!;
    const model = defaults[role]?.harness === harness ? defaults[role]!.model : (h.models[0] ?? "default");
    setCustom((prev) => ({
      ...prev,
      [role]: { harness, model, effort: h.efforts.includes(effort) ? effort : h.efforts[0] },
    }));
  }
  async function start() {
    if (busy || !chosen || !valid || loading || !project) return;
    setBusy(true);
    setError("");
    try {
      const overrides = Object.fromEntries(changed.map((role) => [role, runners[role]]));
      const run = await api.dispatch(slug, { taskSlug: chosen, mode, mergeOverride: gate, runners: overrides });
      onStarted(run.id);
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  }
  return (
    <dialog
      className="dispatch"
      ref={dialog}
      aria-labelledby="dispatch-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="line">
        <h2 id="dispatch-title">Dispatch task</h2>
        <button className="icon-btn" aria-label="Close" disabled={busy} onClick={onClose}>
          <X />
        </button>
      </div>
      <div className="dispatch-body">
        <fieldset disabled={busy}>
          {task ? (
            <h3>{task.title}</h3>
          ) : (
            <>
              <label>
                Project
                <select
                  value={slug}
                  onChange={(e) => {
                    setSlug(e.target.value);
                    setCustom({});
                    setChosen("");
                    setTasks([]);
                  }}
                >
                  {projects.map((p) => (
                    <option key={p.slug} value={p.slug}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              {tasks.length === 1 ? (
                <div className="only-task">
                  <small>Backlog task</small>
                  <p>{tasks[0].title}</p>
                </div>
              ) : (
                <label>
                  Backlog task
                  <select
                    value={chosen}
                    disabled={!tasks.length}
                    onChange={(e) => {
                      setChosen(e.target.value);
                      setMode(tasks.find((t) => t.slug === e.target.value)!.mode);
                    }}
                  >
                    {!tasks.length && <option value="">{loading ? "Loading tasks…" : "No backlog tasks"}</option>}
                    {tasks.map((t) => (
                      <option key={t.slug} value={t.slug}>
                        {t.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          <div className="pair">
            <label>
              Execution mode
              <select value={mode} onChange={(e) => setMode(e.target.value as TaskMode)}>
                <option value="normal">Normal task</option>
                <option value="goal">Goal loop</option>
              </select>
            </label>
            <label>
              Merge gate
              <select value={gate} onChange={(e) => setGate(e.target.value as DispatchMergeOverride)}>
                <option value="auto">Spec decides</option>
                <option value="force-human-review">Always review</option>
                <option value="force-auto-merge">Auto-merge</option>
              </select>
            </label>
          </div>
          <div className="line">
            <h3>Agents for this run</h3>
            <button className="link-btn" onClick={() => setCustom({})}>
              Reset to defaults
            </button>
          </div>
          <div className="matrix">
            <small>Stage</small>
            <small>Harness</small>
            <small>Reasoning</small>
            {roles.map((role) => {
              const runner = runners[role],
                info = harnesses.find((h) => h.id === runner?.harness);
              return (
                <div key={role} className="contents">
                  <strong className="capitalize">{role}</strong>
                  <select
                    aria-label={role + " harness"}
                    disabled={!runner}
                    value={runner?.harness ?? ""}
                    onChange={(e) => update(role, e.target.value as RunnerSpec["harness"], runner!.effort)}
                  >
                    {!runner && <option value="">Loading…</option>}
                    {harnesses.map((h) => (
                      <option key={h.id} value={h.id} disabled={!h.installed}>
                        {h.id === "antigravity" ? "Antigravity" : h.label}
                        {!h.installed ? " (unavailable)" : ""}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={role + " reasoning"}
                    disabled={!info?.installed}
                    value={runner?.effort ?? ""}
                    onChange={(e) => update(role, runner!.harness, e.target.value as RunnerSpec["effort"])}
                  >
                    {info?.efforts.map((level) => (
                      <option key={level} value={level}>
                        {effortLabels[level]}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
          <button
            className="link-btn"
            disabled={!runners.build}
            onClick={() => {
              const b = runners.build!;
              for (const role of roles) update(role, b.harness, b.effort);
            }}
          >
            Use Build settings for all stages
          </button>
          <p className="scope">
            {settings && !valid
              ? "Choose an installed harness for each stage."
              : mode === "goal"
                ? "Applies to every iteration of this run."
                : "Applies to this run only. Workspace settings stay unchanged."}
          </p>
          {error && <p role="alert">{error}</p>}
        </fieldset>
      </div>
      <div className="actions">
        <button className="btn" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={busy || !chosen || !valid || loading || !project} onClick={start}>
          {busy ? "Starting…" : "Start run"}
          <ArrowRight />
        </button>
      </div>
    </dialog>
  );
}
