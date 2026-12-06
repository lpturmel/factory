import type { NamedCheck } from "../../shared/types.ts";

/**
 * Parses `.factory/checks.md`:
 *
 * ```markdown
 * ## typecheck
 * ```sh
 * bun run typecheck
 * ```
 *
 * ## tests
 * ```sh
 * bun test
 * ```
 * ```
 *
 * Also handles a legacy single ```sh block without headings as a single "checks" entry.
 */
export function parseChecksMd(content: string): NamedCheck[] {
  const checks: NamedCheck[] = [];
  const shRe = /```(?:sh|bash|shell)?[ \t]*\r?\n([\s\S]*?)```/;

  // Split by `## ` headings cleanly
  const lines = content.split(/\r?\n/);
  let currentName: string | null = null;
  let buf: string[] = [];

  const flush = () => {
    if (!currentName) return;
    const block = buf.join("\n");
    const m = shRe.exec(block);
    const cmd = (m ? m[1] : "").trim();
    if (cmd) checks.push({ name: currentName.trim(), command: cmd });
    buf = [];
  };

  for (const line of lines) {
    const h = /^##\s+(.+)$/.exec(line);
    if (h) {
      flush();
      currentName = h[1].trim();
    } else if (currentName) {
      buf.push(line);
    }
  }
  flush();

  if (checks.length > 0) return checks;

  // Fallback: single unnamed sh block
  const m = shRe.exec(content);
  if (m && m[1].trim()) {
    return [{ name: "checks", command: m[1].trim() }];
  }
  return [];
}

export function formatChecksMd(checks: NamedCheck[]): string {
  if (!checks.length) {
    return "# Checks\n\nAdd named checks below. Each `## <name>` runs independently after Build.\n";
  }
  const parts = ["# Checks", ""];
  for (const c of checks) {
    if (!c.name.trim() || !c.command.trim()) continue;
    parts.push(`## ${c.name.trim()}`);
    parts.push("```sh");
    parts.push(c.command.trim());
    parts.push("```");
    parts.push("");
  }
  return parts.join("\n");
}

/** Parses `.factory/verify.md` checklist items (`- [ ] ...` or `- [x] ...`). */
export function parseVerifyMd(content: string): string[] {
  const items: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line);
    if (m && m[1].trim()) items.push(m[1].trim());
  }
  return items;
}

export function formatVerifyMd(items: string[], visual = false): string {
  const list = items.length
    ? items
    : [
        "All named project checks pass cleanly",
        "Changes strictly match the spec with no unintended regressions",
        "New or changed behavior is covered by automated tests",
        ...(visual ? ["UI changes visually verified across desktop and mobile screenshots with no layout issues"] : []),
      ];
  const lines = [
    "# Verification Checklist",
    "",
    "Used by **Goal Loop** runs — the loop repeats Build ↔ Review until every item passes.",
    "",
    ...list.map((item) => `- [ ] ${item}`),
    "",
  ];
  return lines.join("\n");
}
