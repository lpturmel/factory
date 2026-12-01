---
# Optional settings per review lane, keyed by the section heading in lowercase
# (`## Security` → security). Leave a lane out to use the review step's runner and
# review every change.
#   runner: harness/model/effort for this lane's session
#   paths:  glob patterns; the lane only runs when the diff touches one of them
#           (otherwise its items pass as n/a without a session)
# reviews:
#   security: { runner: codex/default/xhigh, paths: ["src/auth/**", "src/api/**", "**/*.sql"] }
---

# Done when

The review step (`03-review.md`) walks this file on every run. Each `##`
section below is a **review lane**: its own fresh session, run at the same
time as the others, that checks only that section's items. A goal task's
`## Done when` gets a lane of its own. The review passes only when every lane
passes.

Every `- [ ]` line is one item to check with evidence; the text under an item
is how to judge it. An item that only applies to some changes says when; if it
doesn't apply, check it with `n/a` and why. A review item fails on any blocking
finding (file and line, what is wrong, what would fix it); nits go in the notes
and don't fail it.

Edit this file to make it this project's own: add a `##` section for each
review the project needs (API compatibility, UI, data migrations…), each with
when it applies and what to look for, and tune lanes in the front matter.

## Gates

- [ ] The project's checks pass on the current HEAD (`factory check` ends with `CHECKS PASS`)
- [ ] All work is committed on the run's branch and the worktree is clean
- [ ] No secret, token or credential appears in the diff, the commits or the outputs

## Code

- [ ] Scope: the change does what the task (as scoped in `spec.md`) asks, and nothing outside it
- [ ] Correctness: no blocking findings
  - logic errors, unhandled errors and edge cases on the changed paths
  - broken contracts between modules (callers, types, formats the change affects)
  - concurrency and resource handling (leaks, locks, cleanup) where the code touches them
  - the change follows the repository's conventions and existing patterns
- [ ] Tests: new or changed behavior is covered; no test was weakened, skipped, deleted or special-cased to pass
- [ ] Docs: user-facing docs or help text are updated where the behavior they describe changed

## Security

- [ ] Security (when the change touches authentication, authorization, secrets, untrusted input or network exposure): no blocking findings
  - access checks on every new or changed entry point
  - secrets never logged, returned in errors or written to disk in clear
  - untrusted input validated; no injection through queries or shell commands
