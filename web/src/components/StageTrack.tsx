import { Check, Circle, Clock, Activity, CircleAlert } from "lucide-react";
import type { RunStage, RunStatus } from "../../../shared/types.ts";
import { stageLabel, stages } from "../runProgress.ts";

export function StageTrack({ stage, status }: { stage: RunStage; status: RunStatus }) {
  const active = stages.indexOf(stage);
  const label: Record<RunStatus, string> = {
    done: "Merged",
    running: "Running",
    queued: "Queued",
    blocked: "Blocked",
    interrupted: "Interrupted",
    cancelled: "Cancelled",
    "ready-for-review": "Waiting for merge approval",
    "needs-input": "Needs input",
  };
  return (
    <>
      <div className="mini-steps">
        {stages.map((name, index) => {
          const passed = status === "done" || index < active;
          const current = index === active && !passed;
          const waiting = status === "ready-for-review" || status === "needs-input" || status === "queued";
          const Icon = passed
            ? Check
            : !current
              ? Circle
              : waiting
                ? Clock
                : status === "running"
                  ? Activity
                  : CircleAlert;
          return (
            <span
              key={name}
              className={
                passed ? "green" : !current ? "muted" : waiting ? "amber" : status === "running" ? "blue" : "red"
              }
            >
              <Icon size={15} aria-hidden />
              {stageLabel(name)}
              <span className="sr-only">{passed ? " passed" : current ? label[status] : " pending"}</span>
            </span>
          );
        })}
      </div>
      <small>{label[status]}</small>
    </>
  );
}
