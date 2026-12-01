# Done when

The review step (`04-review.md`) walks this file on every run, as a fresh
reviewer, plus a goal task's own `## Done when`. Every `- [ ]` line is one
item to check with evidence; the text under an item is how to judge it. An
item that only applies to some changes says when; if it doesn't apply, check
it with `n/a` and why. A review item fails on any blocking finding (file and
line, what is wrong, what would fix it); nits go in the notes and don't fail
it.

Edit this file to make it this project's own: add the review areas the
project needs (security, API compatibility, UI, data migrations…), each with
when it applies and what to look for.

## Gates

- [ ] The project's checks pass on the current HEAD (`factory check` ends with `CHECKS PASS`)
- [ ] All work is committed on the run's branch and the worktree is clean
- [ ] No secret, token or credential appears in the diff, the commits or the outputs

## Review

- [ ] Scope: the change does what the task (or the accepted scope in `intake.md` and `spec.md`) asks, and nothing outside it
- [ ] Code review: no blocking findings on correctness and maintainability
  - logic errors, unhandled errors and edge cases on the changed paths
  - broken contracts between modules (callers, types, formats the change affects)
  - concurrency and resource handling (leaks, locks, cleanup) where the code touches them
  - the change follows the repository's conventions and existing patterns
- [ ] Tests: new or changed behavior is covered; no test was weakened, skipped, deleted or special-cased to pass
- [ ] Security (when the change touches authentication, authorization, secrets, untrusted input or network exposure): no blocking findings
  - access checks on every new or changed entry point
  - secrets never logged, returned in errors or written to disk in clear
  - untrusted input validated; no injection through queries or shell commands
- [ ] Docs: user-facing docs or help text are updated where the behavior they describe changed
