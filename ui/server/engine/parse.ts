// Pure parsers for what agents write: verdicts, summaries, checklists, secret lines, sh blocks.
import type { CheckItem } from "../../src/shared/model.ts";
import { section } from "../core/md.ts";

/** First `Verdict:` (or `Decision:`) line whose value is one of `allowed`; null when absent or unknown. */
export function parseVerdict(text: string, allowed: string[]): string | null {
  const ok = new Set(allowed.map((a) => a.toUpperCase()));
  const re = /^\s*[-*]?\s*\**\s*(?:Verdict|Decision)\s*\**\s*:\s*\**\s*([A-Za-z][A-Za-z_-]*)/gim;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const v = m[1].toUpperCase();
    if (ok.has(v)) return v;
    return null; // the first verdict line decides; an unknown value is not skipped over
  }
  return null;
}

/** Bullets of the `## Summary` section. */
export function summaryBullets(text: string): string[] {
  return section(text, "Summary").split("\n").map((l) => /^\s*[-*]\s+(.*\S)/.exec(l)?.[1]).filter((x): x is string => !!x);
}

/** `## Checks` as `- [x] item — evidence` / `- [ ] item — why` lines. */
export function parseChecks(text: string): CheckItem[] {
  const out: CheckItem[] = [];
  for (const l of section(text, "Checks").split("\n")) {
    const m = /^\s*[-*]\s+\[( |x|X)\]\s+(.*\S)\s*$/.exec(l);
    if (!m) continue;
    const [item, ...rest] = m[2].split(/\s+[—–]\s+|\s+--\s+/);
    out.push({ text: item.trim(), state: m[1] === " " ? "fail" : "pass", note: rest.length ? rest.join(" — ").trim() : null });
  }
  return out;
}

/** The first ```sh / ```bash / ```shell block of a markdown body (null when there is none). */
export function shBlock(body: string): string | null {
  const m = /```(?:sh|bash|shell|zsh)[ \t]*\r?\n([\s\S]*?)\r?\n?```/.exec(body);
  return m ? m[1] : null;
}

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;

/** `Secret: NAME — why` lines from a preflight answer. `Secret: none` yields nothing. */
export function secretLines(text: string): { name: string; why: string }[] {
  const out: { name: string; why: string }[] = [];
  const seen = new Set<string>();
  for (const l of text.split(/\r?\n/)) {
    const m = /^\s*[-*]?\s*`?Secret`?\s*:\s*`?([A-Za-z][A-Za-z0-9_]*)`?\s*(?:[—–:-]+\s*(.*))?$/i.exec(l);
    if (!m) continue;
    const name = m[1];
    if (!SECRET_NAME.test(name) || name === "NONE" || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, why: (m[2] ?? "").trim() });
  }
  return out;
}

export const resolveWrites = (writes: string | null, iteration: number): string | null =>
  writes ? writes.replace(/\{iteration\}/g, String(iteration)) : null;

/** A file name a step may write: no directories, no dot-files. */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
