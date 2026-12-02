---
runner: claude-code/opus/high
merge: pr
base_branch: main
max_iterations: 4
goal_max_iterations: 8
preflight: agent
secrets: []
backlog: local
backlog_label: factory
---

# Factory settings for this project

The factory app reads the front matter above. Change it here or in the app
(Project settings).

- `runner`: default `harness/model/effort` for every step whose runner is
  `inherit`. A task's `runner:` and a dispatch override win over it.
- `merge`: `pr` (push and open a PR), `pr-auto` (also turn on auto-merge),
  `pr-merge` (open the PR and squash-merge it right away, for repos without auto-merge),
  `local` (fast-forward `base_branch`). In the PR modes the engine pushes the
  branch after each step that has commits and opens a draft PR on the first
  push; it is marked ready at merge. In every mode, a conflict with the latest
  base at merge time is resolved by a fresh agent session (up to 2 tries)
  before the run needs you.
- `max_iterations` / `goal_max_iterations`: how many times a failing verdict
  may send a task / goal run back to its `on_fail` step before it needs you.
- `preflight`: `agent` asks a short read-only agent turn which secrets a task
  needs before the run starts; `declared` only checks the `secrets:` lists.
- `secrets`: names every run of this project needs (values live in the
  factory app's keychain, never here).
- `backlog`: `local` (cards are the files in `.factory/backlog/`) or `github`
  (also the repo's GitHub issues: open issues labelled `backlog_label` become
  cards, cards made in the app open an issue, and closing one closes the
  other). The app syncs about once a minute.
- `backlog_label`: the issue label that marks an issue as a factory task.
- `harness_args` (optional): extra CLI args per harness, e.g.
  `harness_args: {claude-code: ["--add-dir", "../shared"]}`.
- `allowed_tools` (optional): extra tools Claude Code turns may use without a
  prompt, merged into the one `--allowedTools` value of read-only and write
  turns alike, e.g. `allowed_tools: {claude-code: ["mcp__figma", "WebFetch"]}`.
  `mcp__<server>` allows a whole MCP server, `mcp__<server>__<tool>` one tool.
  By default only the built-in tools and the Claude Docs read tools are
  allowed; nothing that writes, publishes or deletes artifacts. Claude turns
  can also read any claude.ai artifact link (pages, Design canvases, decks)
  through the built-in Artifact tool, which the factory turns on for them.
