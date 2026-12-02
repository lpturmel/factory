// `/`: go to the last (or first) project's board, or offer to add the first project.
import { Show, createEffect, createMemo } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { useLive } from "../data/store.tsx";
import { href } from "../data/mode.ts";
import { lastProject } from "../components/Shell.tsx";
import { Empty, ErrorNote, Skeleton } from "../components/ui.tsx";
import { Icon } from "../components/icons.tsx";

export default function Home() {
  const live = useLive();
  const navigate = useNavigate();
  const target = createMemo(() => {
    const ps = live.state()?.projects ?? [];
    const last = lastProject();
    return (ps.find((p) => p.slug === last) ?? ps[0])?.slug ?? null;
  });
  createEffect(target, (slug) => { if (slug) navigate(href(`/p/${encodeURIComponent(slug)}`), { replace: true }); });

  return (
    <div class="page">
      <Show when={live.settled()} fallback={<Skeleton lines={3} label="Loading" />}>
        <Show when={live.state()} fallback={<ErrorNote error={live.error() ?? "Can't load the app state."} onRetry={live.reload} />}>
          <Show when={!target()}>
            <Empty icon="board" title="No projects yet">
              <p>Point the factory at a git repo on this Mac or an ssh host. It adds a <span class="mono">.factory/</span> folder of markdown and nothing else.</p>
              <p style={{ "margin-top": "14px" }}><a class="btn primary" style={{ "text-decoration": "none" }} href={href("/projects/new")}><Icon name="plus" size={13} stroke={1.8} />Add project</a></p>
            </Empty>
          </Show>
        </Show>
      </Show>
    </div>
  );
}
