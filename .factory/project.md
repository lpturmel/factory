---
runner: claude-code/opus/medium
merge: pr-merge
base_branch: main
max_iterations: 4
goal_max_iterations: 8
preflight: agent
secrets: []
---

# Factory settings for this project

The factory app reads the front matter above. Change it here or in the app
(Project settings).

- `runner`: default `harness/model/effort` for every step whose runner is
  `inherit`. A task's `runner:` and a dispatch override win over it.
- `merge`: `pr` (push and open a PR), `pr-auto` (also turn on auto-merge),
  `pr-merge` (open the PR and squash-merge it right away, for repos without auto-merge),
  `local` (fast-forward `base_branch`).
- `max_iterations` / `goal_max_iterations`: how many times a failing verdict
  may send a task / goal run back to its `on_fail` step before it needs you.
- `preflight`: `agent` asks a short read-only agent turn which secrets a task
  needs before the run starts; `declared` only checks the `secrets:` lists.
- `secrets`: names every run of this project needs (values live in the
  factory app's keychain, never here).
- `harness_args` (optional): extra CLI args per harness, e.g.
  `harness_args: {claude-code: ["--add-dir", "../shared"]}`.
