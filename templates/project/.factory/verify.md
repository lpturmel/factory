# Done when

The `factory-verification` step checks every item below on every run (plus a
goal task's own `## Done when`). Keep items concrete and checkable.

- [ ] The project's checks pass (`factory check` ends with `CHECKS PASS`)
- [ ] The change does what the task asks, and nothing outside its scope
- [ ] New or changed behavior is covered by tests; no test was weakened, skipped or deleted to pass
- [ ] All work is committed on the run's branch and the worktree is clean
- [ ] No secret, token or credential appears in the diff, the commits or the outputs
- [ ] User-facing docs or help text are updated where the behavior they describe changed
