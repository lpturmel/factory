import { api } from "../api/client.ts";
import { useEffect, useRef, useState } from "react";
import { LayoutDashboard, Plus, Settings, Box, Layers, Factory, Radio, X, KeyRound, CalendarClock } from "lucide-react";
import type { ProjectSummary, UsageReport } from "../../../shared/types.ts";

export type Route =
  | { page: "overview" }
  | { page: "onboard" }
  | { page: "project"; slug: string }
  | { page: "run"; runId: string }
  | { page: "secrets" }
  | { page: "scheduled" }
  | { page: "settings" };

export function Brand() {
  return (
    <span className="brand">
      <svg viewBox="0 0 32 32" fill="currentColor" aria-hidden>
        <path d="M2 6 5 3h25l-5 7H2zm0 7h21l-5 7H2zm0 10h13l-5 7H2z" />
      </svg>
      Factory <span className="badge">v4</span>
    </span>
  );
}

export function ProjectMark({ slug }: { slug: string }) {
  const index = slug === "factory" ? 3 : [...slug].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 3, 0);
  const Icon = [Layers, Radio, Box, Factory][index];
  return <Icon size={17} color={["#b5a0ff", "#67d1f7", "#ffac78", "var(--green)"][index]} aria-hidden />;
}

export function Sidebar({
  route,
  projects,
  mobileOpen,
  onCloseMobile,
  onNavigate,
  connected,
}: {
  route: Route;
  projects: ProjectSummary[];
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onNavigate: (r: Route) => void;
  connected: boolean;
}) {
  const [usage, setUsage] = useState<UsageReport[]>();
  useEffect(() => {
    let active = true;
    const refresh = () =>
      api
        .usage()
        .then((data) => {
          if (active) setUsage(data);
        })
        .catch(() => {
          if (active) setUsage([]);
        });
    void refresh();
    const timer = setInterval(refresh, 60000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (mobileOpen) dialog.showModal();
    else dialog.close();
    const query = matchMedia("(min-width:861px)");
    const close = () => dialog.close();
    query.addEventListener("change", close);
    return () => query.removeEventListener("change", close);
  }, [mobileOpen]);
  const link = (r: Route, label: string, icon: React.ReactNode, extra?: React.ReactNode) => (
    <button
      key={r.page === "project" ? r.slug : r.page}
      aria-current={
        route.page === r.page && (r.page !== "project" || (route.page === "project" && r.slug === route.slug))
          ? "page"
          : undefined
      }
      onClick={() => {
        onCloseMobile();
        onNavigate(r);
      }}
    >
      {icon}
      <span className="truncate">{label}</span>
      {extra}
    </button>
  );
  const rail = (
    <aside className="rail">
      <div className="line">
        <a href="#/overview" onClick={onCloseMobile}>
          <Brand />
        </a>
        <button className="mobile-only" aria-label="Close navigation" onClick={onCloseMobile}>
          <X />
        </button>
      </div>
      <nav>
        {link({ page: "overview" }, "Overview", <LayoutDashboard />)}
        {link({ page: "scheduled" }, "Scheduled", <CalendarClock />)}
        {link({ page: "secrets" }, "Secrets", <KeyRound />)}
      </nav>
      <div className="line rail-label">
        Projects
        <button
          title="Add project"
          aria-label="Add project"
          onClick={() => {
            onCloseMobile();
            onNavigate({ page: "onboard" });
          }}
        >
          <Plus />
        </button>
      </div>
      {projects.map((p) =>
        link(
          { page: "project", slug: p.slug },
          p.name,
          <ProjectMark slug={p.slug} />,
          <small className="ml-auto" title="Backlog">
            {p.counts.backlog}
          </small>,
        ),
      )}
      {!projects.length && link({ page: "onboard" }, "Add project", <Plus />)}
      <div className="limits">
        <div className="rail-label">Provider usage</div>
        {(["claude-code", "codex"] as const).map((id) => {
          const report = usage?.find((r) => r.harness === id);
          const windows = report?.windows.filter((w) => w.resetsAt > Date.now()) ?? [];
          return (
            <div className="meter" key={id}>
              <strong>{id === "codex" ? "Codex" : "Claude Code"}</strong>
              {windows.length ? (
                windows.map((w) => (
                  <div className="quota" key={w.label} title={"Observed " + new Date(w.observedAt).toLocaleString()}>
                    <div className="line">
                      <span>{w.label ?? "Session"}</span>
                      <span>{Math.round(w.percent)}%</span>
                    </div>
                    <div
                      className="track"
                      role="meter"
                      aria-label={id + " " + w.label + " used"}
                      aria-valuenow={w.percent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <i style={{ width: w.percent + "%" }} />
                    </div>
                    <small>
                      Resets{" "}
                      {new Date(w.resetsAt).toLocaleString(undefined, {
                        weekday: "short",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </small>
                  </div>
                ))
              ) : (
                <small>{usage ? (report?.reason ?? "No current limit data") : "Checking limits…"}</small>
              )}
            </div>
          );
        })}
      </div>
      <footer>
        {link({ page: "settings" }, "Settings", <Settings />)}
        <div className="online">
          <span className="dot" style={{ background: connected ? "var(--green)" : "var(--amber)" }} />
          {connected ? "Local · Connected" : "Reconnecting…"}
        </div>
      </footer>
    </aside>
  );
  return (
    <>
      <div className="desktop-rail">{rail}</div>
      <dialog
        ref={ref}
        className="nav-dialog"
        onClose={onCloseMobile}
        onClick={(e) => {
          if (e.target === ref.current) onCloseMobile();
        }}
      >
        {mobileOpen && rail}
      </dialog>
    </>
  );
}
