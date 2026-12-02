// Inbox: GitHub reviews, comments, issues and CI across projects. Underline filter tabs, a list
// grouped New / Earlier, and a detail panel; on a phone the detail replaces the list.
// Actions: read (on open), done, make a task, send to the card's agent.
import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { InboxItem, InboxKind, RunSummary, Task } from "../shared/model.ts";
import { ACTIVE_RUN_STATES } from "../shared/model.ts";
import { useLive } from "../data/store.tsx";
import { api, errorText } from "../data/api.ts";
import { href } from "../data/mode.ts";
import { INBOX_FILTERS, type InboxFilter, inboxMatches, sortInbox } from "../data/inbox.ts";
import { ago, initials, safeUrl } from "../data/format.ts";
import { useToasts } from "../components/toast.tsx";
import { Icon } from "../components/icons.tsx";
import { Ago, Empty, Markdown, PageHead, Skeleton, Tabs } from "../components/ui.tsx";
import "../styles/inbox.css";

/** Kind chip: ember when a review asks you for changes, rose for a CI failure, quiet otherwise. */
const KIND: Record<InboxKind, { label: string; tone?: "ember" | "rose"; verb: string }> = {
  review: { label: "Review", tone: "ember", verb: "requested changes" },
  approved: { label: "Approved", verb: "approved" },
  comment: { label: "Comment", verb: "commented" },
  issue: { label: "Issue", verb: "opened an issue" },
  mention: { label: "Mention", verb: "mentioned you" },
  ci: { label: "CI failed", tone: "rose", verb: "reported" },
  other: { label: "Notification", verb: "wrote" },
};

