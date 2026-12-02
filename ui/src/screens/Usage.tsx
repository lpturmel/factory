// Usage: one panel per harness with a ring per limit window (ember at 80%+), then tokens by project.
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { HARNESS_IDS, HARNESS_LABELS } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { harnessClass, resetLabel, tokens } from "../data/format.ts";
import { meterTone } from "../data/track.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Ago, HarnessTile, PageHead, Ring, Skeleton } from "../components/ui.tsx";
import "../styles/usage.css";

export default function Usage() {
  const live = useLive();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal(false);
  const report = () => live.usage();
  onSettled(() => live.refreshUsage());

  async function refresh() {
    setBusy(true);
    try { await api.refreshUsage(); live.refreshUsage(); } catch (e) { toasts.error(`Couldn't refresh: ${errorText(e)}`); } finally { setBusy(false); }
  }

  const fetched = () => (report()?.harnesses ?? []).reduce<string | null>((m, h) => (!m || h.fetched_at > m ? h.fetched_at : m), null);
  const rows = createMemo(() => {
    const list = report()?.byProject ?? [];
    const total = (r: (typeof list)[number]) => HARNESS_IDS.reduce((s, id) => s + (r.tokens[id] ?? 0), 0);
    const max = Math.max(1, ...list.map(total));
    return list.map((r) => ({ ...r, total: total(r), pct: (total(r) / max) * 100 })).sort((a, b) => b.total - a.total);
  });
  const top = () => rows()[0]?.project;

  return (
    <div class="page usage-page">
      <PageHead title="Usage" eyebrow={<>each harness's own usage report<Show when={fetched()}> · refreshed <Ago t={fetched()} suffix=" ago" /></Show></>}>
        <button type="button" class="icon-btn" aria-label="Refresh usage" title="Refresh usage" disabled={busy()} onClick={() => void refresh()}><Icon name="sync" /></button>
      </PageHead>
      <Show when={report()} fallback={<Skeleton lines={5} label="Loading usage" />}>
        <div class="usage-grid">
          <For each={report()!.harnesses} keyed={(h) => h.harness}>
            {(h) => (
              <section class={["panel", "usage-card", harnessClass(h().harness)]} aria-labelledby={`u-${h().harness}`}>
                <div class="usage-card-head">
                  <HarnessTile harness={h().harness} size="lg" />
                  <span class="usage-card-name">
                    <h2 id={`u-${h().harness}`}>{h().label}</h2>
                    <Show when={h().plan}><span class="usage-plan">{h().plan}</span></Show>
                  </span>
                  <Show when={h().available && h().windows.some((w) => meterTone(w.usedPercent) === "ember")}><span class="usage-hot">Near limit</span></Show>
                </div>
                <Show when={h().available} fallback={<p class="usage-na">{h().reason ?? "Not available"}</p>}>
                  <div class="usage-windows">
                    <For each={h().windows} fallback={<p class="usage-na">No limits reported.</p>} keyed={(w) => w.label}>
                      {(w) => {
                        const pct = () => w().usedPercent;
                        const hot = () => meterTone(pct()) === "ember";
                        const reset = () => [resetLabel(w().resetsAt, live.now()), w().detail].filter(Boolean).join(" · ") || "no reset time";
                        return (
                          <div class="usage-window">
                            <Ring share={(pct() ?? 0) / 100} size={116} stroke={6} radius={50} tone="harness" label={`${h().label} ${w().label}: ${pct() == null ? "unknown" : `${Math.round(pct()!)}%`} used`}>
                              <span class={["usage-pct", { "t-ember": hot() }]}>{pct() == null ? "—" : Math.round(pct()!)}<Show when={pct() != null}><span class="usage-pct-sign">%</span></Show></span>
                            </Ring>
                            <span class="usage-win-label">{w().label}<span class="ash">{reset()}</span></span>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
                <div class="usage-foot meta"><span>{h().running} running</span><span>{h().defaultFor} project{h().defaultFor === 1 ? "" : "s"} default to it</span></div>
              </section>
            )}
          </For>
        </div>

        <section class="usage-by" aria-labelledby="usage-by-h">
          <h2 id="usage-by-h" class="label">By project · tokens</h2>
          <For each={rows()} fallback={<p class="usage-na">No runs yet.</p>} keyed={(r) => r.project}>
            {(r) => (
              <div class="usage-by-row" title={HARNESS_IDS.filter((id) => r().tokens[id]).map((id) => `${HARNESS_LABELS[id]} ${tokens(r().tokens[id])}`).join(", ")}>
                <span class="usage-by-name ellipsis">{live.project(r().project)?.name ?? r().project}</span>
                <span class="usage-by-bar" role="img" aria-label={`${tokens(r().total)} tokens`}><span class={{ top: r().project === top() }} style={{ width: `${r().pct}%` }} /></span>
                <span class="usage-by-n">{tokens(r().total)}</span>
                <span class="usage-by-runs">{r().runs} run{r().runs === 1 ? "" : "s"}</span>
              </div>
            )}
          </For>
        </section>
      </Show>
    </div>
  );
}
