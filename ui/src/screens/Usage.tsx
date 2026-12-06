// Usage: estimated spend tiles, one panel per harness with a ring per limit window (ember at 80%+), then cost by project.
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { HARNESS_IDS, HARNESS_LABELS } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { harnessClass, plural, resetLabel, tokens, usd } from "../data/format.ts";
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
    // Rank and size by estimated cost; when nothing is priced (Codex/Antigravity only), fall back to tokens.
    const priced = list.some((r) => r.usd > 0);
    const size = (r: (typeof list)[number]) => (priced ? r.usd : total(r));
    const max = Math.max(priced ? 0.01 : 1, ...list.map(size));
    return list
      .map((r) => ({ ...r, total: total(r), pct: (size(r) / max) * 100, main: priced ? usd(r.usd) : `${tokens(total(r))} tok`, sub: priced ? `${tokens(total(r))} tok` : "" }))
      .sort((a, b) => size(b) - size(a) || b.runs - a.runs || a.project.localeCompare(b.project));
  });
  const spend = () => report()?.spend;
  const tiles = () => {
    const s = spend();
    return s ? [{ k: "Today", v: s.today }, { k: "7 days", v: s.week }, { k: "All time", v: s.total }] : [];
  };
  const top = () => rows()[0]?.project;

  return (
    <div class="page usage-page">
      <PageHead title="Usage" eyebrow={<>each harness's own usage report<Show when={fetched()}> · refreshed <Ago t={fetched()} suffix=" ago" /></Show></>}>
        <button type="button" class="icon-btn" aria-label="Refresh usage" title="Refresh usage" disabled={busy()} onClick={() => void refresh()}><Icon name="sync" /></button>
      </PageHead>
      <Show when={report()} fallback={<Skeleton lines={5} label="Loading usage" />}>
        <section class="usage-spend" aria-labelledby="usage-spend-h" title="The harness's own estimate (API-equivalent), not your subscription bill">
          <h2 id="usage-spend-h" class="label">Spend · est.</h2>
          <div class="usage-tiles">
            <For each={tiles()} keyed={(t) => t.k}>
              {(t) => (
                <div class="usage-tile">
                  <span class="usage-tile-k">{t().k}</span>
                  <span class="usage-tile-v">{usd(t().v)}</span>
                </div>
              )}
            </For>
          </div>
          <Show when={(spend()?.unpricedRuns ?? 0) > 0}>
            <p class="usage-note">{plural(spend()!.unpricedRuns, "run")} reported tokens only (no price, e.g. Codex) and aren't counted in spend.</p>
          </Show>
        </section>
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
          <h2 id="usage-by-h" class="label">By project · est. cost</h2>
          <For each={rows()} fallback={<p class="usage-na">No runs yet.</p>} keyed={(r) => r.project}>
            {(r) => (
              <div class="usage-by-row" title={HARNESS_IDS.filter((id) => r().tokens[id]).map((id) => `${HARNESS_LABELS[id]} ${tokens(r().tokens[id])}`).join(", ")}>
                <span class="usage-by-name ellipsis">{live.project(r().project)?.name ?? r().project}</span>
                <span class="usage-by-bar" role="img" aria-label={[r().main, r().sub].filter(Boolean).join(", ")}><span class={{ top: r().project === top() }} style={{ width: `${r().pct}%` }} /></span>
                <span class="usage-by-n">{r().main}<Show when={r().sub}><span class="usage-by-sub">{r().sub}</span></Show></span>
                <span class="usage-by-runs">{r().runs} run{r().runs === 1 ? "" : "s"}</span>
              </div>
            )}
          </For>
        </section>
      </Show>
    </div>
  );
}
