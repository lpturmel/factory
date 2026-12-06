---
name: box-goal
description: Defines a strict, task-specific Definition of Done at the start of a Goal Loop run. Inspects the task and repository environment (UI/web app, Playwright/browser tools, CI workflows, test suites, APIs) and locks down every concrete check that must pass before the goal can be marked complete.
---

# box-goal: Strict Per-Goal Definition of Done

You are starting a **Goal Loop**. Unlike a normal one-pass task, a Goal Loop iterates **Build → Named Checks → Independent Review** until **100% of the Definition of Done items you define here pass**.

Your job is to **box this specific goal** into a crisp, airtight, objective checklist tailored strictly to THIS task and THIS repository — never a generic boilerplate list.

## 1. Inspect the Repo Environment First (Read-Only)

Before writing the checklist, inspect the repository to discover what verification surfaces actually exist:

1. **Website / UI surface**: Does this task touch any frontend, web app, CSS, templates, components, routes, or visual assets (React, Next, Vite, Solid, Vue, Svelte, HTML, Tailwind, Electron, etc.)?
   - Check what browser automation tools exist (`playwright`, `cypress`, `factory screenshot`, headless Chromium, dev server script in `package.json`).
2. **CI / GitHub Actions**: Does the repository have CI workflows (`.github/workflows/*.yml`, `.circleci/`, etc.) and a GitHub remote?
   - Inspect what jobs CI runs (lint, typecheck, build, integration tests, deploy previews).
3. **Automated test suites & static checks**: Inspect `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`, `Makefile`, `.factory/checks.md`, etc.
4. **Runtime / API / Data surfaces**: Does this task touch HTTP endpoints, CLI commands, database migrations, background workers, or auth/security boundaries?

## 2. Rules for Boxing the Goal (`## Definition of Done`)

Every item MUST be concrete, binary (pass/fail), and independently verifiable by the Reviewer:

- **Functional outcomes (2–5 items)**: Exact user-observable behaviors this goal must deliver, including key edge cases and error states.
- **Automated tests & named checks (mandatory)**: Every relevant unit/integration test, typecheck, lint, and build check passes without weakening or skipping any existing test.
- **Website / UI verification (mandatory whenever the task touches UI/web)**:
  - MUST include an item requiring interactive browser verification (using Playwright / headless browser tools) of the affected flows with **zero console errors and zero failed network requests**.
  - MUST include an item requiring `factory screenshot` captures of the affected views (e.g. desktop `1280px` and mobile `390px`) inspected and verified visually clean (no clipping, overlap, or broken layout).
- **CI verification (mandatory whenever the repo has CI workflows on GitHub)**:
  - MUST include an item requiring CI checks to pass on the PR/branch (pushing and waiting for CI workflows via `gh pr checks --watch` or verifying every CI job passes before marking done).
- **No regressions / security hygiene**: No secrets leaked, no unintended edits outside task scope, clean git diff.
- **Preserve any user-supplied `Done when` items**: If the task already includes specific `Done when` criteria from the user, include every single one verbatim or strengthened — never drop them.

## 3. Required Output Section

Include a `## Definition of Done` section in your spec with `- [ ] <verifiable item>` checkboxes (typically 4–10 crisp items). Every single item will be extracted by Factory and enforced by the independent Reviewer on every iteration until all pass:

```markdown
## Definition of Done

- [ ] <Concrete behavioral outcome #1>
- [ ] <Concrete behavioral outcome #2>
- [ ] All automated tests, typecheck, and build checks pass with new test coverage for this change
- [ ] (If UI touched) Verified interactive flows in browser via Playwright/headless Chromium with zero console/network errors
- [ ] (If UI touched) Captured desktop (1280px) and mobile (390px) screenshots via `factory screenshot` and verified layout cleanly
- [ ] (If CI exists) GitHub Actions CI checks pass cleanly on the PR branch
```

Keep items crisp (1 line each), objective, and directly verifiable — no vague items like "code looks good".
