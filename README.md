# factory

One local app that runs coding agents across all your projects. You keep a
kanban board per project, dispatch a card as a **task** (one pass through the
project's steps) or a **goal loop** (build ↔ verify until a checklist passes),
and pick the harness per project or per dispatch: Claude Code, Codex or
Antigravity (through the `agy` CLI), with any model and reasoning level.

This repo is the single source of truth: the engine, the skills agents use,
the step templates and the UI all live here. A project only gets a
`.factory/` folder of markdown it owns (its steps, its "done when" checklist,
its backlog). Update the factory with `git pull` and a restart; no project
needs re-installing.

Design: [docs/architecture.md](docs/architecture.md). UI design canvas:
"Factory — Quiet Machine redesign" (https://claude.ai/artifact/QrFcN6B1Zh3T8Y59Gmo7oB): Foundations,
Motion, Board, Run, Runs, Inbox, Secrets, Usage, Pipeline, Add project,
Dispatch.

## What it does

- **Projects** on this Mac or on an ssh host, added from the app (pick a
  folder; it inspects the repo and writes `.factory/`).
- **Board** per project: ideas, backlog, doing, review, done. Drag cards; live
  runs animate on their card.
- **Backlog source**, picked when you add a project: local markdown files, or
  the repo's **GitHub issues**. With issues, every open issue that has the
  label (default `factory`) becomes a card, and a card you add opens an issue.
  Closing either side closes the other. It syncs about once a minute, and the
  board has a Sync button.
- **Steps as markdown.** `.factory/steps/NN-name.md` defines the pipeline
  (spec, build, review, approve by default). Each step's front
  matter sets its kind, runner, output file, verdicts and where to loop on
  failure; its body is the instruction.
- **Review lanes, defined in one file.** There are no reviewer agents to
  configure. `.factory/verify.md` lists what a change must pass, and each of
  its `##` sections (Gates, Code, Security…) is a review lane: a fresh
  session that didn't write the code and checks only that section's items.
  The lanes run in parallel and the review passes when every lane does. Add a
  review by adding a section; give a lane its own runner, or limit it to the
  paths it cares about, in the file's front matter:

  ```yaml
  reviews:
    security: { runner: codex/default/xhigh, paths: ["src/auth/**", "**/*.sql"] }
  ```
- **Screenshots as evidence.** A step or review lane saves screenshots with
  `factory screenshot` (headless, local pages only) into its own
  `$FACTORY_SCREENSHOT_DIR`. The factory keeps them with the run after the
  worktree is gone, and the run page shows them under their step and lane;
  click one to see it full size.
- **Goal loops** repeat build ↔ review until every item in `verify.md` and the
  card's `## Done when` list passes.
- **Merge modes**, per project: `pr` (open a PR for you to merge), `pr-auto`
  (also turn on auto-merge), `pr-merge` (squash-merge at once) or `local`
  (fast-forward the base branch). In the PR modes the engine pushes the branch
  after each step that has commits and opens a **draft PR** on the first push,
  so the work is on GitHub while it builds; at merge the PR is marked ready.
  Runs don't block on merge conflicts: if the base moved and conflicts, a
  fresh agent session merges it into the branch, resolves the conflicts and
  runs the checks (up to 2 tries) before the run would ever need you.
- **Secrets**: a small vault (macOS Keychain) with grants per project, several
  projects or all. Dispatch checks the secrets a run needs before it starts;
  an agent that discovers a new need asks through the `factory-secrets` skill,
  the run pauses, and it resumes the same session once you grant it.
- **Inbox**: GitHub reviews, comments, mentions and new issues across your
  projects, linked to their cards and runs.
- **Usage**: current limits per harness (session and weekly windows, resets) and estimated spend (today, 7 days, all time, by project). Runs, cards and the sidebar show each run's estimated cost.
- **Dictation**: a mic beside a job's text fields (New work, the card body,
  messages to a run). Speech is transcribed on this Mac by whisper.cpp with
  the large-v3-turbo model (English, French and ~100 more languages, detected
  per clip); nothing leaves the machine. Set it up once with
  `scripts/setup-dictation.sh` (Homebrew `whisper-cpp` plus a 574 MB model in
  `~/.factory/models`), then restart the app. Esc drops a recording.

## Run it

Needs Bun ≥ 1.2, git, Python 3 (for the agent CLI), and the harness CLIs you
use (`claude`, `codex`). `gh`, authenticated, for PRs and the inbox.

```bash
cd ui && bun install
```

```bash
bun run start
```

Open http://127.0.0.1:4317. From another device on your tailnet, open
`http://<tailscale-ip>:4317` or `http://<machine>.<tailnet>.ts.net:4317`: the
server listens on `0.0.0.0` but answers only loopback and Tailscale peers.
There is no login: anyone on your tailnet who can reach this machine can use
it. Set `FACTORY_HOST=127.0.0.1` to keep it local only, and
`FACTORY_ALLOWED_HOSTS=<name>` to use a short MagicDNS name. `bun run dev`
runs the server and a Vite dev server with hot reload. Add `?mock` to the URL to explore the UI with fake
data. To keep it running at login: `bun run login:install`.

Installed that way, it also keeps itself current: about once a minute it
fetches this checkout's upstream, and after a merge it fast-forwards, rebuilds
and restarts. It waits for running runs to finish, and leaves the checkout
alone while you have uncommitted changes or local commits there. A failed
build rolls back and keeps the running version. Install with
`FACTORY_AUTO_UPDATE=0` to turn it off. The log is
`~/Library/Logs/factory-dashboard.log`.

State lives in `~/.factory` (override with `FACTORY_HOME`), all markdown.

## Layout

| Path | What |
|---|---|
| `ui/server/` | The app server: engine, hosts, harness adapters, projects, secrets, inbox, usage. |
| `ui/src/` | The SolidJS app. `src/shared/model.ts` is the HTTP contract. |
| `skills/` | Skills inlined into agent prompts (`factory-step`, `factory-verification`, `factory-secrets`). |
| `templates/project/.factory/` | What onboarding writes into a project. |
| `bin/factory` | The CLI agents call (`factory secret need`, `factory check`, `factory screenshot`). |
| `scripts/check.sh` | Every check: CLI tests, server and UI tests, typecheck, build. |
