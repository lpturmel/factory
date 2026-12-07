# Factory v4

A fast, signal-first local orchestrator for running coding agents (Claude Code, Codex, Antigravity) across your local and GitHub repositories.

## What's inside

- **Fast onboarding**: point at a local git repo or paste `owner/repo` (Factory clones it), choose **Local Markdown** or **GitHub Issues (`factory` label)** two-way sync, and auto-detect named checks + visual/UI app screenshots.
- **Manual or Ask Agent backlog**: write tasks yourself or brainstorm in a read-only project chat that drafts structured Normal Tasks or Goal Loops.
- **Fixed, zero-bloat state machine**: `Spec → Build → Named Checks → Higher-Model Review → Auto-Merge | Ready for Human Review`.
  - **Normal Task**: straightforward changes — Spec Writer classifies `auto-merge` vs `human-review`, Builder implements, deterministic named checks catch errors before spending a Reviewer turn, Reviewer checks spec + tests (and can downgrade `auto-merge` → `human-review` if the diff grew risky).
  - **Goal Loop**: repeats `Build ↔ Checks ↔ Review` until every item in `.factory/verify.md` + task `## Done when` passes.
- **Visual / UI app screenshots**: captured via `factory screenshot`, displayed directly in the Factory UI (Overview previews + Run Detail gallery & lightbox) and embedded in GitHub PRs via a clean orphan `factory-screenshots` branch.
- **Signal-first UI**: Overview surfaces green *Ready for Your Review (passed — scope check)* cards, amber *Needs Input / Blocked*, and live runs; failed named checks show concise extracted error excerpts instead of walls of logs, with inline diff inspection.

## Run

```bash
bun install
bun run start          # enforces main branch, builds UI, listens on 0.0.0.0:4317 (loopback + Tailscale), auto-rebuilds & restarts on merges in main
```

Open `http://127.0.0.1:4317` locally or `http://<tailscale-ip>:4317` / `http://<machine>.<tailnet>.ts.net:4317` over Tailscale (LAN/public peers are rejected with 403). Set `FACTORY_HOST=127.0.0.1` for local-only, or `FACTORY_ALLOWED_HOSTS=macbook` to allow a short MagicDNS name.

To run continuously at macOS login (LaunchAgent, always from `main`, auto-rebuilds & restarts on merges in `main`):

```bash
bun run login:install
bun run login:status
```

For development with hot reload:

```bash
bun run dev
```

## Verify

```bash
bun run typecheck
bun test
bun run build
```

Factory v3 is archived on branch `archive/v3` (tag `v3-final`).

## Iteration and recovery

Builders keep their session across attempts and run focused tests. Factory runs the named checks and owns the push and CI gate. A follow-up review starts independently with the previous reviewed commit and findings. It checks the new diff and revisits evidence affected by the changes. Goal runs freeze the spec checklist, task criteria and project `.factory/verify.md` together. A review must account for each goal item once.

Factory asks once for a corrected response when a stage returns incomplete output. A confirmed PR conflict sends the existing Builder back to merge the latest base, resolve conflicts and commit. Factory reruns the gates and preserves human approval requirements. An unchanged conflicting commit or the iteration limit stops recovery. A missing prerequisite, infrastructure failure during push or exhausted timeout pauses the affected stage. Repair the environment and use Resume without guidance to retry that stage. A quota error with a known reset time resumes automatically, including after a server restart. An unknown reset time requires manual resume. Repeating the same failure on the same tree pauses the loop for diagnosis.

Named checks default to a one-hour wall limit and a 15-minute silence limit per command. Override either in the YAML front matter of `.factory/project.md` using positive seconds.

```yaml
check_timeout_seconds: 3600
check_idle_seconds: 900
```

Factory retries timeouts once with both budgets doubled. It reuses successful checks only within a running loop on a clean, unchanged tree and base with matching check commands, project scripts and supplied environment. Restarting clears this in-memory cache. GitHub CI remains an independent gate.
