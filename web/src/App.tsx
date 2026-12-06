import { useCallback, useEffect, useState } from "react";
import { Menu } from "lucide-react";
import type { BusEvent, OverviewResponse } from "../../shared/types.ts";
import { api, useEventStream } from "./api/client.ts";
import { Sidebar, type Route } from "./components/Sidebar.tsx";
import { OverviewPage } from "./pages/OverviewPage.tsx";
import { OnboardPage } from "./pages/OnboardPage.tsx";
import { ProjectPage } from "./pages/ProjectPage.tsx";
import { RunDetailPage } from "./pages/RunDetailPage.tsx";
import { SecretsPage } from "./pages/SecretsPage.tsx";
import { ScheduledPage } from "./pages/ScheduledPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";

function parseHash(): Route {
  const hash = window.location.hash.replace(/^#\/?/, "");
  if (!hash || hash === "overview") return { page: "overview" };
  if (hash === "onboard") return { page: "onboard" };
  if (hash === "secrets") return { page: "secrets" };
  if (hash === "scheduled") return { page: "scheduled" };
  if (hash === "settings") return { page: "settings" };
  if (hash.startsWith("projects/")) return { page: "project", slug: decodeURIComponent(hash.slice("projects/".length)) };
  if (hash.startsWith("runs/")) return { page: "run", runId: decodeURIComponent(hash.slice("runs/".length)) };
  return { page: "overview" };
}

function routeToHash(r: Route): string {
  switch (r.page) {
    case "overview":
      return "#/overview";
    case "onboard":
      return "#/onboard";
    case "secrets":
      return "#/secrets";
    case "scheduled":
      return "#/scheduled";
    case "settings":
      return "#/settings";
    case "project":
      return `#/projects/${encodeURIComponent(r.slug)}`;
    case "run":
      return `#/runs/${encodeURIComponent(r.runId)}`;
  }
}

export function App() {
  const [route, setRoute] = useState<Route>(() => parseHash());
  const [overview, setOverview] = useState<OverviewResponse>({
    readyForReview: [],
    needsAttention: [],
    running: [],
    recentlyCompleted: [],
    projects: [],
  });
  const [refreshTick, setRefreshTick] = useState(0);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const navigate = useCallback((next: Route) => {
    window.location.hash = routeToHash(next);
    setRoute(next);
  }, []);

  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const loadOverview = useCallback(async () => {
    try {
      setOverview(await api.overview());
    } catch {
      // ignore transient network hiccup
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview, refreshTick]);

  const handleEvent = useCallback((_ev: BusEvent) => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEventStream(handleEvent);

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-zinc-950 text-zinc-100">
      <div className="md:hidden flex items-center justify-between px-4 py-3 border-b border-zinc-800 bg-zinc-950 sticky top-0 z-30">
        <button
          type="button"
          onClick={() => setMobileNavOpen(true)}
          className="inline-flex items-center gap-2 text-sm font-semibold text-zinc-100 cursor-pointer"
        >
          <Menu className="h-4 w-4 text-zinc-400" />
          Factory <span className="text-[10px] font-mono text-zinc-500">v4</span>
        </button>
        <div className="flex items-center gap-1.5 text-[11px]">
          {overview.readyForReview.length > 0 && (
            <span className="rounded-full bg-emerald-500/20 text-emerald-300 px-2 py-0.5 font-semibold">
              {overview.readyForReview.length} ready
            </span>
          )}
          {overview.needsAttention.length > 0 && (
            <span className="rounded-full bg-amber-500/20 text-amber-300 px-2 py-0.5 font-semibold">
              {overview.needsAttention.length} blocked
            </span>
          )}
        </div>
      </div>

      <Sidebar
        route={route}
        projects={overview.projects}
        readyCount={overview.readyForReview.length}
        attentionCount={overview.needsAttention.length}
        runningCount={overview.running.length}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
        onNavigate={navigate}
      />

      <main className="flex-1 min-w-0 overflow-y-auto">
        {route.page === "overview" && (
          <OverviewPage
            overview={overview}
            onNavigate={navigate}
            onRefresh={() => setRefreshTick((t) => t + 1)}
          />
        )}
        {route.page === "onboard" && (
          <OnboardPage
            onComplete={(slug) => {
              setRefreshTick((t) => t + 1);
              navigate({ page: "project", slug });
            }}
          />
        )}
        {route.page === "project" && (
          <ProjectPage
            slug={route.slug}
            onNavigate={navigate}
            onProjectsChanged={() => setRefreshTick((t) => t + 1)}
            refreshTick={refreshTick}
          />
        )}
        {route.page === "run" && (
          <RunDetailPage runId={route.runId} onNavigate={navigate} refreshTick={refreshTick} />
        )}
        {route.page === "secrets" && <SecretsPage projects={overview.projects} refreshTick={refreshTick} />}
        {route.page === "scheduled" && (
          <ScheduledPage projects={overview.projects} refreshTick={refreshTick} onNavigate={navigate} />
        )}
        {route.page === "settings" && <SettingsPage />}
      </main>
    </div>
  );
}
