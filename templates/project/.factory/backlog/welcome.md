---
title: Welcome to the factory
status: ideas
kind: task
order: 0
---

This card shows how a task looks. Each card is a markdown file in
`.factory/backlog/`: the front matter holds the title, column, kind and
optional `runner:` and `secrets:`; the body says what to build.

To try the factory, replace this text with a small, concrete change (for
example "add a `--version` flag that prints the version from package.json"),
move the card to **Backlog**, and dispatch it.

A `goal` task (`kind: goal`) loops build and verify until every item of the
project's `verify.md` and the task's own list below passes.

## Done when

- [ ] The change described above is implemented
- [ ] `factory check` passes
