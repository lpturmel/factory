// The schedule preset form shared by the card sheet and the New work dialog: Every N minutes / hours,
// Daily at…, Weekly on…, or a custom cron, plus the "cron … · server time" hint.
import "../styles/schedule.css";
import { For, Show, createMemo, createSignal } from "solid-js";
import { type CronPreset, WEEKDAYS, cronToPreset, presetToCron } from "../shared/cron.ts";

type PresetKind = CronPreset["kind"];
const PRESETS: { key: PresetKind; label: string }[] = [
  { key: "minutes", label: "Every N minutes" },
  { key: "hours", label: "Every N hours" },
  { key: "daily", label: "Daily at…" },
  { key: "weekly", label: "Weekly on…" },
  { key: "custom", label: "Custom cron" },
];

const DEFAULT_CRON = "0 9 * * *";
const pad2 = (n: number) => String(n).padStart(2, "0");
const clampInt = (v: string, lo: number, hi: number, dflt: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && v.trim() !== "" ? Math.min(hi, Math.max(lo, n)) : dflt;
};

export interface SchedulePicker {
  /** The cron the form builds (trimmed custom text for Custom cron; may be empty). */
  cron: () => string;
  /** Loads a saved cron into the form (null: the Daily 09:00 default). */
  load: (cron: string | null) => void;
  /** Internal form state, read by SchedulePickerFields. */
  form: ReturnType<typeof createForm>;
}

function createForm() {
  const [kind, setKind] = createSignal<PresetKind>("daily");
  const [everyMin, setEveryMin] = createSignal("15");
  const [everyHour, setEveryHour] = createSignal("2");
  const [time, setTime] = createSignal("09:00");
  const [day, setDay] = createSignal(1);
  const [custom, setCustom] = createSignal("");
  return { kind, setKind, everyMin, setEveryMin, everyHour, setEveryHour, time, setTime, day, setDay, custom, setCustom };
}

export function createSchedulePicker(initial: string | null = null): SchedulePicker {
  const f = createForm();
  const load = (cron: string | null) => {
    const p = cronToPreset(cron ?? DEFAULT_CRON);
    f.setKind(p.kind);
    f.setCustom(cron ?? "");
    if (p.kind === "minutes") f.setEveryMin(String(p.every));
    if (p.kind === "hours") f.setEveryHour(String(p.every));
    if (p.kind === "daily" || p.kind === "weekly") f.setTime(`${pad2(p.hour)}:${pad2(p.minute)}`);
    if (p.kind === "weekly") f.setDay(p.day);
  };
  load(initial);
  const cron = createMemo(() => {
    const [hh, mm] = f.time().split(":").map((x) => Number(x));
    const hour = Number.isFinite(hh) ? hh : 9, minute = Number.isFinite(mm) ? mm : 0;
    switch (f.kind()) {
      case "minutes": return presetToCron({ kind: "minutes", every: clampInt(f.everyMin(), 1, 59, 15) });
      case "hours": return presetToCron({ kind: "hours", every: clampInt(f.everyHour(), 1, 23, 2) });
      case "daily": return presetToCron({ kind: "daily", hour, minute });
      case "weekly": return presetToCron({ kind: "weekly", day: f.day(), hour, minute });
      case "custom": return f.custom().trim();
    }
  });
  return { cron, load, form: f };
}

export function SchedulePickerFields(props: { picker: SchedulePicker }) {
  const f = props.picker.form;
  const pickKind = (k: PresetKind) => {
    if (k === "custom" && !f.custom().trim()) f.setCustom(props.picker.cron());
    f.setKind(k);
  };
  return (
    <>
      <div class="sched-form">
        <label class="field">
          <span class="field-label">Repeat</span>
          <select value={f.kind()} onChange={(e) => pickKind(e.currentTarget.value as PresetKind)}>
            <For each={PRESETS}>{(o) => <option value={o.key} selected={f.kind() === o.key}>{o.label}</option>}</For>
          </select>
        </label>
        <Show when={f.kind() === "minutes"}>
          <label class="field">
            <span class="field-label">Minutes</span>
            <input type="number" min="1" max="59" class="mono" value={f.everyMin()} onInput={(e) => f.setEveryMin(e.currentTarget.value)} />
          </label>
        </Show>
        <Show when={f.kind() === "hours"}>
          <label class="field">
            <span class="field-label">Hours</span>
            <input type="number" min="1" max="23" class="mono" value={f.everyHour()} onInput={(e) => f.setEveryHour(e.currentTarget.value)} />
          </label>
        </Show>
        <Show when={f.kind() === "weekly"}>
          <label class="field">
            <span class="field-label">Day</span>
            <select value={String(f.day())} onChange={(e) => f.setDay(Number(e.currentTarget.value))}>
              <For each={[1, 2, 3, 4, 5, 6, 0]}>{(d) => <option value={String(d)} selected={f.day() === d}>{WEEKDAYS[d]}</option>}</For>
            </select>
          </label>
        </Show>
        <Show when={f.kind() === "daily" || f.kind() === "weekly"}>
          <label class="field">
            <span class="field-label">At</span>
            <input type="time" class="mono" value={f.time()} onInput={(e) => f.setTime(e.currentTarget.value)} />
          </label>
        </Show>
        <Show when={f.kind() === "custom"}>
          <label class="field sched-cron">
            <span class="field-label">Cron · min hour day month weekday</span>
            <input type="text" class="mono" spellcheck={false} autocomplete="off" placeholder="*/30 9-17 * * 1-5" value={f.custom()} onInput={(e) => f.setCustom(e.currentTarget.value)} />
          </label>
        </Show>
      </div>
      <Show when={f.kind() !== "custom"}><span class="hint">cron <span class="mono">{props.picker.cron()}</span> · server time</span></Show>
    </>
  );
}
