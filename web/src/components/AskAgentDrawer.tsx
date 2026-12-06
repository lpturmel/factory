import { useEffect, useRef, useState } from "react";
import { Sparkles, Send, X, Plus, Play, Check } from "lucide-react";
import type { ChatSession, ProposedTask, TaskRecord } from "../../../shared/types.ts";
import { api } from "../api/client.ts";

export function AskAgentDrawer({
  projectSlug,
  projectName,
  open,
  onClose,
  onTaskAdded,
  onDispatch,
}: {
  projectSlug: string;
  projectName: string;
  open: boolean;
  onClose: () => void;
  onTaskAdded: () => void;
  onDispatch: (task: TaskRecord) => void;
}) {
  const [session, setSession] = useState<ChatSession | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyProp, setBusyProp] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    api
      .chats(projectSlug)
      .then((list) => {
        if (list.length > 0 && !session) setSession(list[0]);
      })
      .catch(() => {});
  }, [open, projectSlug]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [session?.messages.length, sending]);

  if (!open) return null;

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const msg = input.trim();
    if (!msg || sending) return;
    setInput("");
    setSending(true);
    setError(null);
    try {
      const updated = await api.sendChat(projectSlug, { chatId: session?.id, message: msg });
      setSession(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send message");
    } finally {
      setSending(false);
    }
  };

  const handleAccept = async (proposal: ProposedTask, dispatchNow: boolean) => {
    if (!session) return;
    setBusyProp(proposal.id);
    setError(null);
    try {
      const res = await api.acceptProposal(projectSlug, session.id, proposal.id, {
        title: proposal.title,
        body: proposal.body,
        mode: proposal.mode,
        doneWhen: proposal.doneWhen,
        dispatch: false,
      });
      setSession((prev) =>
        prev
          ? {
              ...prev,
              messages: prev.messages.map((m) => ({
                ...m,
                proposals: m.proposals?.map((p) => (p.id === proposal.id ? { ...p, addedSlug: res.task.slug } : p)),
              })),
            }
          : prev,
      );
      onTaskAdded();
      if (dispatchNow) onDispatch(res.task);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create task");
    } finally {
      setBusyProp(null);
    }
  };

  return (
    <div className="agent-drawer fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-[2px]" onClick={onClose}>
      <div
        className="w-full max-w-xl bg-zinc-950 border-l border-zinc-800 h-full flex flex-col shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3.5 border-b border-zinc-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-emerald-400" />
            <div>
              <div className="text-sm font-semibold text-zinc-100">Ask Agent — {projectName}</div>
              <div className="text-xs text-zinc-500">Read-only repo exploration that drafts structured backlog tasks</div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {session && (
              <button
                type="button"
                onClick={() => setSession(null)}
                className="rounded-md px-2 py-1 text-xs text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
              >
                New chat
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-md p-1.5 text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {!session || session.messages.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-800 p-6 text-center space-y-2 mt-8">
              <Sparkles className="h-6 w-6 text-emerald-400 mx-auto" />
              <div className="text-sm font-medium text-zinc-200">Describe an idea, bug, or goal</div>
              <p className="text-xs text-zinc-400 max-w-sm mx-auto">
                The agent inspects the codebase and proposes ready-to-dispatch Normal Tasks or Goal Loops with verification criteria.
              </p>
            </div>
          ) : (
            session.messages.map((m) => (
              <div key={m.id} className={`flex flex-col gap-2 ${m.role === "user" ? "items-end" : "items-start"}`}>
                <div
                  className={`max-w-[90%] rounded-xl px-3.5 py-2.5 text-sm whitespace-pre-wrap ${
                    m.role === "user"
                      ? "bg-emerald-600/20 border border-emerald-500/30 text-emerald-50"
                      : "bg-zinc-900 border border-zinc-800 text-zinc-200"
                  }`}
                >
                  {m.content}
                </div>

                {m.proposals && m.proposals.length > 0 && (
                  <div className="w-full space-y-2">
                    {m.proposals.map((p) => (
                      <div key={p.id} className="rounded-xl border border-emerald-500/30 bg-zinc-900/90 p-3.5 space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="text-sm font-semibold text-zinc-100">{p.title}</div>
                          <span
                            className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                              p.mode === "goal"
                                ? "bg-violet-500/15 text-violet-300 border border-violet-500/25"
                                : "bg-zinc-800 text-zinc-300"
                            }`}
                          >
                            {p.mode === "goal" ? "Goal Loop" : "Normal Task"}
                          </span>
                        </div>
                        {p.body && <p className="text-xs text-zinc-400 whitespace-pre-wrap">{p.body}</p>}
                        {p.doneWhen.length > 0 && (
                          <ul className="text-xs text-zinc-300 space-y-0.5 list-disc pl-4">
                            {p.doneWhen.map((d, idx) => (
                              <li key={idx}>{d}</li>
                            ))}
                          </ul>
                        )}
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {p.addedSlug ? (
                            <span className="inline-flex items-center gap-1 text-xs text-emerald-400 font-medium">
                              <Check className="h-3.5 w-3.5" /> Added to backlog
                            </span>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={busyProp === p.id}
                                onClick={() => handleAccept(p, false)}
                                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700 cursor-pointer disabled:opacity-50"
                              >
                                <Plus className="h-3.5 w-3.5" /> Add to Backlog
                              </button>
                              <button
                                type="button"
                                disabled={busyProp === p.id}
                                onClick={() => handleAccept(p, true)}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 cursor-pointer disabled:opacity-50"
                              >
                                <Play className="h-3.5 w-3.5" /> Add & Dispatch
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}

          {sending && (
            <div className="text-xs text-zinc-400 animate-pulse">Agent is inspecting the repo and drafting…</div>
          )}
          {error && <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">{error}</div>}
          <div ref={endRef} />
        </div>

        <form onSubmit={handleSend} className="p-3.5 border-t border-zinc-800 flex gap-2">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Describe what you want to build or investigate…"
            className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-emerald-500/50"
          />
          <button
            type="submit"
            disabled={sending || !input.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
          >
            <Send className="h-4 w-4" />
          </button>
        </form>
      </div>
    </div>
  );
}
