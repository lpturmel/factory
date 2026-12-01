// Inbox: GitHub reviews, comments, issues and CI across projects. List + detail; on a phone the
// detail replaces the list. Actions: read, done, make a task, send to the card's agent.
import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { InboxItem, RunSummary, Task } from "../shared/model.ts";
import { ACTIVE_RUN_STATES } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { INBOX_FILTERS, INBOX_KIND, type InboxFilter, inboxMatches, sortInbox } from "../data/inbox.ts";
import { initials, nameColor, safeUrl } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Ago, Empty, Markdown, PageHeader, Segmented, Skeleton } from "../components/ui.tsx";

export default function Inbox() {
  const live = useLive();
  const toasts = useToasts();
  const [filter, setFilter] = createSignal<InboxFilter>("all");
  const [sel, setSel] = createSignal<string | null>(null);
  const [syncing, setSyncing] = createSignal(false);
  const [local, setLocal] = createSignal<Record<string, Partial<InboxItem>>>({});

  onSettled(() => { void live.loadInbox(); });

  // Server items with local optimistic patches on top (cleared when the server catches up).
  const items = createMemo(() => sortInbox((live.inbox() ?? []).map((i) => ({ ...i, ...local()[i.id] }))));
  createEffect(() => live.inbox(), () => { setLocal({}); });
  const shown = createMemo(() => items().filter((i) => inboxMatches(i, filter())));
  const counts = createMemo(() => Object.fromEntries(INBOX_FILTERS.map((f) => [f.key, items().filter((i) => inboxMatches(i, f.key)).length])) as Record<InboxFilter, number>);
  const selected = createMemo(() => items().find((i) => i.id === sel()) ?? null);
  const projects = () => new Set(items().map((i) => i.repo)).size;
  const lastSync = () => items().reduce<string | null>((m, i) => (!m || i.updated_at > m ? i.updated_at : m), null);

  const patch = (id: string, p: Partial<InboxItem>) => setLocal((l) => ({ ...l, [id]: { ...l[id], ...p } }));

  function open(i: InboxItem) {
    setSel(i.id);
    if (i.unread) {
      patch(i.id, { unread: false });
      api.inboxAction(i.id, "read").then(() => live.refreshState(), () => patch(i.id, { unread: true }));
    }
    requestAnimationFrame(() => document.getElementById("inbox-detail-title")?.focus());
  }

  async function sync() {
    setSyncing(true);
    try {
      const r = await api.syncInbox();
      await live.loadInbox();
      if (r.error) toasts.error(`Sync: ${r.error}`); else toasts.show(r.added ? `${r.added} new` : "Up to date");
    } catch (e) { toasts.error(`Couldn't sync: ${errorText(e)}`); } finally { setSyncing(false); }
  }

  return (
    <div class={["inbox-page", { "has-sel": !!selected() }]}>
      <PageHeader title="Inbox"
        sub={<span>GitHub reviews, comments and issues across {projects()} repo{projects() === 1 ? "" : "s"}<Show when={lastSync()}> · latest <Ago t={lastSync()} suffix=" ago" /></Show></span>}>
        <button type="button" class="btn" disabled={syncing()} onClick={() => void sync()}><Icon name="refresh" size={15} class={syncing() ? "spin" : ""} />{syncing() ? "Syncing…" : "Sync"}</button>
      </PageHeader>
      <div class="inbox-filters">
        <Segmented label="Filter" value={filter()} onChange={(f) => setFilter(f)} options={INBOX_FILTERS.map((f) => ({ ...f, count: f.key === "all" || f.key === "done" ? undefined : counts()[f.key] }))} />
      </div>
      <div class="inbox-split">
        <Show when={live.inbox()} fallback={<div class="inbox-list"><Skeleton lines={6} label="Loading the inbox" /></div>}>
          <ul class="inbox-list" aria-label="Notifications">
            <For each={shown()} fallback={<li class="muted pad">{filter() === "all" ? "Nothing new. Reviews, comments and issues from your repos land here." : "Nothing matches this filter."}</li>} keyed={(i) => i.id}>
              {(i) => (
                <li class="inbox-li">
                  <button type="button" class={["inbox-item", { on: sel() === i().id, unread: i().unread }]} aria-current={sel() === i().id ? "true" : undefined} onClick={() => open(i())}>
                    <span class="avatar" style={{ background: nameColor(i().author) }} aria-hidden="true">{initials(i().author)}</span>
                    <span class="inbox-item-text">
                      <span class="inbox-item-top">
                        <span class={["tag", INBOX_KIND[i().kind].tone]}>{INBOX_KIND[i().kind].label}</span>
                        <span class="mono ellipsis">{i().repo.split("/").pop()}</span>
                        <span class="grow" />
                        <Ago t={i().updated_at} />
                      </span>
                      <span class="inbox-item-title">{i().title}</span>
                      <span class="inbox-item-ex">{i().author}: {i().excerpt}</span>
                    </span>
                    <Show when={i().unread}><span class="unread-dot" role="img" aria-label="unread" /></Show>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={selected()} fallback={<div class="inbox-detail empty-detail"><Empty icon="inbox" title="Pick a notification">Its thread and actions show here.</Empty></div>}>
          <Detail item={selected()!} onBack={() => setSel(null)} onPatch={(p) => patch(selected()!.id, p)} />
        </Show>
      </div>
    </div>
  );
}

function Detail(props: { item: InboxItem; onBack: () => void; onPatch: (p: Partial<InboxItem>) => void }) {
  const live = useLive();
  const toasts = useToasts();
  const [busy, setBusy] = createSignal<string | null>(null);
  const [project, setProject] = createSignal("");
  const i = () => props.item;
  const k = () => INBOX_KIND[i().kind];
  const run = () => (i().run ? live.runs()?.find((r) => r.id === i().run) : undefined);
  const canSend = () => !!i().run && (!run() || ACTIVE_RUN_STATES.includes(run()!.state));
  const url = () => safeUrl(i().url);
  const projectName = (slug: string | null) => (slug ? live.project(slug)?.name ?? slug : null);

  async function act(what: "done" | "task" | "send") {
    setBusy(what);
    try {
      if (what === "done") {
        props.onPatch({ done: true, unread: false });
        await api.inboxAction(i().id, "done");
        toasts.show("Marked done");
        props.onBack();
      } else if (what === "task") {
        const t = await api.inboxAction<Task>(i().id, "task", i().project ? {} : { project: project() });
        props.onPatch({ task: t.slug, project: t.project });
        toasts.show(`Added “${t.title}” to ${projectName(t.project)}'s backlog`);
      } else {
        const r = await api.inboxAction<RunSummary>(i().id, "send");
        toasts.show(`Sent to the agent on “${r.title}”`);
      }
      void live.loadInbox();
      live.refreshState();
    } catch (e) {
      if (what === "done") props.onPatch({ done: false });
      toasts.error(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section class="inbox-detail" aria-labelledby="inbox-detail-title">
      <button type="button" class="btn sm ghost back-btn" onClick={() => props.onBack()}><Icon name="back" size={14} />All notifications</button>
      <div class="row wrap muted small">
        <span class={["tag", k().tone, "big"]}>{k().label}</span>
        <span class="mono">{i().repo} {i().ref}</span>
        <Show when={i().task && i().project} fallback={<Show when={i().project}><span>· {projectName(i().project)}</span></Show>}>
          <span>· linked to card</span>
          <a href={href(i().run ? `/p/${encodeURIComponent(i().project!)}/runs/${encodeURIComponent(i().run!)}` : `/p/${encodeURIComponent(i().project!)}`)}>{run()?.title ?? i().task}</a>
        </Show>
      </div>
      <h2 id="inbox-detail-title" tabindex="-1">{i().title}</h2>
      <div class="thread">
        <For each={i().thread.length ? i().thread : [{ author: i().author, what: "wrote", at: i().updated_at, file: null, text: i().body }]} keyed={false}>
          {(m) => (
            <article class="msg">
              <div class="row small muted"><strong class="hi">{m().author}</strong><span>{m().what}</span><span class="grow" /><Ago t={m().at} /></div>
              <Show when={m().file}><span class="mono faint small">{m().file}</span></Show>
              <Markdown text={m().text} class="msg-body" />
            </article>
          )}
        </For>
      </div>
      <div class="row wrap">
        <Show when={canSend()}>
          <button type="button" class="btn primary" disabled={!!busy()} onClick={() => void act("send")}><Icon name="send" size={15} />{busy() === "send" ? "Sending…" : "Send to the card's agent"}</button>
        </Show>
        <Show when={!i().task}>
          <Show when={!i().project}>
            <label class="field inline">
              <span class="sr-only">Project for the new task</span>
              <select value={project()} onChange={(e) => setProject(e.currentTarget.value)}>
                <option value="">Pick a project…</option>
                <For each={live.state()?.projects ?? []}>{(p) => <option value={p.slug} selected={project() === p.slug}>{p.name}</option>}</For>
              </select>
            </label>
          </Show>
          <button type="button" class={["btn", canSend() ? "" : "primary"]} disabled={!!busy() || (!i().project && !project())} onClick={() => void act("task")}><Icon name="plus" size={15} />{busy() === "task" ? "Adding…" : "Make a new task"}</button>
        </Show>
        <Show when={url()}><a class="btn" href={url()!} target="_blank" rel="noreferrer"><Icon name="github" size={15} />Open on GitHub</a></Show>
        <Show when={!i().done}><button type="button" class="btn ghost" disabled={!!busy()} onClick={() => void act("done")}><Icon name="check" size={15} />Mark done</button></Show>
      </div>
      <Show when={canSend()}>
        <p class="faint small">“Send to the card's agent” writes the thread into the run as a <span class="mono">feedback-N.md</span> file and resumes it with the same runner.</p>
      </Show>
    </section>
  );
}
