// Secrets: open agent requests on top (grant with a value and a scope), the vault (edit grants,
// revoke) and recent reads. Values are write-only here: the UI sends them, never shows them.
import { For, Show, createMemo, createSignal, onSettled, untrack } from "solid-js";
import type { Project, SecretAuditLine, SecretMeta, SecretRequest } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { ApiError, api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { agoText, clock, harnessLabel, ts } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Ago, Modal, PageHeader, Skeleton } from "../components/ui.tsx";

type Scope = "project" | "some" | "all";

/** Grants for a scope choice: ["*"], [project], or the chosen slugs. */
export function grantsFor(scope: Scope, project: string | null, chosen: string[]): string[] {
  if (scope === "all") return ["*"];
  if (scope === "project") return project ? [project] : chosen;
  return [...new Set(chosen)];
}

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
  const scopeText = (g: string[]) => (g.includes("*") ? "All projects" : g.length ? g.map((x) => live.project(x)?.name ?? x).join(", ") : "Nobody");
  const scopeTone = (g: string[]) => (g.includes("*") ? "goal" : g.length > 1 ? "run" : g.length ? "mute" : "warn");
  const expiry = (s: SecretMeta) => {
    if (!s.expires_at) return { text: "never", tone: "" };
    const d = ts(s.expires_at) - live.now();
    if (d <= 0) return { text: "expired", tone: "attn-text" };
    const days = Math.ceil(d / 86_400_000);
    return { text: days <= 1 ? "within a day" : `in ${days} days`, tone: days <= 7 ? "warn-text" : "" };
  };

  return (
    <div class="page">
      <PageHeader title="Secrets" sub={<span>Values live in the OS keychain. Agents get them through the <span class="mono">factory-secrets</span> skill, never in prompts or logs.</span>}>
        <button type="button" class="btn primary" onClick={() => setEdit("new")}><Icon name="plus" size={15} stroke={2.2} />Add secret</button>
      </PageHeader>

      <For each={live.requests()} keyed={(r) => r.id}>
        {(r) => <RequestCard req={r()} projects={projects()} vault={vault() ?? []} onDone={() => { void loadVault(); live.refreshRequests(); live.refreshState(); }} />}
      </For>

      <section class="panel flush" aria-labelledby="vault-h">
        <div class="panel-head pad">
          <h2 id="vault-h">Vault</h2>
          <span class="muted small">{vault() ? `${vault()!.length} secret${vault()!.length === 1 ? "" : "s"}` : ""}</span>
        </div>
        <Show when={!vaultErr()} fallback={<p class="attn-text pad">{vaultErr()}</p>}>
          <Show when={vault()} fallback={<div class="pad"><Skeleton lines={4} label="Loading the vault" /></div>}>
            <div class="table-scroll">
              <table class="table">
                <thead><tr><th scope="col">Name</th><th scope="col">Granted to</th><th scope="col">Last read</th><th scope="col">Expires</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  <For each={vault()!} fallback={<tr><td colspan={5} class="muted">No secrets yet. Add one, or grant an agent's request when it asks.</td></tr>} keyed={(s) => s.name}>
                    {(s) => (
                      <tr>
                        <td><span class="cell-stack"><span class="mono strong">{s().name}</span><span class="faint small">{s().note || (s().hasValue ? "" : "no value stored")}</span></span></td>
                        <td><span class={["tag", scopeTone(s().grants), "big"]}>{scopeText(s().grants)}</span></td>
                        <td class="muted">{s().last_read_at ? <>{s().last_read_by ? `${s().last_read_by} · ` : ""}<Ago t={s().last_read_at} /></> : "—"}</td>
                        <td class={expiry(s()).tone}>{expiry(s()).text}</td>
                        <td class="actions">
                          <button type="button" class="btn sm" onClick={() => setEdit(s())}>Edit grants</button>
                          <button type="button" class="btn sm ghost danger" onClick={() => void revoke(s())}>Revoke</button>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </Show>
      </section>

      <div class="two-up">
        <section class="panel" aria-labelledby="how-h">
          <h2 id="how-h">How agents ask</h2>
          <pre class="pre">{`factory secret need OPENAI_ADMIN_KEY --why "read org usage"
# exit 0: already in the env as $OPENAI_ADMIN_KEY
# exit 75: you get a request here; the agent stops,
#          and its session resumes with the env set once granted
factory secret has SENTRY_AUTH_TOKEN   # exit 0 or 1, prints no value`}</pre>
        </section>
        <section class="panel" aria-labelledby="audit-h">
          <h2 id="audit-h">Recent reads</h2>
          <Show when={audit() !== "na"} fallback={<p class="muted small">This server doesn't report reads yet.</p>}>
            <Show when={Array.isArray(audit())} fallback={<Skeleton lines={3} />}>
              <ul class="plain-list audit">
                <For each={(audit() as SecretAuditLine[]).slice(0, 12)} fallback={<li class="muted small">No reads yet.</li>}>
                  {(a) => <li><time class="faint" datetime={a.at} title={agoText(a.at, live.now())}>{clock(a.at, false)}</time><span class="mono hi">{a.name}</span><span class="muted">{a.by}</span></li>}
                </For>
              </ul>
            </Show>
          </Show>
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
    <div class="scope-pick">
      <label class="field">
        <span class="field-label">{props.label}</span>
        <select value={props.scope} onChange={(e) => props.onScope(e.currentTarget.value as Scope)}>
          <Show when={props.project}><option value="project">{props.project} only</option></Show>
          <option value="some">Chosen projects…</option>
          <option value="all">All projects</option>
        </select>
      </label>
      <Show when={props.scope === "some"}>
        <fieldset class="checks-grid">
          <legend class="sr-only">Projects</legend>
          <For each={props.projects}>
            {(p) => <label class="check-opt"><input type="checkbox" checked={props.chosen.includes(p.slug)} onChange={() => toggle(p.slug)} />{p.name}</label>}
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
    <section class="request" aria-labelledby={`req-${r().id}`}>
      <div class="row wrap">
        <h2 id={`req-${r().id}`}>Request from an agent</h2>
        <span class="muted small">
          {harnessLabel(r().harness)} · {live.project(r().project)?.name ?? r().project}
          <Show when={task() || run()}> · “{task()?.title ?? run()?.title}”</Show>
          <Show when={run()}> · <a href={href(`/p/${encodeURIComponent(r().project)}/runs/${encodeURIComponent(run()!.id)}`)}>{run()!.state === "waiting-secrets" ? "paused before start" : "open run"}</a></Show>
          {" · "}<Ago t={r().created_at} suffix=" ago" />
        </span>
      </div>
      <form class="request-form" onSubmit={grant}>
        <div class="request-what">
          <span class="mono request-name">{r().name}</span>
          <span class="muted">“{r().why}”</span>
        </div>
        <Show when={!stored()} fallback={<p class="muted small request-stored">A value is stored already. Granting adds this project to it.</p>}>
          <label class="field">
            <span class="field-label">Value</span>
            <input type="password" autocomplete="off" spellcheck={false} placeholder="Paste the value" value={value()} onInput={(e) => setValue(e.currentTarget.value)} />
          </label>
        </Show>
        <ScopePicker label="Grant to" scope={scope()} chosen={chosen()} projects={props.projects} project={r().project} onScope={setScope} onChosen={setChosen} />
        <div class="row">
          <button type="submit" class="btn warn solid" disabled={!!busy() || (!stored() && !value()) || !grants().length}>{busy() === "grant" ? "Granting…" : run() ? "Grant and resume" : "Grant"}</button>
          <button type="button" class="btn ghost" disabled={!!busy()} onClick={() => void deny()}>Deny</button>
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
    <Modal title={isNew() ? "Add a secret" : <>Edit <span class="mono">{props.secret!.name}</span></>} onClose={props.onClose}
      footer={<>
        <span class="grow" />
        <button type="button" class="btn ghost" onClick={() => props.onClose()}>Cancel</button>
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
          <span class="field-label">{isNew() ? "Value" : "Replace the value (leave empty to keep it)"}</span>
          <input type="password" autocomplete="new-password" spellcheck={false} value={value()} placeholder={isNew() ? "Paste the value" : "••••••••"} onInput={(e) => setValue(e.currentTarget.value)} />
          <span class="hint">Write-only: the app never shows a stored value.</span>
        </label>
        <ScopePicker label="Granted to" scope={scope()} chosen={chosen()} projects={props.projects} project={null} onScope={setScope} onChosen={setChosen} />
        <div class="grid2">
          <label class="field"><span class="field-label">Note</span><input type="text" value={note()} placeholder="what it is for" onInput={(e) => setNote(e.currentTarget.value)} /></label>
          <label class="field"><span class="field-label">Expires</span><input type="date" value={expires()} onInput={(e) => setExpires(e.currentTarget.value)} /></label>
        </div>
        <Show when={err()}><p class="attn-text" role="alert">{err()}</p></Show>
      </form>
    </Modal>
  );
}