const KindChip = (props: { kind: InboxKind }) => <span class={["tag", KIND[props.kind].tone]}>{KIND[props.kind].label}</span>;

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
  const groups = createMemo(() => [
    { key: "new", label: "New", items: shown().filter((i) => i.unread) },
    { key: "earlier", label: "Earlier", items: shown().filter((i) => !i.unread) },
  ].filter((g) => g.items.length));
  const counts = createMemo(() => Object.fromEntries(INBOX_FILTERS.map((f) => [f.key, items().filter((i) => inboxMatches(i, f.key)).length])) as Record<InboxFilter, number>);
  const selected = createMemo(() => items().find((i) => i.id === sel()) ?? null);
  const repos = () => new Set(items().map((i) => i.repo)).size;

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
    <div class={["page", "inbox-page", { "has-sel": !!selected() }]}>
      <div class="inbox-head">
        <PageHead title="Inbox" eyebrow={`GitHub reviews, comments and issues · ${repos()} repo${repos() === 1 ? "" : "s"}`}>
          <button type="button" class="icon-btn" aria-label={syncing() ? "Syncing the inbox" : "Sync the inbox"} title="Sync" disabled={syncing()} onClick={() => void sync()}><Icon name="sync" /></button>
        </PageHead>
        <Tabs label="Filter" value={filter()} onChange={(f) => setFilter(f)} options={INBOX_FILTERS.map((f) => ({ ...f, count: f.key === "done" ? undefined : counts()[f.key] }))} />
      </div>
      <div class="inbox-split">
        <Show when={live.inbox()} fallback={<div class="inbox-list"><Skeleton lines={6} label="Loading the inbox" /></div>}>
          <div class="inbox-list">
            <For each={groups()} fallback={<p class="inbox-none">{filter() === "all" ? "Nothing new. Reviews, comments and issues from your repos land here." : "Nothing matches this filter."}</p>} keyed={(g) => g.key}>
              {(g) => (
                <section class="inbox-group" aria-labelledby={`inbox-g-${g().key}`}>
                  <h2 id={`inbox-g-${g().key}`} class="inbox-group-h">{g().label}</h2>
                  <ul>
                    <For each={g().items} keyed={(i) => i.id}>
                      {(i) => (
                        <li>
                          <button type="button" class={["inbox-row", { on: sel() === i().id, unread: i().unread }]} aria-current={sel() === i().id ? "true" : undefined} onClick={() => open(i())}>
                            <span class="inbox-av" aria-hidden="true">{i().author === "github-actions" ? "CI" : initials(i().author)}</span>
                            <span class="inbox-row-text">
                              <span class="inbox-row-top"><span class="inbox-row-title">{i().title}</span><span class="inbox-row-t">{ago(i().updated_at, live.now())}</span></span>
                              <span class="inbox-row-sub"><KindChip kind={i().kind} /><span class="ellipsis">{i().author} · {i().project ? live.project(i().project!)?.name ?? i().project : i().repo.split("/").pop()}</span></span>
                            </span>
                            <span class={["inbox-unread", { on: i().unread }]} role="img" aria-label={i().unread ? "unread" : "read"} />
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </section>
              )}
            </For>
          </div>
        </Show>
        <Show when={selected()} fallback={<div class="inbox-detail inbox-detail-empty"><Empty icon="inbox" title="Pick a notification">Its thread and actions show here.</Empty></div>}>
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
  const run = () => (i().run ? live.runs()?.find((r) => r.id === i().run) : undefined);
  const canSend = () => !!i().run && (!run() || ACTIVE_RUN_STATES.includes(run()!.state));
  const url = () => safeUrl(i().url);
  const projectName = (slug: string | null) => (slug ? live.project(slug)?.name ?? slug : null);
  const cardHref = () => href(i().run ? `/p/${encodeURIComponent(i().project!)}/runs/${encodeURIComponent(i().run!)}` : `/p/${encodeURIComponent(i().project!)}`);
  const thread = () => (i().thread.length ? i().thread : [{ author: i().author, what: KIND[i().kind].verb, at: i().updated_at, file: null, text: i().body }]);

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
    <article class="inbox-detail" aria-labelledby="inbox-detail-title">
      <button type="button" class="btn text sm inbox-back" onClick={() => props.onBack()}><Icon name="back" size={14} />All notifications</button>
      <div class="inbox-detail-head">
        <span class="inbox-detail-ref"><KindChip kind={i().kind} /><span class="mono ellipsis">{i().repo} · {i().ref}</span></span>
        <h2 id="inbox-detail-title" tabindex="-1">{i().title}</h2>
      </div>
      <For each={thread()} keyed={false}>
        {(m) => (
          <div class="inbox-msg">
            <span class="inbox-av" aria-hidden="true">{m().author === "github-actions" ? "CI" : initials(m().author)}</span>
            <div class="inbox-msg-body">
              <span class="inbox-msg-who"><strong>{m().author}</strong> {m().what} · <Ago t={m().at} suffix=" ago" /></span>
              <Show when={m().file}><span class="meta">{m().file}</span></Show>
              <Markdown text={m().text} class="inbox-text" />
            </div>
          </div>
        )}
      </For>
      <Show when={i().task && i().project}>
        <a class="inbox-card" href={cardHref()}>
          <Icon name="board" class="ash" />
          <span class="inbox-card-text"><span class="small quiet">Linked card</span><span class="ellipsis">{run()?.title ?? i().task}</span></span>
          <span class="small quiet">Open →</span>
        </a>
      </Show>
      <div class="inbox-actions">
        <Show when={canSend()}>
          <button type="button" class="btn primary lg" disabled={!!busy()} onClick={() => void act("send")}><Icon name="send" size={14} />{busy() === "send" ? "Sending…" : "Send to the agent"}</button>
        </Show>
        <Show when={!i().task}>
          <Show when={!i().project}>
            <label class="field inbox-pick">
              <span class="sr-only">Project for the new card</span>
              <select value={project()} onChange={(e) => setProject(e.currentTarget.value)}>
                <option value="">Pick a project…</option>
                <For each={live.state()?.projects ?? []}>{(p) => <option value={p.slug} selected={project() === p.slug}>{p.name}</option>}</For>
              </select>
            </label>
          </Show>
          <button type="button" class={["btn", "lg", { primary: !canSend() }]} disabled={!!busy() || (!i().project && !project())} onClick={() => void act("task")}><Icon name="plus" size={13} />{busy() === "task" ? "Adding…" : "Make a card"}</button>
        </Show>
        <Show when={url()}><a class="btn lg" href={url()!} target="_blank" rel="noreferrer">View on GitHub ↗</a></Show>
        <Show when={!i().done}><button type="button" class="btn text lg" disabled={!!busy()} onClick={() => void act("done")}>Mark as done</button></Show>
      </div>
      <Show when={canSend()}>
        <p class="hint">“Send to the agent” writes the thread into the run as a <span class="mono">feedback-N.md</span> file and resumes it with the same runner.</p>
      </Show>
    </article>
  );
}
