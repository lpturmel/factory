# Factory v3: one app, every project

The factory is a local app (Bun server + SolidJS UI in `ui/`) that runs coding
agents against any number of projects. This repo is the only source of truth
for the factory's logic: skills, step templates, the engine and the UI. A
project gets nothing copied into it except a `.factory/` folder of **markdown
it owns** (its steps, its checklist, its backlog). Updating the factory means
pulling this repo and restarting the app; no project needs re-installing.

Everything the system stores is markdown with YAML-ish front matter (plus raw
harness logs as `.jsonl`). A human can read, grep and hand-edit every piece of
state, and the app reloads it.

UI design: the Design canvas "Factory — Quiet Machine redesign"
(https://claude.ai/artifact/QrFcN6B1Zh3T8Y59Gmo7oB): Foundations (tokens, type, controls, the
4-segment state track), Motion, Board, Run, Runs, Inbox, Secrets, Usage,
Pipeline, Add project, Dispatch. Tokens and primitives live in
`ui/src/styles/app.css` and `ui/src/components/ui.tsx`; each screen has its own
sheet in `ui/src/styles/`.

## Words

| Word | Meaning |
|---|---|
| **Host** | A machine that holds checkouts and runs harnesses: `local` (this Mac) or `ssh` (`user@devbox`). |
| **Project** | A git repo on a host, registered in the app. |
| **Task** | One backlog card: a markdown file in `<repo>/.factory/backlog/`. Kind `task` or `goal`. |
| **Harness** | An agent CLI: `claude-code`, `codex`, `antigravity`. |
| **Runner** | `harness / model / effort`, e.g. `claude-code/opus/high`. Project default, overridable per dispatch and per step. |
| **Step** | One markdown file in `<repo>/.factory/steps/`, run in file-name order. Kind `agent`, `script` or `human`. |
| **Run** | One dispatch of a task through the steps. State in `$FACTORY_HOME/runs/<project>/<run-id>/`. |
| **Review** | One agent step (`skill: factory-verification`) that walks the project's `verify.md` in fresh sessions: gates plus the review areas the project requires. There are no separate reviewer agents. |
| **Review lane** | One `##` section of `verify.md` (plus a goal's `## Done when`), reviewed by its own fresh session, in parallel with the other lanes. The review passes only when every lane does. A `verify.md` with fewer than two sections that hold items is one session. |
| **Goal loop** | A run of a `goal` task: build ↔ review repeats until every check in `verify.md` and the task's `## Done when` passes (the `factory-verification` skill), or max iterations. |

## Files

### Factory home: `$FACTORY_HOME` (default `~/.factory`)

```
settings.md                    global settings (front matter)
hosts/<name>.md                one per host
projects/<slug>.md             one per registered project
runs/<project>/<run-id>/
  run.md                       run state (front matter) + human log (body)
  events.jsonl                 raw normalized harness events (redacted)
  <step outputs>.md            what each step wrote (copied back from the worktree)
  screenshots/<output>/<image> images a step or review lane kept as evidence (e.g. screenshots/review-2-ui/board-390.png)
secrets/<NAME>.md              secret METADATA only: grants, note, expiry. Values live in the OS keychain.
secrets/requests/<id>.md       an agent's request for a secret
secrets/audit.md               one line per read
inbox/<id>.md                  one GitHub notification
```

### In a project: `<repo>/.factory/`

```
project.md                     defaults: runner, merge, base branch, iterations, preflight
verify.md                      what a change must pass: `- [ ] item` lines with guidance, one review lane per `##` section (factory-verification)
checks.md                      the project's check commands, in one ```sh block
steps/NN-name.md               the pipeline
backlog/<slug>.md              tasks (the board)
.gitignore                     ignores worktrees/ and run/
worktrees/<run-id>/            one git worktree per run (ignored)
```

Inside a run's worktree, agents write their step output to
`<worktree>/.factory/run/<file>`; the engine copies it to the run folder. This
works the same for local and ssh hosts.

**Screenshots.** Each agent turn that writes an output also gets
`FACTORY_SCREENSHOT_DIR=<worktree>/.factory/run/screenshots/<output stem>`
(e.g. `screenshots/review-2-ui` for the UI lane's `review-2-ui.md`), named on
the prompt's `Screenshots:` line; `factory screenshot` saves there by default.
One folder per output keeps parallel lanes and iterations apart. A fresh turn
starts with that folder empty (a resumed one keeps it). When the turn has
written its output, the engine copies the images to the run folder's
`screenshots/<output stem>/`, replacing what that output kept before, so they
outlive the worktree. It keeps only image-named regular files (`.png`, `.jpg`,
`.jpeg`, `.webp`, `.gif`; never a symlink) whose bytes really are PNG, JPEG,
WebP or GIF, up to 8 MB each and 40 per output, and logs a run event with
what it kept and skipped. Images are not redacted: the skills tell agents
never to capture a secret. The run page shows them as thumbnails under their
step (by lane for a review) and in their output's sheet, and opens one full
size in the inspector.

## Front matter schemas

All timestamps ISO 8601 UTC with `Z`. Unknown keys are kept on rewrite.

`projects/<slug>.md`
```yaml
name: api-server
slug: api-server
host: local            # hosts/<name>.md
path: /Users/me/dev/api-server
repo: acme/api-server  # null without a GitHub remote
added_at: 2026-12-01T15:00:00Z
```

`.factory/project.md`
```yaml
runner: claude-code/opus/high
merge: pr               # pr | pr-auto | pr-merge | local
base_branch: main
max_iterations: 4       # task runs
goal_max_iterations: 8  # goal loops
preflight: agent        # agent | declared
secrets: []             # names every run of this project needs
backlog: local          # local | github (sync the repo's GitHub issues with the board)
backlog_label: factory  # backlog: github — open issues with this label are cards
harness_args: {claude-code: ["--add-dir", "../shared"]}  # optional: extra CLI args per harness
allowed_tools: {claude-code: ["mcp__figma", "WebFetch"]} # optional: extra tools Claude turns may use
```

`.factory/steps/NN-name.md`
```yaml
kind: agent             # agent | script | human
role: builder           # free text, shown in the UI and the prompt
runner: inherit         # or harness/model/effort; dispatch override wins over inherit only
writes: build-{iteration}.md
verdict: [PASS, FAIL]   # first `Verdict:` line in the written file
on_fail: 03-build.md    # step to loop back to on a failing verdict
skill: factory-verification   # optional: skill(s) from this repo's skills/ inlined in the prompt
secrets: [GITHUB_TOKEN]
when: goal              # optional: goal | task | always (default)
timeout_minutes: 150    # optional: limit for this script step or agent turn (default 30 for scripts, 120 for agents)
```
The body is the step's instructions. A `script` step's body holds one ```sh
block, run in the worktree; exit 0 is PASS. A `human` step waits for the
Approve / Reject buttons.

`.factory/verify.md` (front matter optional; the body is the checklist)
```yaml
reviews:                # settings per review lane, keyed by the `##` heading in lowercase
  security:
    runner: codex/default/xhigh        # this lane's harness/model/effort (default: the review step's)
    paths: ["src/auth/**", "**/*.sql"] # run only when the diff touches one; otherwise its items pass as n/a
```
A key that names no lane, an unknown setting or a bad runner stops the run in
`needs-you` with the reason.

`.factory/backlog/<slug>.md`
```yaml
title: Remote runner over SSH
status: backlog         # ideas | backlog | doing | review | done
kind: task              # task | goal
order: 3                # position in its column
runner: codex/default/high   # optional per-task default
secrets: [DEVBOX_SSH_KEY]
source: gh#31           # optional: where it came from
run: factory-20261201-ab12   # latest run id, set by the engine
schedule: "0 9 * * 1"   # optional: 5-field cron, server local time (quote it: a bare * is YAML syntax)
schedule_enabled: true  # missing = off
schedule_since: 2026-12-01T09:00:00.000Z     # set by the app: when the schedule was set or switched on
schedule_last_at: 2026-12-07T09:00:00.000Z   # set by the scheduler: last firing
schedule_last: dispatched factory-20261207-0900-ab12   # or "skipped: <reason>" / "failed: <message>"
```
Body: description. A `goal` task adds a `## Done when` section of
`- [ ] item` lines, verified together with `verify.md`.

`runs/.../run.md`
```yaml
id: api-server-20261201-1530-ab12
project: api-server
task: remote-runner
kind: goal
state: running          # queued | waiting-secrets | running | needs-you | paused | done | failed | cancelled
runner: codex/default/high
host: local
step: 03-build.md
iteration: 3
max_iterations: 8
checks: {passed: 7, total: 10}
branch: factory/api-server-20261201-1530-ab12
worktree: /Users/me/dev/api-server/.factory/worktrees/...
sessions: {03-build.md: "<harness session id>"}
waiting_on: null        # null | {secrets: [NAME]} | {human: "approve"}
pr: null
started_at / updated_at / finished_at
```
Body: one `- HH:MM:SS text` line per notable event.

`hosts/<name>.md` (`local` always exists; its file is optional)
```yaml
kind: ssh               # local | ssh
ssh: me@devbox
label: devbox
repair:                 # optional; only a hand edit of this file sets it, never the API
  - match: "input/output error|Cannot connect to the Docker daemon"   # case-insensitive regex on a failing script step's output
    run: "docker desktop restart && until docker info >/dev/null 2>&1; do sleep 2; done"
    max: 1              # runs per step per iteration (1–5, default 1)
```

`secrets/<NAME>.md` (no value, ever)
```yaml
name: STRIPE_TEST_KEY
grants: ["factory"]     # project slugs, or ["*"] for all projects
note: test mode only
expires_at: null
created_at / updated_at / last_read_at / last_read_by
```

`inbox/<id>.md`
```yaml
id: gh-1234567
kind: review            # review | approved | comment | issue | mention | ci
repo: acme/api-server
ref: PR #44
url: https://github.com/...
author: mira-k
title: Provider adapter
unread: true
done: false
project: api-server     # when the repo maps to a registered project
task: antigravity-adapter
updated_at: ...
```
Body: the comment or review text.

## Flow of a dispatch

1. **Preflight.** Union of declared secrets (project, steps, task) plus, with
   `preflight: agent`, one short read-only harness turn that lists the secrets
   the run needs the values of (`Secret: NAME — why`). Missing or ungranted names become
   secret requests; the run sits in `waiting-secrets` and never starts a step.
   Secrets only a deployed environment reads (staging config, a vault, CI) come
   back as `Later: NAME — where`: logged as a run event, never waited for.
2. **Worktree.** `git worktree add -b factory/<run-id> .factory/worktrees/<run-id> <base>` on the project's host.
3. **Steps** in file order (skipping `when` mismatches). Agent steps spawn the
   step's runner with a prompt assembled from: the step body, the inlined
   skills (`factory-step` always, plus the step's `skill`), the task file, and
   the paths of earlier outputs. Secrets granted to the project are injected as
   env vars of the harness process and redacted from every log; a value
   injected into a run stays redacted for that run even if it is revoked or
   expires mid-turn. The run env also carries `FACTORY_URL` (the agent port),
   `FACTORY_RUN_TOKEN`, `FACTORY_RUN_ID`, `FACTORY_PROJECT`,
   `FACTORY_PROJECT_ROOT`, `FACTORY_OUT_DIR`, `FACTORY_BASE_BRANCH`, `FACTORY_BASE_REF`
   (what the run branched from: `origin/<base>`, fetched, in the PR merge modes), `FACTORY_TASK`,
   `FACTORY_TASK_TITLE`, `FACTORY_BRANCH`,
   `FACTORY_STEP`, `FACTORY_ITERATION` and, for a step or lane that writes an
   output, `FACTORY_SCREENSHOT_DIR` (see Screenshots above). Spawned processes never inherit
   the server's own `FACTORY_VAULT_KEY`, `FACTORY_SECRETS_BACKEND`,
   `FACTORY_HOME`, `FACTORY_PORT` or `FACTORY_AGENT_PORT`. On ssh hosts the
   env travels on ssh's stdin (`sh -s`), never in a command line; without
   env the remote command is base64-encoded, so it means the same in any
   login shell (sh, bash, zsh, fish).
   **Early push and draft PR.** In the PR merge modes (`pr`, `pr-auto`,
   `pr-merge`), after every step whose branch has commits ahead of the base,
   the engine runs `git push --force-with-lease -u origin <branch>`. On the
   first push of a run without a PR it opens a draft PR (`gh pr create
   --draft`, or reuses the branch's open PR from `gh pr view`) and records it
   in `run.md` `pr:`. Both are best effort: a failure is a run event and never
   changes the run's state, step or verdict. Agents still never push; the
   `factory-step` skill tells them so, and tells them not to merge or rebase
   the base or stop over conflicts with it. `local` mode never pushes.
4. **Verdicts.** A failing verdict with `on_fail` jumps back and increments
   `iteration`. Out of iterations → `needs-you`; resume, a message or a reject
   then allows three more loops back (`resumeIterations`), not one.
   **Script failures the builder can't fix.** A script step records the HEAD
   and content (git tree of the whole worktree) it ran on. When it fails:
   - Output matching one of the host's `repair:` rules runs that rule's command
     on the host (killed by pause and cancel), then the step again, at the
     same iteration. With every matching rule used up, the run stops in
     `needs-you` at that step; resume runs the step again.
   - Failing again on the same HEAD or the same content as its last failure
     means the `on_fail` step changed nothing (no commit, or a commit and its
     revert): the run stops in `needs-you` at the step instead of looping, and
     no iteration is spent. Resume runs the step again; a message goes to the
     builder.
   A resumed session is told its output file (`Write: <path>`) even when its
   own first prompt named an earlier iteration's file.
   **PR description.** In the PR merge modes the PR body is a brief for the
   human (`engine/prbody.ts`): a status line, `## Needs your attention`
   (unchecked checklist items and failing checks first, then review and build
   notes, the spec's risk, assumptions and out of scope), `## What changed`
   (goal, changes, diff stat, commits), each step's summary, and the run
   facts. It is redacted. The draft PR opens with a "draft, still building"
   status; the body is refreshed best effort after every step verdict while
   the run has an open PR, and rewritten as the "ready for your review" brief
   at merge (`gh pr edit`), when `gh pr ready` takes the PR out of draft.
   **Review lanes.** A review step whose `verify.md` has lanes starts one
   harness session per lane at once (env `FACTORY_REVIEW_LANE=<key>`), each
   writing `<writes>-<lane>.md` (e.g. `review-2-security.md`). A lane passes
   only with a line for each of its items, all ticked. The engine merges the
   lanes into `<writes>` (one `## Checks` list, notes grouped by lane), whose
   verdict is PASS only when every lane passes; the builder reads that file.
   `run.md` keeps each lane's state and session under `lanes:`, so a pause, a
   message, a secret wait or a retry keeps the lanes that finished this
   iteration on the same HEAD and resumes (or restarts) the others; once HEAD
   moves (a message sent the builder back and it committed), every lane
   reviews again. Pause, cancel and message
   stop every lane. `factory check` takes a lock per worktree, so lanes run
   the suite one at a time.
5. **Mid-run secret.** An agent that needs a secret runs
   `factory secret need NAME --why "..."` (the `factory-secrets` skill). If it
   isn't granted, the CLI files a request and tells the agent to stop. When
   the harness exits, the engine sees the open request, sets
   `waiting-secrets`, and on grant **resumes the same harness session** with
   the new env. A secret the project already has is granted on the spot, but
   the turn's env was built before the agent asked, so the CLI still tells it
   to stop. With no open request to wait on, the engine resumes the session
   (or the review step's unfinished lanes) right away, with the secret in
   the env. It skips this when the secret is no longer usable, so a revoked
   secret cannot loop the turn. A review lane that ends with
   `WAITING-FOR-SECRET NAME` stays unsettled even if it wrote a provisional
   review first, so the resume reaches its session. A message sent while the
   run waits answers the wait: the engine closes the open requests (denied),
   resumes at once with a note naming the secrets not granted plus the
   message, and in preflight carries on to the steps without them.
6. **Merge.** With every step passed, the worktree clean and commits ahead,
   the engine updates the base (`git fetch origin <base>` and `origin/<base>`
   in the PR modes, the local `<base>` in `local` mode) and checks whether the
   branch merges cleanly with `git merge-tree --write-tree`, which leaves the
   worktree untouched. A clean result goes straight to the merge mode. On a
   conflict it starts a **conflict session**: a fresh harness turn (no
   resume) with the run's runner, `FACTORY_STEP=conflicts` and a built-in
   prompt (`CONFLICT_PROMPT` in `engine/prompt.ts`) naming the base ref and the
   conflicting files. The session merges the base, resolves, runs
   `factory check`, commits the merge and writes `conflicts-<k>.md` with
   `Verdict: RESOLVED | BLOCKED`. It is tracked like a step (pause and cancel
   stop it), its session is stored under `sessions.conflicts`, and its output
   lands in `history` as a `conflicts` row. The engine aborts any merge the
   session left in progress, then checks again: clean, `RESOLVED` and a clean
   worktree go on to the merge (the push now carries the merge commit). Else
   it tries one more session; after 2 the run goes to `needs-you` with
   `merge conflict with <ref>: <files>`, and the branch keeps every commit.
7. **Board.** The engine moves the card: `doing` on dispatch and while
   building, `review` from the pipeline's first review step on (a step using
   `factory-verification` or with `role: reviewer`), on a human step, or when a
   finished run awaits merge; back to `doing` when a failed review sends the
   run back to an earlier step; `done` on merge. Step-entry moves only touch a
   card that is in `doing` or `review`, so a card you parked elsewhere stays.

## GitHub issues backlog

A project with `backlog: github` (chosen at onboarding, or set in
`project.md`) keeps its cards in step with the repo's issues
(`projects/backlog.ts`). Onboarding (and turning it on later) checks that `gh`
can see the repo, that issues are on, and creates the label if it's missing.
The app syncs every project like this about once a minute (`settings.md`
`backlog.poll_seconds`, default 60; `0` turns polling off) and on the board's
Sync button:

- An open issue with the label and no card gets a card in Backlog
  (`source: gh#N`, `source_url`, `author`). When the issue changes on GitHub,
  its title and body are copied to the card. A local edit to the card stays
  until the issue changes again.
- A card whose issue closes moves to Done, unless a run is working on it.
- A card that reaches Done closes its issue once, with a comment naming the
  run and its PR. If the issue is reopened, the card goes back to Backlog.
  A PR made for an issue's card says `Closes #N`, so merging it on GitHub
  closes the issue, and the next sync moves the card to Done.
- A card made in the app (`POST /api/projects/:p/tasks`) opens an issue with
  the label. If that fails, the card is marked `issue_pending: true` and the
  next sync tries again.

Only cards whose `source_url` is an issue of this repo are linked. An inbox
card that points at a PR or at another repo is left alone. The sync keeps its
bookkeeping in the card's front matter (`issue_updated_at`,
`issue_closed_at`). `gh` runs on this Mac, so ssh-hosted projects sync the
same way.

## Scheduled cards

A card with an enabled `schedule` is dispatched by the app itself each time
the cron falls due (`projects/schedule.ts`, started after the engine). It is
the same run a manual Dispatch starts: the card's kind and runner, the
project's settings, preflight and secrets, the move to `doing`, the merge mode.
The card's column doesn't gate it, so a recurring card in Done goes back to
`doing` on its next firing. Set it from the card sheet (presets for every N
minutes or hours, daily and weekly at a time, or a custom cron) or by hand in
the card file. The sidebar's **Scheduled** page (`/scheduled`) draws today on
a 24-hour line (what ran, what needed you, what fires later today), then lists
every scheduled card across projects in one table with an On/Off switch, its
last 7 runs and its next firing; a row opens the card in a sheet with Run now
and the schedule editor. Its "Schedule" button opens the New work dialog in
**Recurring** mode: that creates the
card and saves the schedule switched on (plus the runner, if overridden)
instead of dispatching it, so the first run happens at the next due time.

- Cron: `min hour dom month dow` with `*`, numbers, lists, ranges and steps;
  day of week 0–7 (0 and 7 are Sunday). When both day of month and day of
  week are restricted (neither starts with `*`), either one matching is
  enough. Times are the server machine's local time zone; one-minute
  granularity (`ui/src/shared/cron.ts`).
- Every 30 s the scheduler reads the cards of every registered project. For
  an enabled, valid schedule the next due time is the first match after
  `max(schedule_last_at, schedule_since)`. A hand-written schedule with
  neither gets `schedule_since` stamped on first sight and counts from then.
- When due, it dispatches, or records `skipped: run <id> still active` if the
  card already has an active run (runs never stack), or `failed: <message>`
  if dispatch throws. Each case sets `schedule_last_at`, so a due time fires
  once. After downtime an overdue schedule fires once; missed firings are not
  backfilled.
- A disabled, missing or invalid schedule, or an unparseable card, never
  fires. A project that can't be reached is logged (`[schedule]`) and skipped;
  ticks never overlap.
- Turning a schedule off keeps the cron. Changing the cron or switching it on
  stamps `schedule_since`, so nothing fires for the time it was off.

## Trust model

On the `local` host, agents run as the same OS user as the factory: they can
read `$FACTORY_HOME`, the other repos and (with the keychain unlocked) ask
for anything that user can. Secret grants, the agent-port split and run
tokens are policy that keeps well-behaved agents in their lane, not
isolation. For real isolation run agents on an ssh host (another user or
machine) or in a sandboxed harness. A host's `repair:` commands run outside
any harness, as that user, so only a hand edit of `hosts/<name>.md` sets
them: the hosts API neither sets nor clears them.

## Server layout (`ui/server/`)

| Path | Owns |
|---|---|
| `main.ts` | HTTP server, static files, wiring of services. |
| `core/` | `paths`, `md` (front matter + atomic write), `http` (router, guards), `bus` (SSE), `services.ts` (interfaces every module codes against). |
| `hosts/` | `HostService`: hosts registry + `exec`/`spawn`/file ops over local or ssh. |
| `harness/` | One adapter per harness: command line, stream parser, resume. |
| `engine/` | `EngineService`: preflight, worktrees, step loop, verdicts, goal loop, runs. |
| `projects/` | `ProjectService` + `TaskService` + `BacklogService` + `SchedulerService`: registry, onboarding, `.factory` files, backlog CRUD, GitHub issues sync, scheduled cards. |
| `secrets/` | `SecretService`: keychain values, grants, requests, audit, redaction. |
| `inbox/` | `InboxService`: GitHub notifications via `gh`. |
| `usage/` | `UsageService`: per-harness limits. |
| `update/` | Self-update under the LaunchAgent: fast-forward the factory checkout after a merge, rebuild, restart. |

Antigravity runs through the `agy` CLI (`agy -p … --output-format stream-json`; `--mode plan` for read-only turns, `--dangerously-skip-permissions` for write turns, `--conversation <id>` to resume). A `harness.antigravity.command` template in `settings.md` overrides that for other agy versions.

Claude Code runs as `claude -p … --output-format stream-json`, with `--permission-mode plan` on read-only turns (preflight) and `acceptEdits` on write turns. Nobody can approve a prompt in `-p` mode, so every turn passes exactly one `--allowedTools=` value, built in `harness/claude.ts` from:

1. the built-in tools for the turn kind: `Read,Glob,Grep` on read-only turns, `Bash,Read,Edit,MultiEdit,Write,Glob,Grep,TodoWrite` on write turns;
2. the Claude Docs **read** tools, on both kinds: `mcp__claude_ai_Claude_Docs__read`, `__query` and `__guide`, so a step can open a Claude Docs link. The tools that create, edit, publish or delete artifacts (`batch`, `update`, `create`, `delete`, also `export`) and the whole-server rule `mcp__claude_ai_Claude_Docs` are never allowed by default;
3. the project's `allowed_tools["claude-code"]` from `.factory/project.md`, appended on both turn kinds. Entries are passed as written: a whole MCP server (`mcp__<server>`), one MCP tool (`mcp__<server>__<tool>`) or a built-in such as `WebFetch`. Duplicates are dropped; entries that are empty or contain a comma are ignored; a malformed value is ignored like `harness_args`. Other harnesses ignore `allowed_tools`.

`harness_args` still go at the end of the command line; use `allowed_tools`, not a second `--allowedTools` in `harness_args`.

Every Claude Code turn also runs with `CLAUDE_CODE_ARTIFACT=1` (`CLAUDE_TURN_ENV` in `harness/claude.ts`, merged under the run env by `engine/turn.ts`). `claude -p` leaves the built-in `Artifact`, `ArtifactComments` and `ArtifactData` tools off unless that is set, and only they can read a `claude.ai/…/artifact/…` link that is not a Claude Docs doc: an HTML page, a Design canvas, a deck. With it, steps read any artifact the logged-in account can open, as an interactive Claude Code session does; reads (`list`, `read`, a file `path`) need no allow rule and work in plan mode too. Publishing or deleting still needs permission, which nobody can give in `-p`, so a run cannot change an artifact. Setting `CLAUDE_CODE_DISABLE_ARTIFACT=1` in the server's environment still turns the tools off.

`ui/src/shared/model.ts` holds every type that crosses HTTP. `bin/factory`
is the CLI agents call (Python, stdlib only, so it runs on any ssh host).
`skills/` holds the markdown skills inlined into prompts. `templates/project/`
is what onboarding writes into a repo.

## HTTP API

Two listeners (`main.ts`, `handleApi(…, {scope})`):

- **Main port** (`FACTORY_PORT`, default 4317): the UI and every `/api/*`
  route below except `/api/agent/*`, which is a 404 there. It binds
  `FACTORY_HOST` (default `0.0.0.0`; set `127.0.0.1` for local only) so you
  can open it from another device over Tailscale, but it answers only
  loopback peers (127.0.0.0/8, `::1`) and Tailscale peers (100.64.0.0/10,
  `fd7a:115c:a1e0::/48`, IPv4-mapped forms included). Any other peer, and a
  peer whose address is unknown, gets an empty 403, static files included.
  The API has no login, so this filter is what keeps LAN and public Wi‑Fi
  neighbours out. Anyone your tailnet ACLs let reach this machine can use
  it. Don't put `tailscale serve` or `tailscale funnel` in front of it:
  proxied requests arrive from 127.0.0.1 with a `*.ts.net` Host, so the
  guards would let them through (with Funnel, from the whole internet).
- **Agent port** (`FACTORY_AGENT_PORT`, default main + 1): only
  `/api/agent/*`, and every request needs the run's `x-factory-run-token`
  (401 without one). Everything else is a 404. `FACTORY_URL`, the ssh
  reverse tunnel (`-R p:127.0.0.1:p`) and `HostConn.serverUrl()` all use
  this port, so neither agents nor other users of an ssh host can reach
  the UI API through them. It is always bound to 127.0.0.1.

Host header (DNS-rebinding guard, `hostAllowed`; anything else is a 421): on
the agent port it must be `127.0.0.1`, `localhost` or `[::1]`. On the main
port it may also be any IPv4 or bracketed IPv6 literal, any `*.ts.net` name
(MagicDNS), or a name listed in `FACTORY_ALLOWED_HOSTS` (comma-separated,
exact, case-insensitive; e.g. `FACTORY_ALLOWED_HOSTS=macbook` for
`http://macbook:4317`), each with or without `:port`. Mutations on the main port
need `content-type: application/json` (forces a CORS preflight a foreign
page can't pass). A run token stops working once its run is done, failed
or cancelled.

```
GET    /api/state                                   projects, hosts, harnesses, counts
GET    /api/events                                  SSE: {type, ...} see model.ts BusEvent
GET    /api/hosts            POST /api/hosts         PATCH/DELETE /api/hosts/:name
POST   /api/hosts/:name/check
GET    /api/projects         POST /api/projects      (onboard)
GET    /api/projects/:p      PATCH /api/projects/:p  DELETE /api/projects/:p
POST   /api/projects/inspect                        {host, path} → what onboarding found
GET    /api/projects/:p/settings  PUT …              .factory/project.md front matter
GET    /api/projects/:p/files?path=…  PUT …          read/write a .factory/*.md file
GET    /api/projects/:p/steps
GET    /api/projects/:p/backlog                    BacklogSyncStatus (GitHub issues sync)
POST   /api/projects/:p/backlog/sync               sync now → BacklogSyncStatus
GET    /api/projects/:p/tasks  POST …
PATCH  /api/projects/:p/tasks/:t                    {status?, order?, title?, ..., schedule?}; moves cards.
                                                     schedule: {cron, enabled} sets it (400 with the parser's message
                                                     on a bad cron, file unchanged); null removes every schedule* key
DELETE /api/projects/:p/tasks/:t
POST   /api/projects/:p/dispatch                    DispatchRequest → RunSummary
POST   /api/projects/:p/preflight                   DispatchRequest → PreflightResult (no run)
GET    /api/runs?project=&state=                    RunSummary[] (each with cost: RunCost)
GET    /api/runs/:id                                RunDetail (cost === run.cost)
GET    /api/runs/:id/events?after=N                 RunEvent[]
GET    /api/runs/:id/files/:name                    a step output
GET    /api/runs/:id/screenshots/:output/:name      a kept screenshot (RunDetail.screenshots lists them); type sniffed, nosniff
POST   /api/runs/:id/{pause,resume,cancel,approve,reject,message}
GET    /api/secrets          POST /api/secrets       PATCH/DELETE /api/secrets/:name
GET    /api/secrets/requests
POST   /api/secrets/requests/:id/grant {value?, grants}   POST …/deny
POST   /api/agent/secrets/need {name, why}          → {status: granted|pending|denied, request?}   (agent port only)
GET    /api/inbox            POST /api/inbox/sync
POST   /api/inbox/:id/{read,done,task,send}
GET    /api/usage            POST /api/usage/refresh     UsageReport: harnesses, byProject[{usd, tokens}], spend
GET    /api/dictation        → DictationStatus (whisper-cli and the model installed?)
POST   /api/dictation {audio: base64 16 kHz mono WAV, language?: "auto"|"en"|"fr"…}  → {text, language, ms}
```

**Cost and spend.** Every `RunSummary` (in `/api/runs`, `Task.run`, dispatch and run
actions) carries `cost: RunCost = { usd, tokens }`, summed from the run's `usage` events
(`RunDoc.cost_usd`, `RunDoc.tokens`); `null` means unknown. `RunDetail.cost` is the same
object. The figure is the harness's own estimate: Claude Code's `total_cost_usd` is an
API-equivalent price, not the subscription bill, so the UI labels it "est.". Codex and
Antigravity report tokens only (`usd: null`). `UsageReport` adds `byProject[].usd`
(projects ranked by usd, then runs, then name) and
`spend: { today, week, total, unpricedRuns }`: a run's whole cost counts on its
`started_at`, "today" is the server's local day, "week" the last 7×24 hours, and
`unpricedRuns` counts runs with tokens but no price. The report is built from
`engine.list()` alone (no per-run `engine.get`). Shown on the Runs table (Cost column),
board cards and the card sheet, the Run page header, the Usage page (spend tiles,
by-project bars) and the sidebar ("$X this week"). The sidebar meter shows each
harness's most-used window (all windows in its tooltip), and Dispatch shows the selected
harness's tightest limit, ember at 80%+.

**Dictation** (`ui/server/dictation`, `ui/src/components/Dictate.tsx`). The mic beside a
job's text fields (New work's "What to do" and "Done when", the card body editor, the
run's message and reject dialogs) records in the browser, converts the clip to 16 kHz
mono WAV there, and posts it to the server, which runs `whisper-cli` (whisper.cpp,
Metal) on it with a local model and returns the text; the words go in at the caret.
Nothing leaves the machine. Each clip spawns `whisper-cli` (the model loads in about
0.3 s), so no memory is held between dictations; clips run one at a time. The default
model is `$FACTORY_HOME/models/ggml-large-v3-turbo-q5_0.bin` (574 MB, about 850 MB
resident while it runs, multilingual with language detection);
`scripts/setup-dictation.sh` installs both. Override with `FACTORY_WHISPER_MODEL` and
`FACTORY_WHISPER_BIN`. The mic stays hidden until `GET /api/dictation` says it is set
up. Browsers only allow the microphone on https or localhost, so over the tailnet it
needs `tailscale serve` (https).
