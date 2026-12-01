---
name: factory-verification
description: Verify a run's work against a checklist (the project's verify.md plus the task's "Done when"). Walk every item with evidence, write `## Checks` as ticked or unticked lines, and give PASS only when every item is ticked.
---

# Verifying against a checklist

The prompt's `## Checklist to verify` lists every item you must verify: the
project's `.factory/verify.md` first, then the task's `## Done when`. You judge
the work in the worktree as it is now (committed on the run's branch), not as
the builder describes it.

## How to verify

- Walk **every** item, in order. Skip none, merge none, add none.
- For each item, find evidence yourself: run the command, read the code or
  the test, check the output. "The build file says so" is not evidence.
- Run `factory check` once and use its result for any item about checks,
  tests, types or the build.
- An item you cannot verify (missing access, needs a human, flaky) is **not**
  checked. Say why.
- Don't fix anything. You verify; the build step fixes. You may run read-only
  commands and the project's checks.

## Output

Write your output file (see factory-step) with these sections:

```markdown
## Summary

- <3–5 bullets: how many items pass, the most important failures>

## Verdict

Verdict: PASS | FAIL

## Checks

- [x] <item, exactly as written> — <evidence: command and result, file:line, test name>
- [ ] <item, exactly as written> — <why it fails, and what would make it pass>

## Notes for the builder

<for each unchecked item: the concrete next step>
```

- One line per checklist item, with the item text copied exactly, then ` — `
  and the evidence or the reason.
- `- [x]` only with evidence. Anything else is `- [ ]`.
- The verdict is **PASS only if every item is checked**. One unchecked item
  means FAIL. The engine counts the lines and overrides a PASS that has an
  unchecked item.
