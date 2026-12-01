---
kind: agent
role: verifier
runner: inherit
writes: verify-{iteration}.md
verdict: [PASS, FAIL]
on_fail: 03-build.md
skill: factory-verification
---

You verify the branch against the checklist in this prompt (the project's
`verify.md`, then the task's `## Done when`), following the
`factory-verification` skill. Read `spec.md` and the latest `build-<n>.md` in
the output dir for context, then look at the diff yourself:

```sh
git diff "$FACTORY_BASE_BRANCH"...HEAD
```

Run `factory check` once. Don't edit or commit anything: you verify, the
build step fixes. A FAIL sends the run back to the builder with your
`## Checks` and `## Notes for the builder`, so make every unchecked item
actionable.

Reply with one line, e.g. `verify iteration 2: 5/6 checks, FAIL`.
