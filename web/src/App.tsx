import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Menu } from "lucide-react";
import type { BusEvent, OverviewResponse } from "../../shared/types.ts";
import { api, useEventStream } from "./api/client.ts";
import { Brand, Sidebar, type Route } from "./components/Sidebar.tsx";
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
  if (hash.startsWith("projects/"))
    return { page: "project", slug: decodeURIComponent(hash.slice("projects/".length)) };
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
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [overview, setOverview] = useState<OverviewResponse>({
    readyForReview: [],
    needsAttention: [],
    running: [],
    recentlyCompleted: [],
    projects: [],
  });
  const [refreshTick, setRefreshTick] = useState(0);
  const [filter, setFilter] = useState("");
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

  const overviewScroll = useRef(0);
  useLayoutEffect(() => {
    window.scrollTo(0, route.page === "overview" ? overviewScroll.current : 0);
    return () => {
      if (route.page === "overview") overviewScroll.current = window.scrollY;
    };
  }, [route.page]);

  useEffect(() => {
    let active = true;
    api
      .overview()
      .then((data) => {
        if (!active) return;
        setOverview(data);
        setLoaded(true);
        setLoadError(false);
        setFilter((prev) => (data.projects.some((p) => p.slug === prev) ? prev : ""));
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [refreshTick]);

  const handleEvent = useCallback((_ev: BusEvent) => {
    setRefreshTick((t) => t + 1);
  }, []);

  const connected = useEventStream(handleEvent);

  return (
    <div className="shell">
      <div className="mobile-only topbar">
        <button aria-label="Open navigation" onClick={() => setMobileNavOpen(true)}>
          <Menu />
        </button>
        <Brand />
      </div>
      <Sidebar
        route={route}
        projects={overview.projects}
        connected={connected}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
        onNavigate={navigate}
      />

      <main>
        {route.page === "overview" && !loaded && (
          <div>
            {loadError ? (
              <button className="btn" onClick={() => setRefreshTick((t) => t + 1)}>
                Retry loading overview
              </button>
            ) : (
              "Loading overview…"
            )}
          </div>
        )}
        {route.page === "overview" && loaded && (
          <OverviewPage overview={overview} onNavigate={navigate} filter={filter} setFilter={setFilter} />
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
            key={route.slug}
            slug={route.slug}
            onNavigate={navigate}
            onProjectsChanged={() => setRefreshTick((t) => t + 1)}
            refreshTick={refreshTick}
          />
        )}
        {route.page === "run" && (
          <RunDetailPage key={route.runId} runId={route.runId} onNavigate={navigate} refreshTick={refreshTick} />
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
