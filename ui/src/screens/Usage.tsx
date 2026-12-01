// Usage limits per harness (window bars coloured by threshold, reset times) and tokens by project.
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { HarnessId } from "../shared/model.ts";
import { HARNESS_IDS, HARNESS_LABELS } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { pctTone, resetLabel, tokens } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Ago, HarnessDot, PageHeader, Skeleton } from "../components/ui.tsx";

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

  const hot = createMemo(() => (report()?.harnesses ?? []).flatMap((h) => h.windows.filter((w) => (w.usedPercent ?? 0) >= 85).map((w) => ({ h, w }))));
  const fetched = () => (report()?.harnesses ?? []).reduce<string | null>((m, h) => (!m || h.fetched_at > m ? h.fetched_at : m), null);
  const rows = createMemo(() => {
    const list = report()?.byProject ?? [];
    const total = (r: (typeof list)[number]) => HARNESS_IDS.reduce((s, id) => s + (r.tokens[id] ?? 0), 0);
    const max = Math.max(1, ...list.map(total));
    return list.map((r) => ({ ...r, total: total(r), share: HARNESS_IDS.map((id) => ({ id, pct: ((r.tokens[id] ?? 0) / max) * 100 })) })).sort((a, b) => b.total - a.total);
  });

  return (
    <div class="page">
      <PageHeader title="Usage limits" sub={<span>Read from each harness's own usage report<Show when={fetched()}> · refreshed <Ago t={fetched()} suffix=" ago" /></Show></span>}>
        <button type="button" class="btn" disabled={busy()} onClick={() => void refresh()}><Icon name="refresh" size={15} class={busy() ? "spin" : ""} />Refresh</button>
      </PageHeader>
      <Show when={report()} fallback={<Skeleton lines={5} label="Loading usage" />}>
        <For each={hot()} keyed={(x) => x.h.harness + x.w.label}>
          {(x) => (
            <div class="note attn" role="status">
              <strong>{x().h.label} is at {Math.round(x().w.usedPercent ?? 0)}% of its {x().w.label.toLowerCase()}.</strong>
              <span class="muted">{resetLabel(x().w.resetsAt, live.now()) ? `It ${resetLabel(x().w.resetsAt, live.now())}.` : ""} Dispatches that default to it may stall until then.</span>
            </div>
          )}
        </For>
        <div class="usage-grid">
          <For each={report()!.harnesses} keyed={(h) => h.harness}>
            {(h) => (
              <section class="panel usage-card-lg" aria-labelledby={`u-${h().harness}`}>
                <div class="row">
                  <HarnessDot harness={h().harness} />
                  <h2 id={`u-${h().harness}`}>{h().label}</h2>
                  <span class="grow" />
                  <span class="muted small">{h().plan ?? ""}</span>
                </div>
                <Show when={h().available} fallback={<p class="muted small">{h().reason ?? "Not available"}</p>}>
                  <For each={h().windows} fallback={<p class="muted small">No limits reported.</p>} keyed={(w) => w.label}>
                    {(w) => (
                      <div class="window">
                        <div class="row baseline"><span class="grow">{w().label}</span><span class={["big-pct", pctTone(w().usedPercent)]}>{w().usedPercent == null ? "—" : `${Math.round(w().usedPercent!)}%`}</span></div>
                        <div class="bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={w().usedPercent ?? undefined} aria-label={`${h().label} ${w().label}`}>
                          <span class={["bar-fill", pctTone(w().usedPercent)]} style={{ width: `${Math.min(100, w().usedPercent ?? 0)}%` }} />
                        </div>
                        <span class="faint small">{[resetLabel(w().resetsAt, live.now()), w().detail].filter(Boolean).join(" · ") || "no reset time"}</span>
                      </div>
                    )}
                  </For>
                </Show>
                <div class="usage-foot"><span><strong>{h().running}</strong> running</span><span><strong>{h().defaultFor}</strong> project{h().defaultFor === 1 ? "" : "s"} default to it</span></div>
              </section>
            )}
          </For>
        </div>

        <section class="panel flush" aria-labelledby="proj-h">
          <div class="panel-head pad"><h2 id="proj-h">By project</h2><span class="muted small">tokens across all harnesses</span></div>
          <div class="table-scroll">
            <table class="table">
              <thead><tr><th scope="col">Project</th><th scope="col">Runs</th><th scope="col" class="w40">Share of tokens</th><th scope="col" class="r">Tokens</th></tr></thead>
              <tbody>
                <For each={rows()} fallback={<tr><td colspan={4} class="muted">No runs yet.</td></tr>} keyed={(r) => r.project}>
                  {(r) => (
                    <tr>
                      <td class="strong">{live.project(r().project)?.name ?? r().project}</td>
                      <td class="num muted">{r().runs}</td>
                      <td>
                        <div class="stack-bar" role="img" aria-label={HARNESS_IDS.filter((id) => r().tokens[id]).map((id) => `${HARNESS_LABELS[id]} ${tokens(r().tokens[id])}`).join(", ")}>
                          <For each={r().share} keyed={(s) => s.id}>{(s) => <span class={["seg-fill", s().id]} style={{ width: `${s().pct}%` }} />}</For>
                        </div>
                      </td>
                      <td class="num r">{tokens(r().total)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
          <div class="legend">
            <For each={HARNESS_IDS}>{(id: HarnessId) => <span><HarnessDot harness={id} />{HARNESS_LABELS[id]}</span>}</For>
          </div>
        </section>
      </Show>
    </div>
  );
}
