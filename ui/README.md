# Factory app

A local app that runs coding agents against any number of projects: a Bun server (`server/`) and a SolidJS 2.0 UI (`src/`). The product and the HTTP API are in [`docs/architecture.md`](../docs/architecture.md).

The UI has these screens:
- **Board** (`/p/:project`): the project's kanban (ideas, backlog, doing, review, done) with drag and drop.
- **Run** (`/p/:project/runs/:id`): live events, steps, the "Done when" checklist, secrets and step outputs.
- **Runs** (`/runs`): every active run across projects.
- **Inbox**, **Secrets**, **Usage**.
- **Pipeline** (`/p/:project/pipeline`): edit the project's markdown step files.
- **Add project** (`/projects/new`).

The approved design is the Design canvas "Factory — Quiet Machine redesign" (https://claude.ai/artifact/QrFcN6B1Zh3T8Y59Gmo7oB). Read it with the Artifact tool; no copy is kept in the repo. Tokens, motion and shared primitives are in `src/styles/app.css` and `src/components/ui.tsx`; each screen has its own sheet in `src/styles/`. A harness on its own is shown with `HarnessTile` (its logo on a tinted tile) and its `--h-cc/cx/ag` tokens (the `h-cc`/`h-cx`/`h-ag` classes set them for a subtree); inline in meta lines it is a bare `HarnessLogo` or `RunnerMeta`.

## Run it

Requires [Bun](https://bun.sh) 1.2 or newer.

```bash
bun install
bun run dev        # server on :4317 + Vite on :5173 (proxies /api)
```

Open http://127.0.0.1:5173.

`bun start` builds the UI and serves the app and the API from one process on http://127.0.0.1:4317. It listens on `0.0.0.0` and answers only loopback and Tailscale peers, so other devices on your tailnet can open it too (see the root README).

### Mock mode

Add `?mock` to any URL, for example http://127.0.0.1:5173/?mock, or build with `VITE_MOCK=1`. The UI then talks to an in-memory backend (`src/data/mock.ts`) instead of the server:
- **Data:** four projects on two hosts, with tasks, runs, secrets, an agent's secret request, inbox items and usage.
- **Mutations:** they apply in memory, so drag and drop, dispatch, preflight, grant and deny, run actions, inbox actions, pipeline edits and onboarding all work.
- **Live runs:** running runs keep producing events, and goal-loop checks pass one by one.
- **Persistence:** `?mock` stays on links as you navigate (and for the tab's session). Reloading resets the data. `?mock=0` turns it off.
- **Errors:** moving a card with a running run to Done is refused, so you can see the rollback and the toast.

## Checks

```bash
bun test               # server tests + UI logic tests in test/ui/
bun run typecheck
bash ../scripts/check.sh
```

`test/ui/` covers the pure UI logic:
- the board: columns, the filter, optimistic moves and keyboard moves, card progress;
- formatting: relative times, durations, runner labels;
- the inbox filter;
- the mock backend's mutations.

## UI layout

| Path | What |
|---|---|
| `src/data/api.ts` | Typed client for every endpoint. Mutations send `content-type: application/json`. |
| `src/data/store.tsx` | Live store: `GET /api/state`, the SSE stream `/api/events`, refetches per event, a safety poll, and guarded optimistic writes |
| `src/data/mock.ts`, `src/data/mode.ts` | Mock backend and mock-mode detection |
| `src/data/board.ts`, `format.ts`, `inbox.ts` | Pure logic (tested) |
| `src/components/` | Shell (sidebar, drawer on phones), Dispatch dialog, toasts, shared UI |
| `src/screens/` | One file per route |
| `src/styles/app.css` | Tokens (dark default, light), layout and motion from the design |

### Notes

**Accessibility:**
- Cards move with the mouse, a pen, or a long press on touch screens.
- From the keyboard, press `Alt` + arrow keys on a focused card, or use the card's menu ("Move to…").
- Moves and run status are announced through `aria-live`.
- Animations stay under 260 ms and stop under `prefers-reduced-motion`.

**Secrets:** values are write-only in the UI. It sends them and never displays them.

**Markdown:** step outputs and inbox threads are rendered with `marked` and sanitized with DOMPurify.
