---
kind: human
role: approver
---

Last look before merging. Every check and the review passed.

Approve when the diff does what the task asked and nothing more, the outputs
read clean, and you're comfortable merging it. On approve the factory merges
the run with this project's merge mode (`pr`, `pr-auto`, `pr-merge` or `local`).
In the PR modes the run's draft PR is already open (the engine pushed after each
step); approving marks it ready. If the base moved and conflicts, a fresh
session merges the base and resolves them first; the run only comes back to you
if it can't.

Reject to drop the run (the card goes back to the backlog and the branch is
kept), or send a message instead to have the builder change something first.
