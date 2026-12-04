---
title: Let Claude Code turns read claude.ai artifacts
status: done
kind: goal
order: 6
created_at: 2026-12-02T02:58:00Z
updated_at: 2026-12-02T03:03:29Z
run: factory-20261202-0256-f315
---

Run `factory-20261202-0249-0784` (the UI redesign card) got stuck because it
couldn't open the design artifact. Each Claude Code turn starts with a fixed
list of allowed tools (`ui/server/harness/claude.ts`):

```
claude -p … --permission-mode acceptEdits --allowedTools=Bash,Read,Edit,MultiEdit,Write,Glob,Grep,TodoWrite
```

In `-p` mode there's nobody to approve a prompt, so the claude.ai connector
tools the CLI gets from the signed-in account are refused, and so is WebFetch.
The agent fell back to `curl` on the artifact URL, which only returns the
claude.ai page shell.

## What to change

- Allow MCP tools in Claude turns. Run `claude mcp list` (or `/mcp`) on this
  Mac to find the claude.ai artifacts server and its tool names. Allow that
  server's read tools by default, on read-only turns and write turns alike. A
  whole server can be allowed with an `mcp__<server>` rule.
- Add a per-project setting with more tools to allow for `claude-code`, in
  `project.md` front matter. Merge it into the single `--allowedTools` value
  instead of appending a second flag through `harness_args`.
- Never allow tools that publish or delete artifacts by default. Only read
  tools.
- If the CLI has no artifacts server at all, say so in the PR, and make the
  setting work for any MCP server the user names.

## Done when

- [ ] Claude turns pass one `--allowedTools` value: the built-in list, the
      artifact read tools, and the project's extra tools
- [ ] Read-only turns get the read tools only. Nothing that writes or publishes
      is allowed by default
- [ ] The setting is documented in `docs/architecture.md` and in the template
      `templates/project/.factory/project.md`
- [ ] `ui/test/harness/harness.test.ts` covers read-only and write turns, with
      and without extra tools
- [ ] The PR states the artifacts server name and the tool names found on this
      Mac, or that the CLI doesn't have one
