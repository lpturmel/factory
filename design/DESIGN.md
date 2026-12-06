# Factory design language

**Implementation reference · December 6, 2026.** The [interactive Overview](index.html) is the visual reference. Compare [desktop](desktop.png) and [phone](mobile.png). All data and actions are simulated and reset on reload. The React app uses actual project pages, recorded run data and installed harnesses. Changes shows the selected build summary and labels the combined diff as run-wide. Older transcripts without iteration metadata remain run-wide. Cost includes only reported amounts. Provider meters show the actual quota window, reset time and a reason if usage is unavailable.

## What the operator should know at a glance

Factory runs coding agents across repositories. Opening it between other tasks should answer three questions in order. What can I approve? What is waiting on me? What can I leave alone?

Keep the left workspace navigation and one central queue. Put **Ready for review**, **Needs input**, **Running**, then **Recently completed** in that order. Omit empty groups. Count reviews and requests for input once each in the attention total. Filters update every group and the summary together. When nothing needs attention, say “You're caught up” and show ongoing work.

## Anatomy of a decision

- Start with the project mark and name, then the pull request or mode, age and estimated cost. Match project marks in navigation and rows. Names must remain understandable without color. Show unavailable estimates as unavailable, never as zero.
- Make the task title the strongest text in the row. Follow it with the specific reason for human review or the exact question. “Role changes affect who can invite and remove members” tells the reader what to inspect. “Scope review required” leaves them guessing.
- Give the row one clear destination. **Review** opens the evidence. Show changed files, check results, agent review, the diff and visual captures when available before offering **Approve & merge**. Keep that consequential action separate from opening a row. **Answer** opens a response field and an explicit resume action.
- Distinguish a blocked check from a question. Name the failed check, show the shortest useful error excerpt and offer **Inspect**. Keep raw logs expandable. Preserve the failure if retrying fails.
- Give running work less height. Pair the stage name and elapsed time with five segments for Spec, Build, Checks, Review and Merge. Expand to labeled results in detail. Goal loops also need iteration and checklist progress. Avoid invented percentages.
- Keep provider usage in the rail. Label the time window and show the fraction used. Real data should include reset time and freshness when available.

## Visual decisions

| Role | Value | Use |
| --- | --- | --- |
| Canvas / rail / panel | #09090B / #101012 / #151518 | One neutral panel per group, with shared row dividers |
| Divider / control edge | #2D2D32 / #38383E | Separate surfaces without shadows |
| Strong / supporting / metadata | #F4F4F5 / #C2C2CB / #A1A1AD | Titles, reasons, then context |
| Emerald | #56DFAC | Ready, passed, brand and primary action with #07261C text |
| Amber | #FFC363 | Human input required |
| Sky | #73C9FF | Current stage and focus outline |
| Rose | #FF909C | Failure or removed lines, always with a label or minus sign |

Keep inspection and project tabs transparent. Use a subdued underline on hover and a mint underline for the selected tab. Keep the selected underline steady during hover.

Use small status icons and tinted actions against neutral surfaces. Pair icons with sentence-case labels. Reserve the solid mint fill for one primary action per surface. Project colors identify repositories only. The proposed stepped F is a brand option, independent of state.

Use the system sans stack. Set the page title at 32px, group headings at 18px, task titles at 17px, navigation at 15px, reasons and actions at 14px and metadata at 13px. Use 1.5 line height for prose and 1.36 for task titles. Keep monospace for code, counts and diff figures. Use tabular numbers for changing metrics. Avoid uppercase outside short rail labels.

Use 8px control radii and 14px group radii. Start with 19px vertical and 22px horizontal row padding, 13px from heading to panel and 30px between groups. Let content increase height. Keep related metadata closer together than adjacent tasks.

## Responsive behavior

| Available width | Layout |
| --- | --- |
| Above 1060px | Fixed 240px navigation, centered queue up to 1050px, right-aligned actions |
| 861–1060px | Narrow rail to 211px, 24px outer gutters, allow header controls to wrap |
| 641–860px | Move navigation into a dismissible drawer, retain side-by-side row actions |
| Up to 640px | Stack header, controls and rows. Use a 27px title and 16px gutters. Put evidence left and action right below the reason. Allow long content to wrap. |

At small widths keep actions at least 44px tall. A drawer must close with Escape, backdrop or close button and restore focus. Give dialogs an accessible name. Keep keyboard focus visible and avoid hover-only actions. Confine horizontal scrolling to code and diffs. Preserve the selected project and scroll position on return from a run.

## Applying this beyond Overview

Project pages should separate active decisions from backlog planning. Run detail should lead with outcome and next action, then show stage evidence, screenshots and logs. Settings and secrets should use the same type scale and neutral surfaces, with clear save feedback and masked values. Preserve existing routes and capabilities during implementation. The prototype uses project links as filters and simplified dialogs for secondary pages.

Before shipping, check 320, 390, 768, 900, 1100 and 1440px, keyboard traversal and 200% zoom. Exercise long repository names, multiline questions, missing costs, offline state, failed checks and empty queues. Verify status text is readable without color and ordinary text reaches 4.5:1 contrast. Use real run data to confirm the first screen still makes the next decision obvious.

## Task pages and goal loops

Start with [Retry failed webhook deliveries](index.html#task/webhook-retries). Compare the [final iteration](goal-loop.png), [failed review](failed-review.png) and [phone layout](goal-loop-mobile.png). [Deduplicate incoming events](index.html#task/event-deduplication) shows a review in progress.

- Give each task a stable URL. Keep the title, project, current stage, iteration and next action above the evidence. Return to the same filtered queue and scroll position.
- Separate the five run stages from the goal criteria. Each stage has a written state and icon. A successful build does not prove checks passed. A passed review does not imply the branch was merged.
- Default to the latest iteration. Selecting another attempt changes the pipeline, findings, logs, patch and transcript together. Label historical attempts clearly and suppress approval there. On phones use a labeled iteration selector in place of the history column.
- Show the reviewer’s finding for every criterion, with a source location when available. Never infer a pass from missing evidence. Show skipped review after a failed check. Keep failed attempts visible after a later success.
- Keep commands and output behind expandable check names. Open the failure excerpt first. Changes shows the builder’s patch, Transcript shows time-ordered actions and tool results, and Spec preserves the agreed scope. Preserve the boundary between recorded actions and inferred explanations.
- In production, only display iteration-specific diffs if captured. The current run model exposes a run-wide diff summary. Label that scope explicitly when historical patches are unavailable. The mockup uses illustrative excerpts.

## Dispatch and agent selection

Open **Dispatch task** on Overview. Compare the [desktop dialog](dispatch.png) and [mobile dialog](dispatch-mobile.png). The plus beside Projects still adds a repository.

- Keep backlog task, execution mode and merge gate together. Show the effective harness and reasoning level for Spec, Build and Review before starting. Named checks run commands and do not need an agent selector.
- Seed each role from workspace settings. Let the operator change one value independently, copy Build to all three roles, or reset the agent fields while keeping task, mode and merge gate intact.
- Scope overrides to one run, including all goal-loop iterations. Record the resolved configuration on the run and show it under Agents on desktop and Agents and reasoning on mobile. Leave workspace defaults and project chat unchanged.
- The mockup uses sample settings and offers Claude Code, Codex and Antigravity with Low, Medium, High and Extra high reasoning. In production, derive availability and supported levels from harness metadata. Resolve a compatible model when switching harnesses. Show unavailable combinations before submission.
