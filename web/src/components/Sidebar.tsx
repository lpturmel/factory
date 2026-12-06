import { LayoutDashboard, Plus, Settings, FolderGit2, Eye, X, KeyRound, CalendarClock } from "lucide-react";
import type { ProjectSummary } from "../../../shared/types.ts";

export type Route =
  | { page: "overview" }
  | { page: "onboard" }
  | { page: "project"; slug: string }
  | { page: "run"; runId: string }
  | { page: "secrets" }
  | { page: "scheduled" }
  | { page: "settings" };

export function Sidebar({
  route,
  projects,
  readyCount,
  attentionCount,
  runningCount,
  mobileOpen,
  onCloseMobile,
  onNavigate,
}: {
  route: Route;
  projects: ProjectSummary[];
  readyCount: number;
  attentionCount: number;
  runningCount: number;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onNavigate: (r: Route) => void;
}) {
  const go = (r: Route) => {
    onNavigate(r);
    onCloseMobile?.();
  };

  const content = (
    <aside className="w-60 shrink-0 border-r border-zinc-800/80 bg-zinc-950 flex flex-col h-screen sticky top-0">
      <div className="px-4 py-4 border-b border-zinc-800/80 flex items-center justify-between">
        <button
          type="button"
          onClick={() => go({ page: "overview" })}
          className="flex items-center gap-2 text-left cursor-pointer"
        >
          <div className="h-6 w-6 rounded-md bg-emerald-500/20 border border-emerald-500/40 flex items-center justify-center">
            <div className="h-2 w-2 rounded-xs bg-emerald-400" />
          </div>
          <span className="font-semibold tracking-tight text-sm text-zinc-100">Factory</span>
          <span className="text-[10px] font-mono text-zinc-500 bg-zinc-900 border border-zinc-800 px-1.5 py-0.5 rounded">
            v4
          </span>
        </button>
        {onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            className="md:hidden rounded p-1 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-5">
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => go({ page: "overview" })}
            className={`w-full flex items-center justify-between rounded-lg px-2.5 py-2 text-sm font-medium transition-colors cursor-pointer ${
              route.page === "overview"
                ? "bg-zinc-800/90 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
            }`}
          >
            <span className="flex items-center gap-2.5">
              <LayoutDashboard className="h-4 w-4" />
              Overview
            </span>
            <span className="flex items-center gap-1">
              {readyCount > 0 && (
                <span
                  title="Passed — ready for your review"
                  className="rounded-full bg-emerald-500/20 text-emerald-300 px-1.5 py-0.5 text-[11px] font-semibold"
                >
                  {readyCount}
                </span>
              )}
              {attentionCount > 0 && (
                <span
                  title="Needs input or blocked"
                  className="rounded-full bg-amber-500/20 text-amber-300 px-1.5 py-0.5 text-[11px] font-semibold"
                >
                  {attentionCount}
                </span>
              )}
              {runningCount > 0 && (
                <span
                  title="Running now"
                  className="rounded-full bg-sky-500/20 text-sky-300 px-1.5 py-0.5 text-[11px] font-semibold"
                >
                  {runningCount}
                </span>
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={() => go({ page: "scheduled" })}
            className={`w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors cursor-pointer ${
              route.page === "scheduled"
                ? "bg-zinc-800/90 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
            }`}
          >
            <CalendarClock className="h-4 w-4" />
            Scheduled
          </button>

          <button
            type="button"
            onClick={() => go({ page: "secrets" })}
            className={`w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors cursor-pointer ${
              route.page === "secrets"
                ? "bg-zinc-800/90 text-zinc-100"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
            }`}
          >
            <KeyRound className="h-4 w-4" />
            Secrets
          </button>
        </div>

        <div className="space-y-1">
          <div className="px-2.5 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Projects</span>
            <button
              type="button"
              onClick={() => go({ page: "onboard" })}
              title="Add project"
              className="rounded p-1 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {projects.length === 0 ? (
            <button
              type="button"
              onClick={() => go({ page: "onboard" })}
              className="w-full text-left rounded-lg border border-dashed border-zinc-800 px-3 py-2.5 text-xs text-zinc-400 hover:border-emerald-500/40 hover:text-zinc-200 transition-colors cursor-pointer"
            >
              + Onboard your first repo
            </button>
          ) : (
            <div className="space-y-0.5">
              {projects.map((p) => {
                const active = route.page === "project" && route.slug === p.slug;
                return (
                  <button
                    key={p.slug}
                    type="button"
                    onClick={() => go({ page: "project", slug: p.slug })}
                    className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-sm transition-colors cursor-pointer ${
                      active
                        ? "bg-zinc-800/90 text-zinc-100 font-medium"
                        : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <FolderGit2 className="h-4 w-4 shrink-0 text-zinc-500" />
                      <span className="truncate">{p.name}</span>
                      {p.config.visual && (
                        <span title="Visual/UI app (screenshots enabled)">
                          <Eye className="h-3 w-3 text-emerald-400/70 shrink-0" />
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-1 shrink-0">
                      {p.counts.readyForReview > 0 && (
                        <span className="h-2 w-2 rounded-full bg-emerald-400" title="Ready for review" />
                      )}
                      {p.counts.blocked > 0 && <span className="h-2 w-2 rounded-full bg-amber-400" title="Needs attention" />}
                      {p.counts.active > 0 && <span className="h-2 w-2 rounded-full bg-sky-400 animate-pulse" title="Running" />}
                      <span className="text-[11px] font-mono text-zinc-500">{p.counts.backlog}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </nav>

      <div className="p-2.5 border-t border-zinc-800/80 space-y-1">
        <button
          type="button"
          onClick={() => go({ page: "onboard" })}
          className={`w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors cursor-pointer ${
            route.page === "onboard"
              ? "bg-zinc-800/90 text-zinc-100 font-medium"
              : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
          }`}
        >
          <Plus className="h-4 w-4" />
          Add Project
        </button>
        <button
          type="button"
          onClick={() => go({ page: "settings" })}
          className={`w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors cursor-pointer ${
            route.page === "settings"
              ? "bg-zinc-800/90 text-zinc-100 font-medium"
              : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
          }`}
        >
          <Settings className="h-4 w-4" />
          Settings
        </button>
      </div>
    </aside>
  );

  return (
    <>
      <div className="hidden md:block">{content}</div>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex bg-black/60 backdrop-blur-[2px]" onClick={onCloseMobile}>
          <div onClick={(e) => e.stopPropagation()}>{content}</div>
        </div>
      )}
    </>
  );
}
