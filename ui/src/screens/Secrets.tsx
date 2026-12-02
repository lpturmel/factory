// Secrets: open agent requests on top as ember panels (grant with a value and a scope, or deny), the
// keychain vault (edit grants, revoke) and a LAST READS timeline from the audit log. Values are
// write-only here: the UI sends them, never shows them.
import { For, Show, createMemo, createSignal, onSettled, untrack } from "solid-js";
import type { Project, SecretAuditLine, SecretMeta, SecretRequest } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { ApiError, api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { ago, clock, ts } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { HarnessLogo, Icon } from "../components/icons.tsx";
import { Ago, IconButton, Modal, PageHead, Skeleton } from "../components/ui.tsx";
import "../styles/secrets.css";

type Scope = "project" | "some" | "all";

/** Grants for a scope choice: ["*"], [project], or the chosen slugs. */
export function grantsFor(scope: Scope, project: string | null, chosen: string[]): string[] {
  if (scope === "all") return ["*"];
  if (scope === "project") return project ? [project] : chosen;
  return [...new Set(chosen)];
}

/** A read in the last 10 minutes still counts as live. */
const LIVE_READ = 10 * 60_000;

export default function Secrets() {
  const live = useLive();
  const toasts = useToasts();
  const [vault, setVault] = createSignal<SecretMeta[] | null>(null);
  const [audit, setAudit] = createSignal<SecretAuditLine[] | null | "na">(null);
  const [vaultErr, setVaultErr] = createSignal<string | null>(null);
  const [edit, setEdit] = createSignal<SecretMeta | "new" | null>(null);

  const loadVault = () => api.secrets().then((v) => { setVault(v); setVaultErr(null); }, (e) => setVaultErr(errorText(e)));
  const loadAudit = () => api.audit().then(setAudit, (e) => setAudit(e instanceof ApiError && (e.status === 404 || e.status === 405) ? "na" : null));

  onSettled(() => {
    void loadVault();
    void loadAudit();
    live.refreshRequests();
    const off = live.subscribe((ev) => { if (ev.type === "secret") { void loadVault(); void loadAudit(); } });
    return off;
  });

  async function revoke(s: SecretMeta) {
    if (!confirm(`Revoke ${s.name}? Its value is deleted from the keychain and future reads fail at once. This can't be undone.`)) return;
    try { await api.deleteSecret(s.name); toasts.show(`Revoked ${s.name}`); void loadVault(); }
    catch (e) { toasts.error(`Couldn't revoke: ${errorText(e)}`); }
  }

  const projects = () => live.state()?.projects ?? [];
  const requested = createMemo(() => new Set(live.requests().map((r) => r.name)));
  const scopeChips = (s: SecretMeta): { label: string; title: string; tone?: "lime" | "requested" }[] => {
    if (s.grants.includes("*")) return [{ label: "all", title: "all projects", tone: "lime" }];
    if (!s.grants.length) return requested().has(s.name) ? [{ label: "requested", title: "an agent asked for it", tone: "requested" }] : [{ label: "nobody", title: "granted to no project" }];
    return s.grants.map((g) => ({ label: live.project(g)?.name ?? g, title: live.project(g)?.name ?? g }));
  };
  const expiry = (s: SecretMeta): { text: string; tone?: "rose" | "ember" } | null => {
    if (!s.expires_at) return null;
    const d = ts(s.expires_at) - live.now();
    if (d <= 0) return { text: "expired", tone: "rose" };
    const days = Math.ceil(d / 86_400_000);
    return { text: days <= 1 ? "expires today" : `expires in ${days}d`, tone: days <= 7 ? "ember" : undefined };
  };

  return (
    <div class="page secrets-page">
      <PageHead title="Secrets" eyebrow="values live in the OS keychain · agents get them as env vars, never in prompts or logs">
        <button type="button" class="btn" onClick={() => setEdit("new")}><Icon name="plus" size={13} stroke={1.7} />Key</button>
      </PageHead>

      <For each={live.requests()} keyed={(r) => r.id}>
        {(r) => <RequestCard req={r()} projects={projects()} vault={vault() ?? []} onDone={() => { void loadVault(); live.refreshRequests(); live.refreshState(); }} />}
      </For>

      <div class="secrets-split">
        <section class="secrets-vault" aria-labelledby="vault-h">
          <h2 id="vault-h" class="label secrets-label">Vault · keychain<Show when={vault()}> · {vault()!.length}</Show></h2>
          <Show when={!vaultErr()} fallback={<p class="t-rose secrets-pad">{vaultErr()}</p>}>
            <Show when={vault()} fallback={<div class="secrets-pad"><Skeleton lines={4} label="Loading the vault" /></div>}>
              <div class="scroll-x">
                <ul class="secrets-list">
                  <For each={vault()!} fallback={<li class="secrets-none">No keys yet. Add one, or grant an agent's request when it asks.</li>} keyed={(s) => s.name}>
                    {(s) => (
                      <li class="secrets-row">
                        <button type="button" class="secrets-name" onClick={() => setEdit(s())} title={s().note || "Edit grants"}>
                          <span class={["mono", { "t-ember": !s().hasValue && requested().has(s().name) }]}>{s().name}</span>
                          <Show when={s().note}><span class="secrets-note ellipsis">{s().note}</span></Show>
                        </button>
                        <span class="secrets-scope">
                          <For each={scopeChips(s())}>{(c) => <span class={["chip", "sm", c.tone]} title={c.title}>{c.label}</span>}</For>
                          <Show when={expiry(s())}><span class={["chip", "sm", "outline", expiry(s())!.tone ? `t-${expiry(s())!.tone}` : null]}>{expiry(s())!.text}</span></Show>
                        </span>
                        <span class="secrets-mask">{s().hasValue ? "••••••" : "empty"}</span>
                        <span class="secrets-read" title={s().last_read_by ?? undefined}>{s().last_read_at ? ago(s().last_read_at, live.now()) : "—"}</span>
                        <span class="secrets-acts">
                          <IconButton icon="edit" size="xs" label={`Edit ${s().name}`} onClick={() => setEdit(s())} />
                          <IconButton icon="trash" size="xs" class="secrets-revoke" label={`Revoke ${s().name}`} onClick={() => void revoke(s())} />
                        </span>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>
          </Show>
        </section>

        <section class="secrets-reads" aria-labelledby="reads-h">
          <h2 id="reads-h" class="label">Last reads</h2>
          <Show when={audit() !== "na"} fallback={<p class="secrets-none">This server doesn't report reads yet.</p>}>
            <Show when={Array.isArray(audit())} fallback={<Skeleton lines={3} />}>
              <ol class="secrets-timeline">
                <For each={(audit() as SecretAuditLine[]).slice(0, 12)} fallback={<li class="secrets-none">No reads yet.</li>}>
                  {(a) => (
                    <li class="secrets-tl-item">
                      <span class={["secrets-tl-dot", { live: live.now() - ts(a.at) < LIVE_READ }]} aria-hidden="true" />
                      <span class="mono secrets-tl-name">{a.name}</span>
                      <span class="meta"><time datetime={a.at} title={clock(a.at)}>{a.by} · {ago(a.at, live.now())}</time></span>
                    </li>
                  )}
                </For>
              </ol>
            </Show>
          </Show>
          <details class="secrets-how">
            <summary class="label">How agents ask</summary>
            <pre class="pre">{`factory secret need OPENAI_ADMIN_KEY --why "read org usage"
# exit 0: already in the env as $OPENAI_ADMIN_KEY
# exit 75: a request lands here; the agent stops,
#          and resumes with the env set once granted
factory secret has SENTRY_AUTH_TOKEN   # exit 0 or 1, prints no value`}</pre>
          </details>
        </section>
      </div>

      <Show when={edit()}>
        <SecretDialog secret={edit() === "new" ? null : (edit() as SecretMeta)} projects={projects()} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); void loadVault(); }} />
      </Show>
    </div>
  );
}

function ScopePicker(props: { scope: Scope; chosen: string[]; projects: Project[]; project: string | null; onScope: (s: Scope) => void; onChosen: (c: string[]) => void; label: string }) {
  const toggle = (slug: string) => props.onChosen(props.chosen.includes(slug) ? props.chosen.filter((x) => x !== slug) : [...props.chosen, slug]);
  return (
    <div class="secrets-scope-pick">
      <label class="field">
        <span class="field-label">{props.label}</span>
        <select value={props.scope} onChange={(e) => props.onScope(e.currentTarget.value as Scope)}>
          <Show when={props.project}><option value="project">{props.project} only</option></Show>
          <option value="some">Chosen projects…</option>
          <option value="all">All projects</option>
        </select>
      </label>
      <Show when={props.scope === "some"}>
        <fieldset class="secrets-checks">
          <legend class="sr-only">Projects</legend>
          <For each={props.projects}>
            {(p) => <label class={["chip", { on: props.chosen.includes(p.slug) }]}><input type="checkbox" class="sr-only" checked={props.chosen.includes(p.slug)} onChange={() => toggle(p.slug)} />{p.name}</label>}
          </For>
        </fieldset>
      </Show>
    </div>
  );
}

function RequestCard(props: { req: SecretRequest; projects: Project[]; vault: SecretMeta[]; onDone: () => void }) {
  const live = useLive();
  const toasts = useToasts();
  const r = () => props.req;
  const [value, setValue] = createSignal("");
  const [scope, setScope] = createSignal<Scope>("project");
  const [chosen, setChosen] = createSignal<string[]>(untrack(() => [props.req.project]));
  const [busy, setBusy] = createSignal<null | "grant" | "deny">(null);
  const stored = () => r().exists || !!props.vault.find((v) => v.name === r().name)?.hasValue;
  const task = createMemo(() => live.tasks(r().project)?.find((t) => t.slug === r().task));
  const run = () => (r().run ? live.runs()?.find((x) => x.id === r().run) : undefined);
  const grants = () => grantsFor(scope(), r().project, chosen());
  const scopeLabel = () => (scope() === "all" ? "all" : scope() === "project" ? live.project(r().project)?.name ?? r().project : `${grants().length} project${grants().length === 1 ? "" : "s"}`);

  async function grant(e: Event) {
    e.preventDefault();
    setBusy("grant");
    try {
      await api.grant(r().id, { value: value() || undefined, grants: grants() });
      setValue("");
      toasts.show(`${r().name} granted${run() ? " · the run resumes" : ""}`);
      props.onDone();
    } catch (e2) { toasts.error(`Couldn't grant: ${errorText(e2)}`); } finally { setBusy(null); }
  }
  async function deny() {
    setBusy("deny");
    try { await api.deny(r().id); toasts.show(`Denied ${r().name}`); props.onDone(); }
    catch (e) { toasts.error(`Couldn't deny: ${errorText(e)}`); } finally { setBusy(null); }
  }

  return (
    <section class="secrets-req" aria-labelledby={`req-${r().id}`}>
      <form class="secrets-req-form" onSubmit={grant}>
        <span class="secrets-req-icon ping" aria-hidden="true"><Icon name="key" size={20} stroke={1.6} /></span>
        <div class="secrets-req-what">
          <h2 id={`req-${r().id}`} class="mono secrets-req-name">{r().name}</h2>
          <span class="secrets-req-meta">
            <Show when={r().harness} fallback="agent"><HarnessLogo harness={r().harness!} size={12} /></Show> · {task()?.title ?? run()?.title ?? r().task ?? live.project(r().project)?.name ?? r().project}
            {" · "}{run()?.state === "waiting-secrets" ? "paused before start" : "paused"} <Ago t={r().created_at} />
            <Show when={run()}> · <a href={href(`/p/${encodeURIComponent(r().project)}/runs/${encodeURIComponent(run()!.id)}`)}>open run</a></Show>
          </span>
          <Show when={r().why}><span class="secrets-req-why">“{r().why}”</span></Show>
        </div>
        <div class="secrets-req-inputs">
          <Show when={!stored()} fallback={<p class="secrets-req-stored">A value is stored already. Granting adds this scope to it.</p>}>
            <label class="field secrets-req-value">
              <span class="field-label">Value</span>
              <input type="password" class="mono" autocomplete="off" spellcheck={false} placeholder="Paste the value" value={value()} onInput={(e) => setValue(e.currentTarget.value)} />
            </label>
          </Show>
          <ScopePicker label="Grant to" scope={scope()} chosen={chosen()} projects={props.projects} project={r().project} onScope={setScope} onChosen={setChosen} />
        </div>
        <div class="secrets-req-btns">
          <button type="submit" class="btn approve" disabled={!!busy() || (!stored() && !value()) || !grants().length}>{busy() === "grant" ? "Granting…" : `Grant · ${scopeLabel()}`}</button>
          <button type="button" class="btn text" disabled={!!busy()} onClick={() => void deny()}>Deny</button>
        </div>
      </form>
    </section>
  );
}

function SecretDialog(props: { secret: SecretMeta | null; projects: Project[]; onClose: () => void; onSaved: () => void }) {
  const toasts = useToasts();
  const isNew = () => !props.secret;
  // The form starts from the stored metadata, then belongs to the user.
  const s0 = untrack(() => props.secret);
  const g0 = s0?.grants ?? [];
  const [name, setName] = createSignal(s0?.name ?? "");
  const [value, setValue] = createSignal("");
  const [note, setNote] = createSignal(s0?.note ?? "");
  const [expires, setExpires] = createSignal(s0?.expires_at?.slice(0, 10) ?? "");
  const [scope, setScope] = createSignal<Scope>(g0.includes("*") ? "all" : "some");
  const [chosen, setChosen] = createSignal<string[]>(g0.filter((x) => x !== "*"));
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);

  async function save(e: Event) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const grants = grantsFor(scope(), null, chosen());
    const expires_at = expires() ? new Date(`${expires()}T23:59:59Z`).toISOString() : null;
    try {
      if (isNew()) await api.addSecret({ name: name().trim(), value: value(), grants, note: note(), expires_at });
      else await api.patchSecret(props.secret!.name, { grants, note: note(), expires_at, ...(value() ? { value: value() } : {}) });
      setValue("");
      toasts.show(isNew() ? `Added ${name().trim()}` : `Saved ${props.secret!.name}`);
      props.onSaved();
    } catch (e2) { setErr(errorText(e2)); } finally { setBusy(false); }
  }

  return (
    <Modal sub="vault · keychain" title={isNew() ? "Add a key" : <span class="mono">{props.secret!.name}</span>} onClose={props.onClose}
      footer={<>
        <span class="grow" />
        <button type="button" class="btn text" onClick={() => props.onClose()}>Cancel</button>
        <button type="submit" form="secret-form" class="btn primary" disabled={busy() || (isNew() && (!name().trim() || !value()))}>{busy() ? "Saving…" : "Save"}</button>
      </>}>
      <form id="secret-form" class="stack" onSubmit={save}>
        <Show when={isNew()}>
          <label class="field">
            <span class="field-label">Name</span>
            <input type="text" class="mono" value={name()} placeholder="GITHUB_TOKEN" autocomplete="off" spellcheck={false}
              onInput={(e) => setName(e.currentTarget.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))} autofocus />
          </label>
        </Show>
        <label class="field">
          <span class="field-label">{isNew() ? "Value" : "Replace the value"}</span>
          <input type="password" class="mono" autocomplete="new-password" spellcheck={false} value={value()} placeholder={isNew() ? "Paste the value" : "leave empty to keep it"} onInput={(e) => setValue(e.currentTarget.value)} />
          <span class="hint">Write-only: the app never shows a stored value.</span>
        </label>
        <ScopePicker label="Granted to" scope={scope()} chosen={chosen()} projects={props.projects} project={null} onScope={setScope} onChosen={setChosen} />
        <div class="secrets-grid2">
          <label class="field"><span class="field-label">Note</span><input type="text" value={note()} placeholder="what it is for" onInput={(e) => setNote(e.currentTarget.value)} /></label>
          <label class="field"><span class="field-label">Expires</span><input type="date" value={expires()} onInput={(e) => setExpires(e.currentTarget.value)} /></label>
        </div>
        <Show when={err()}><p class="t-rose" role="alert">{err()}</p></Show>
      </form>
    </Modal>
  );
}
