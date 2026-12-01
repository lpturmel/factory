// Review lanes: the `##` sections of a project's .factory/verify.md, each reviewed by its own fresh
// session, in parallel. Optional settings per lane live in verify.md's front matter:
//
//   reviews:
//     security: { runner: codex/gpt-5.5/high, paths: ["src/auth/**", "**/*.sql"] }
//
// A verify.md with fewer than two sections that hold `- [ ]` items (and no `reviews:` key) is one
// review session, as before lanes existed.
import type { Runner } from "../../src/shared/model.ts";
import { parseRunner } from "../../src/shared/model.ts";
import { checklist, parseMd } from "../core/md.ts";

export interface Lane {
  /** Slug of the heading: `## Security` → `security`. Keys `reviews.<key>` and the lane's output file. */
  key: string;
  title: string;
  /** The lane's `- [ ]` items, in order. */
  items: string[];
  /** What the lane's reviewer reads: verify.md's text before the first `##`, then the lane's own section. */
  text: string;
  /** Overrides the review step's runner. */
  runner: Runner | null;
  /** Glob patterns (against repo-relative paths); the lane runs only when the diff touches one of them. */
  paths: string[];
  /** The lane that holds the task's `## Done when` items. */
  doneWhen: boolean;
}

export type LanePlan = { lanes: Lane[] } | { error: string } | null;

export const DONE_WHEN_KEY = "done-when";

export const laneKey = (title: string): string =>
  title.toLowerCase().replace(/[`*_]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "lane";

/**
 * The lanes of a verify.md, with the task's `## Done when` as a lane of its own. Null means one review
 * session (no lanes); `{error}` is a broken `reviews:` setting the human must fix.
 */
export function planLanes(verifyText: string | null, doneWhen: string[]): LanePlan {
  if (verifyText == null) return null;
  let data: Record<string, unknown> = {};
  let body = verifyText;
  try { const md = parseMd(verifyText); data = md.data; body = md.body; } catch (e) {
    return { error: `.factory/verify.md front matter is not valid YAML: ${(e as Error).message}` };
  }
  const configured = data.reviews != null;
  const lines = body.split(/\r?\n/);
  const first = lines.findIndex((l) => /^##\s+\S/.test(l));
  const preamble = (first < 0 ? lines : lines.slice(0, first)).join("\n").trim();
  const sections: { title: string; text: string }[] = [];
  if (first >= 0) {
    let cur: { title: string; lines: string[] } | null = null;
    for (const l of lines.slice(first)) {
      const h = /^##\s+(.*\S)\s*$/.exec(l);
      if (h) {
        if (cur) sections.push({ title: cur.title, text: cur.lines.join("\n").trim() });
        cur = { title: h[1].replace(/\s+#+$/, ""), lines: [l] };
      } else cur!.lines.push(l);
    }
    if (cur) sections.push({ title: cur.title, text: cur.lines.join("\n").trim() });
  }

  const lanes: Lane[] = [];
  const used = new Set<string>([DONE_WHEN_KEY]);
  const add = (title: string, own: string, items: string[], isDone = false) => {
    let key = isDone ? DONE_WHEN_KEY : laneKey(title);
    if (!isDone) { const base = key; for (let i = 2; used.has(key); i++) key = `${base}-${i}`; used.add(key); }
    lanes.push({ key, title, items, text: [preamble, own].filter(Boolean).join("\n\n"), runner: null, paths: [], doneWhen: isDone });
  };
  const preItems = checklist(preamble).map((c) => c.text);
  // Items above the first `##` would otherwise belong to no lane: they get one of their own.
  if (preItems.length && sections.length) {
    lanes.push({ key: "general", title: "General", items: preItems, text: preamble, runner: null, paths: [], doneWhen: false });
    used.add("general");
  }
  for (const s of sections) {
    const items = checklist(s.text).map((c) => c.text);
    if (items.length) add(s.title, s.text, items);
  }
  if (lanes.length < 2 && !configured) return null;
  if (!lanes.length && !doneWhen.length) return null;
  if (doneWhen.length) add("Done when", "", doneWhen, true);

  // Settings per lane.
  if (configured) {
    const reviews = data.reviews;
    if (typeof reviews !== "object" || Array.isArray(reviews)) return { error: "`reviews:` in .factory/verify.md must map lane names to settings, e.g. `security: {runner: codex/gpt-5.5/high}`" };
    for (const [k, v] of Object.entries(reviews as Record<string, unknown>)) {
      const lane = lanes.find((l) => l.key === k);
      if (!lane) return { error: `\`reviews.${k}\` in .factory/verify.md names no lane; the lanes are ${lanes.map((l) => l.key).join(", ")}` };
      if (v == null) continue;
      if (typeof v !== "object" || Array.isArray(v)) return { error: `\`reviews.${k}\` in .factory/verify.md must be a map with runner and/or paths` };
      const o = v as Record<string, unknown>;
      for (const f of Object.keys(o)) if (f !== "runner" && f !== "paths") return { error: `\`reviews.${k}.${f}\` in .factory/verify.md is not a setting (use runner, paths)` };
      if (o.runner != null && o.runner !== "inherit") {
        const r = parseRunner(String(o.runner));
        if (!r) return { error: `\`reviews.${k}.runner\` in .factory/verify.md is not harness/model/effort: ${String(o.runner)}` };
        lane.runner = r;
      }
      if (o.paths != null) {
        const p = Array.isArray(o.paths) ? o.paths : [o.paths];
        if (!p.length || !p.every((x) => typeof x === "string" && x.trim())) return { error: `\`reviews.${k}.paths\` in .factory/verify.md must be glob patterns, e.g. ["src/auth/**"]` };
        if (lane.doneWhen) return { error: "`reviews.done-when.paths` is not allowed: a goal's Done when is always reviewed" };
        lane.paths = (p as string[]).map((x) => x.trim().replace(/^\.?\//, ""));
      }
    }
  }
  return { lanes };
}

/** Whether any changed path matches one of the lane's patterns (no patterns: always). */
export function laneTouched(lane: Lane, changed: string[]): boolean {
  if (!lane.paths.length) return true;
  const globs = lane.paths.map((p) => new Bun.Glob(p));
  return changed.some((f) => globs.some((g) => g.match(f)));
}

/** `review-2.md` + `security` → `review-2-security.md`. */
export const laneFile = (writes: string, key: string): string => `${writes.replace(/\.md$/, "")}-${key}.md`;

/** A lane output name of any iteration, for a step's `writes` template (to keep them out of "Earlier outputs"). */
export function laneFilePattern(writesTemplate: string): RegExp {
  const esc = writesTemplate.replace(/\.md$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{iteration\\\}/g, "\\d+");
  return new RegExp(`^${esc}-[a-z0-9-]+\\.md$`);
}

/** The body of a `## heading` section, up to the next `#` or `##` heading (`###` and deeper stay inside). */
export function sectionBody(text: string, heading: string): string {
  const lines = text.split(/\r?\n/);
  const re = new RegExp(`^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
  const i = lines.findIndex((l) => re.test(l));
  if (i < 0) return "";
  const out: string[] = [];
  for (const l of lines.slice(i + 1)) { if (/^#{1,2}\s/.test(l)) break; out.push(l); }
  return out.join("\n").trim();
}
