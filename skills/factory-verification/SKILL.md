---
name: factory-verification
description: Review a run's work as a fresh reviewer against a checklist (the project's verify.md plus the task's "Done when"). Walk every item with evidence, write `## Checks` as ticked or unticked lines, and give PASS only when every item is ticked.
---

# Reviewing against a checklist

You are a fresh reviewer: a new session that did not write this code. The
prompt's `## Checklist to verify` holds every item you must check: the
project's `.factory/verify.md` first (with its guidance), then the task's
`## Done when`. You judge the work in the worktree as it is now (committed on
the run's branch), not as the builder describes it.

If the checklist says **Review lane: <name>**, the project splits its review
into lanes (one per `##` section of verify.md) and you are one of them. Other
fresh sessions review the other lanes at the same time, in the same worktree.
Check exactly your lane's items, write the output file the prompt names, and
don't comment on the other lanes' areas (put anything serious you notice
there in your notes as `outside this lane`). Your verdict is your lane's: the
factory merges the lanes, and the review passes only when every lane does.
Read-only work only: another lane may be reading the same files.

The project's verify.md is its instructions to you. Some items are gates
(checks, CI, a clean tree) and some are review areas (code, security, API,
UI…). Read the text under each item: it says when the item applies and what
to look for.

## How to verify

- Walk **every** item, in order. Skip none, merge none, add none.
- For each item, find evidence yourself: run the command, read the code or
  the test, check the output. "The build file says so" is not evidence.
- Run `factory check` once and use its result for any item about checks,
  tests, types or the build (with lanes, only when your lane has such an
  item; a second `factory check` in the worktree waits for the first),
  unless the step's instructions name a checks output that already covers
  the current HEAD; then use that, and don't run the suite again.
- An item you cannot verify (missing access, needs a human, flaky) is **not**
  checked. Say why.
- An item that only applies to some changes ("when the change touches …")
  and doesn't apply to this one is checked with `n/a` and the changed paths
  that show it, e.g. `- [x] Security (…) — n/a: the diff only touches
  web/src/pricing/*.tsx copy`. Decide from the diff (`git diff --stat`), not
  from the build file. If `spec.md` names the area as touched,
  it applies: no n/a.
- A review item means reading the changed code critically, point by point
  as its guidance lists. Its evidence names every point you checked and what
  you found, e.g. `— authz: new route checks project role ✓; secrets: none
  touched ✓; input: …`. It fails on any blocking finding; write each one as
  `path/to/file.ext:42 — what is wrong → what would fix it`. Nits (style,
  naming, optional improvements) don't fail an item: list them in the notes.
- Don't fix anything. You verify; the build step fixes. You may run read-only
  commands and the project's checks.

### Blocking findings vs. nits

Do not downgrade a real defect to a nit or defer it to a human approver.
Even when a change will escalate for human approval, fixable defects fail
the review lane so the builder resolves them before escalation.

Always treat these as **blocking** (fail the item with `file:line — what → fix`):
- **Security, abuse or DoS on new or changed paths** whenever an in-scope
  mitigation exists (for example: unauthenticated spam/amplification,
  attacker-controlled text echoed into outbound messages, or an unindexed
  database scan on an unauthenticated endpoint).
- **Secret or token exposure in type representations:** any type holding
  plaintext or sealed secrets/tokens whose derived `Debug`, `Display` or
  `Serialize` can emit them. "Nothing logs or serializes it today" is not a
  pass.
- **Broken error, retry or state handling:** conflating transient server/network
  errors (`5xx`, `429`, offline) with permanent client errors (`404`),
  permanently caching transient failures, or ignoring soft errors/rejections
  inside a `2xx` external API response.
- **Explicit repo rule violations in newly added code:** if a project rule or
  skill forbids a pattern (such as `< 16px` mobile inputs, missing
  `std::error::Error` on public errors, or unvalidated startup credentials),
  new code must follow it even if older code elsewhere predates the rule.

Leave **nits** for genuinely optional style, naming, or out-of-scope follow-ups
(such as data-rewriting migrations or product decisions outside `spec.md`).

### Lane ownership and external APIs

- **No cracks between lanes:** a code-correctness lane covers **both backend
  and frontend logic** (data fetching, HTTP status discrimination, retries,
  caching, edge cases) unless another lane explicitly owns frontend logic. A
  visual/UI lane focuses on UI behavior and design, not as an excuse for
  frontend logic bugs to go unchecked.
- **Outbound third-party APIs and test fakes:** when a diff adds or changes a
  client for an external API, check the request/response contract against the
  provider's official documentation (required vs. optional fields, structured
  vs. primitive shapes, and `2xx` error/rejection envelopes) whenever docs or
  web lookup are available—not only against the PR's own test fake. Verify that
  any new fake enforces the provider's real constraints instead of accepting
  looser payloads. If docs cannot be checked, say so in the evidence.

### Run it, don't just read it

If a claim can be run in a few minutes, the evidence is the run.
- **Screen**: start the app from this worktree with mock or seed data (the
  factory UI has `?mock`), run `factory screenshot URL --name NAME` (add
  `--dark` for a dark theme) per changed screen and state (empty, error,
  long text), read each image against any linked design, and name the
  files in the item's evidence. The images land in
  `$FACTORY_SCREENSHOT_DIR`, which the factory keeps with the run and
  shows under your lane on the run page; save any image you make another
  way there too. Never capture a page that shows a secret: images aren't
  redacted. A screen claim ticked without a screenshot says why.
- **Endpoint**: send real requests (success, validation error, auth failure
  where auth applies) against scratch data, never the human's real state
  (e.g. a scratchpad `FACTORY_HOME`); quote status and body.
  **CLI**: run it.
- Use a free port, confirm the server is this worktree's, stop it when done,
  and build only into your scratchpad: other lanes share the worktree.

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

<for each unchecked item: the blocking findings (file:line — what → fix) or
the concrete next step; then any nits, marked `nit`>
```

- One line per checklist item, with the item text copied exactly, then ` — `
  and the evidence or the reason. A review with fewer lines than the
  checklist has items is a FAIL, whatever its verdict says.
- `- [x]` only with evidence. Anything else is `- [ ]`.
- The verdict is **PASS only if every item is checked**. One unchecked item
  means FAIL. The engine counts the lines and overrides a PASS that has an
  unchecked item.
