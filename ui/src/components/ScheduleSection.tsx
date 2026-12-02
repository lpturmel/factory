// A card's recurring dispatch editor, shared by the Board's card sheet and the Scheduled page's sheet.
import { Show, createEffect, createSignal } from "solid-js";
import { describeCron } from "../shared/cron.ts";
import type { Task } from "../shared/model.ts";
import { api, errorText } from "../data/api.ts";
import { lastTone, nextRunText, whenText } from "../data/schedule.ts";
import { useToasts } from "./toast.tsx";
import { Icon } from "./icons.tsx";
import { Segmented } from "./ui.tsx";
import { createSchedulePicker, SchedulePickerFields } from "./SchedulePicker.tsx";

/** The card's recurring dispatch: preset picker that builds a cron, On/Off, Save and Remove. */
export function ScheduleSection(props: { task: Task; project: string }) {
  const toasts = useToasts();
  const sc = () => props.task.schedule;
  const picker = createSchedulePicker();
  const cron = picker.cron;
  const [adding, setAdding] = createSignal(false);
  const [enabled, setEnabled] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);

  // Load the saved schedule into the form (again when another card opens or the saved schedule changes).
  createEffect(() => [props.task.slug, sc()?.cron ?? null, sc()?.enabled ?? null] as const, ([, saved, on]) => {
    setAdding(false);
    setErr(null);
    setEnabled(on ?? true);
    picker.load(saved);
  });

  async function save(next: { cron: string; enabled: boolean } | null) {
    setBusy(true);
    setErr(null);
    try {
      await api.patchTask(props.project, props.task.slug, { schedule: next });
      if (!next) toasts.show("Schedule removed");
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const editing = () => !!sc() || adding();
  const nextText = () => (sc() ? nextRunText(sc()!, Date.now()) : null);

  return (
    <section class="sched" aria-label="Schedule">
      <div class="row">
        <span class="label grow">Schedule</span>
        <Show when={sc()}>
          <span class={["chip", "sm", sc()!.enabled && !sc()!.error ? "lime" : "outline"]}>{sc()!.error ? "invalid" : sc()!.enabled ? "on" : "off"}</span>
        </Show>
      </div>
      <Show when={editing()} fallback={
        <div class="row wrap">
          <button type="button" class="btn sm" onClick={() => setAdding(true)}><Icon name="clock" size={14} />Add schedule</button>
          <span class="hint">Dispatch this card by itself every few minutes, hours, or on set days.</span>
        </div>
      }>
        <Show when={sc()}>
          <dl class="front">
            <dt>runs</dt><dd>{sc()!.error ? sc()!.cron : describeCron(sc()!.cron)}</dd>
            <Show when={sc()!.error}><dt>error</dt><dd class="rose">{sc()!.error}</dd></Show>
            <Show when={nextText()}><dt>next</dt><dd>{nextText()}</dd></Show>
            <Show when={sc()!.last_at}>
              <dt>last</dt>
              <dd class={lastTone(sc()!)}>
                {whenText(sc()!.last_at!)}{sc()!.last ? ` · ${sc()!.last}` : ""}
              </dd>
            </Show>
          </dl>
        </Show>
        <SchedulePickerFields picker={picker} />
        <Show when={err()}><p class="note fail" role="alert"><Icon name="alert" /><span>{err()}</span></p></Show>
        <div class="row wrap">
          <Segmented label="Schedule on or off" value={enabled() ? "on" : "off"} options={[{ key: "on", label: "On" }, { key: "off", label: "Off" }]}
            onChange={(k) => setEnabled(k === "on")} />
          <span class="grow" />
          <Show when={sc()} fallback={<button type="button" class="btn sm text" onClick={() => { setAdding(false); setErr(null); }}>Cancel</button>}>
            <button type="button" class="btn sm text danger" disabled={busy()} onClick={() => void save(null)}>Remove</button>
          </Show>
          <button type="button" class="btn sm primary" disabled={busy() || !cron()} onClick={() => void save({ cron: cron(), enabled: enabled() })}>Save</button>
        </div>
      </Show>
    </section>
  );
}
