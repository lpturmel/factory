// Every harness has a logo (never a two-letter key), and button rows that sit together share one size.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_IDS, HARNESS_LABELS } from "../../src/shared/model.ts";
import { HARNESS_LOGOS, HARNESS_LOGO_FALLBACK, harnessLogoPath } from "../../src/data/harness-logos.ts";

const SRC = join(import.meta.dir, "../../src");
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);

describe("harness logos", () => {
  test("every harness has its own non-empty logo path", () => {
    for (const id of Object.keys(HARNESS_LABELS)) {
      const d = HARNESS_LOGOS[id as keyof typeof HARNESS_LOGOS];
      expect(typeof d).toBe("string");
      expect(d.length).toBeGreaterThan(20);
      expect(d).not.toBe(HARNESS_LOGO_FALLBACK);
    }
    expect(new Set(HARNESS_IDS.map((h) => HARNESS_LOGOS[h])).size).toBe(HARNESS_IDS.length);
  });

  test("an unknown harness falls back to the neutral glyph", () => {
    expect(harnessLogoPath("not-a-harness")).toBe(HARNESS_LOGO_FALLBACK);
    expect(harnessLogoPath("codex")).toBe(HARNESS_LOGOS.codex);
  });

  test("no two-letter harness keys are left in the UI", () => {
    const hits = walk(SRC).filter((f) => /\.(ts|tsx)$/.test(f)).flatMap((f) => {
      const text = readFileSync(f, "utf8");
      return (text.match(/\bharnessKey\b|\bHARNESS_KEYS\b|\brunnerMeta\b|["'`](CC|CX|AG)["'`]/g) ?? []).map((m) => `${f}: ${m}`);
    });
    expect(hits).toEqual([]);
  });
});

describe("button rows share one size", () => {
  const btnClasses = (block: string) => [...block.matchAll(/class=(?:"(btn[^"]*)"|\{\[([^\]]*"btn"[^\]]*)\]\})/g)].map((m) => m[1] ?? m[2]);
  const sized = (cls: string) => /(^|[\s"])(lg|sm)([\s"]|$)/.test(cls);

  test("Dispatch footer buttons share one size", () => {
    const src = readFileSync(join(SRC, "components/Dispatch.tsx"), "utf8");
    const start = src.indexOf("footer={");
    const block = src.slice(start, src.indexOf("</>", start));
    const classes = btnClasses(block);
    expect(classes.length).toBeGreaterThanOrEqual(3);
    expect(classes.filter(sized)).toEqual([]);
  });

  test("Inbox action buttons share one size", () => {
    const src = readFileSync(join(SRC, "screens/Inbox.tsx"), "utf8");
    const start = src.indexOf('<div class="inbox-actions">');
    const block = src.slice(start, src.indexOf("</div>", start));
    const classes = btnClasses(block);
    expect(classes.length).toBeGreaterThanOrEqual(4);
    expect(classes.filter(sized)).toEqual([]);
  });
});
