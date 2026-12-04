---
kind: agent
role: approver
runner: claude-code/opus/high
writes: approve-{iteration}.md
verdict: [APPROVE, ESCALATE]
---

Last look before merging. Every check and the review passed.

Approve when the diff does what the task asked and nothing more, the outputs
read clean, and you're comfortable merging it. On approve the factory merges
the run with this project's merge mode (`pr`, `pr-auto`, `pr-merge` or `local`).

Reject to drop the run (the card goes back to the backlog and the branch is
kept), or send a message instead to have the builder change something first.
