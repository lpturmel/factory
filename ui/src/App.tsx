import { lazy } from "solid-js";
import { createRouter } from "@solidjs/router";
import { LiveProvider } from "./data/store.tsx";
import { ThemeProvider } from "./data/theme.tsx";
import { href } from "./data/mode.ts";
import { ToastProvider } from "./components/toast.tsx";
import { AlertsProvider } from "./data/notify.tsx";
import { Shell } from "./components/Shell.tsx";
import { Empty } from "./components/ui.tsx";

export const Router = createRouter({
  routes: [
    { path: "/", component: lazy(() => import("./screens/Home.tsx")) },
    { path: "/p/:project", component: lazy(() => import("./screens/Board.tsx")) },
    { path: "/p/:project/runs/:id", component: lazy(() => import("./screens/Run.tsx")) },
    { path: "/p/:project/pipeline", component: lazy(() => import("./screens/Pipeline.tsx")) },
    { path: "/projects/new", component: lazy(() => import("./screens/Onboard.tsx")) },
    { path: "/runs", component: lazy(() => import("./screens/Runs.tsx")) },
    { path: "/scheduled", component: lazy(() => import("./screens/Scheduled.tsx")) },
    { path: "/inbox", component: lazy(() => import("./screens/Inbox.tsx")) },
    { path: "/secrets", component: lazy(() => import("./screens/Secrets.tsx")) },
    { path: "/usage", component: lazy(() => import("./screens/Usage.tsx")) },
    { path: "*404", component: () => <div class="page"><Empty icon="board" title="This page doesn't exist"><a href={href("/")}>Go to the board</a></Empty></div> },
  ],
});

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <LiveProvider>
          {/* Alerts sit inside the router so a clicked notification can navigate to its run. */}
          <Router>{(props) => <AlertsProvider><Shell pathname={props.location.pathname}>{props.children}</Shell></AlertsProvider>}</Router>
        </LiveProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
