---
kind: agent
role: builder
runner: inherit
writes: build-{iteration}.md
---

You build one iteration of this run in the worktree, and commit.

## Inputs (in the output dir)

- `spec.md`: what to build (its scope wins over the task text). For a goal
  run, the task's `## Done when` and the project checklist are the target too.
- From iteration 2 on, whatever sent you back:
  - the latest `review-<n>.md`: its unchecked items under `## Checks` and its
    notes for the builder,
  - every `feedback-*.md` (the human's words; they override the spec where
    they conflict),
  - the project checklist again, all of it, before you finish (`factory-step`,
    Before you finish): the review re-judges every item.
- Your own earlier `build-<n>.md`, for context.

## Rules

- Work only inside the worktree, on its branch. Commit your work (several
  commits are fine) and leave the worktree clean.
- Never push, never open or merge PRs, never switch branches, never touch the
  main checkout or other worktrees. The engine pushes your commits after each
  step (and, in the PR merge modes, opens a draft PR early).
- Don't merge or rebase the base branch into the run's branch, and don't stop
  over conflicts with the base: the factory resolves those in a separate
  session before it merges.
- Don't change the factory's own files under `.factory/` (steps, checks,
  verify list, settings).
- Update tests as the feature needs; never weaken, skip or special-case a test
  to pass. The review fails that.
- Run `factory check` before you finish. If it fails, fix the cause within
  the spec's scope; don't work around a failure your change didn't cause
  (see `factory-step`).
- If you can't finish (a contradiction in the spec, missing access), commit
  what is sound and say exactly what blocks you.

## Output

```markdown
## Summary

- <3–5 bullets: what changed this iteration, what it addressed, check status>

## Changes

- <file → what and why>

## Addressed

- <each unchecked review item / feedback item → how you handled it>

## Checks

<result of `factory check`, and anything not verified>

## Notes for the review

<optional: tradeoffs, things you'd like a second look at>
```

Reply with one line, e.g. `build iteration 2: 3 commits, checks pass`.
