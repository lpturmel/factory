// Keeps the UI on one spacing rhythm, one set of control sizes and one button system, and keeps the touch/mobile rules in place.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../../src");
const STYLES = join(SRC, "styles");

type Rule = { file: string; media: string; selector: string; decls: [string, string][] };

/** A small CSS reader: rules with their enclosing @media query and declarations (enough for our own sheets). */
function parse(file: string, css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  const walk = (src: string, media: string) => {
    let i = 0;
    while (i < src.length) {
      const open = src.indexOf("{", i);
      if (open < 0) break;
      const head = src.slice(i, open).trim();
      let depth = 1, j = open + 1;
      while (j < src.length && depth > 0) { if (src[j] === "{") depth++; else if (src[j] === "}") depth--; j++; }
      const body = src.slice(open + 1, j - 1);
      if (head.startsWith("@media")) walk(body, head.slice(6).trim());
      else if (!head.startsWith("@")) {
        const decls = body.split(";").map((d) => d.trim()).filter(Boolean).map((d): [string, string] => {
          const k = d.indexOf(":");
          return [d.slice(0, k).trim(), d.slice(k + 1).trim()];
        });
        rules.push({ file, media, selector: head.replace(/\s+/g, " "), decls });
      }
      i = j;
    }
  };
  walk(text, "");
  return rules;
}

const sheets = readdirSync(STYLES).filter((f) => f.endsWith(".css")).sort();
const rules = sheets.flatMap((f) => parse(f, readFileSync(join(STYLES, f), "utf8")));
const selectorsOf = (r: Rule) => r.selector.split(",").map((s) => s.trim());

describe("spacing and control tokens", () => {
  const root = rules.find((r) => r.file === "app.css" && r.media === "" && r.selector === ":root")!;
  const tok = Object.fromEntries(root.decls);

  test("the scale and control sizes are defined on :root", () => {
    expect([1, 2, 3, 4, 5, 6, 8, 10, 12].map((n) => tok[`--sp-${n}`])).toEqual(["4px", "8px", "12px", "16px", "20px", "24px", "32px", "40px", "48px"]);
    expect([tok["--ctl-sm"], tok["--ctl"], tok["--ctl-lg"], tok["--hit"]]).toEqual(["32px", "40px", "44px", "44px"]);
  });

  test("the shared primitives take their spacing and height from the tokens", () => {
    const primitives = [".btn", ".btn.sm", ".btn.lg", ".btn.block", ".btn.dashed", ".icon-btn", ".icon-btn.sm", ".icon-btn.lg", ".pill", ".panel", ".well", ".note", ".field", ".seg-ctl", ".tabs", ".sheet",
      ".modal-in", ".modal-head", ".modal-body", ".modal-foot", ".menu", ".page", ".page-head", ".sidebar", ".empty", ".toast"];
    for (const sel of primitives) {
      const rule = rules.find((r) => r.file === "app.css" && r.media === "" && selectorsOf(r).includes(sel));
      expect(rule, sel).toBeDefined();
      const sized = rule!.decls.filter(([k]) => /^(padding|gap|height|width)$/.test(k));
      for (const [k, v] of sized) {
        if (v === "0" || v === "auto" || /%|min\(/.test(v)) continue;
        expect(v.replace(/\b0\b|\d+px(?= |$)/g, (m) => (m === "0" || m === "2px" || m === "6px" ? "" : `!${m}`)), `${sel} { ${k}: ${v} }`).not.toContain("!");
      }
    }
  });
});

describe("colour tokens", () => {
  const tokensOf = (selector: string) => Object.fromEntries(rules.find((r) => r.file === "app.css" && r.media === "" && r.selector === selector)!.decls);
  const dark = tokensOf(":root");
  const light = tokensOf(':root[data-theme="light"]');

  test("each harness has ink, tint, edge and track tokens in both themes", () => {
    for (const k of ["cc", "cx", "ag"]) {
      for (const suffix of ["", "-bg", "-edge", "-track"]) {
        const name = `--h-${k}${suffix}`;
        expect(dark[name], `dark ${name}`).toMatch(/^#[0-9A-Fa-f]{6}$/);
        expect(light[name], `light ${name}`).toMatch(/^#[0-9A-Fa-f]{6}$/);
      }
    }
    expect([dark["--h-cc"], dark["--h-cx"], dark["--h-ag"]]).toEqual(["#D97757", "#E6E6E6", "#5B8DEF"]);
  });

  test("harness tile text keeps 4.5:1 on its tint in both themes", () => {
    const lum = (hex: string) => {
      const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    for (const t of [dark, light]) for (const k of ["cc", "cx", "ag"]) expect(ratio(t[`--h-${k}`], t[`--h-${k}-bg`]), k).toBeGreaterThanOrEqual(4.5);
  });

  test("the per-screen sheets use tokens, not hex colours", () => {
    const hits = sheets.filter((f) => f !== "app.css").flatMap((f) =>
      (readFileSync(join(STYLES, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").match(/#[0-9A-Fa-f]{3,8}\b/g) ?? []).map((m) => `${f}: ${m}`));
    expect(hits).toEqual([]);
  });
});

describe("spacing is on the scale", () => {
  const SCALE = new Set([0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48]);
  // Deliberate layout offsets, not rhythm. Keep this list short and explain each entry.
  const ALLOW: { file: string; selector: string; value: string; why: string }[] = [
    { file: "run.css", selector: ".run-page.with-sheet .run-main", value: "472px", why: "clears the fixed 440px inspector sheet plus a 32px gutter" },
    { file: "pipeline.css", selector: ".pl-lanes", value: "60px", why: "aligns lane pips with the step name: item padding 16 + dot 32 + gap 12" },
  ];
  const SPACING = /^(padding|margin)(-(top|right|bottom|left|inline|block)(-start|-end)?)?$|^(row-|column-)?gap$/;

  test("every padding, margin and gap uses a token or a scale value", () => {
    const off: string[] = [];
    for (const r of rules) {
      for (const [k, v] of r.decls) {
        if (!SPACING.test(k)) continue;
        // env() insets and tokens are on the rhythm by construction; check every literal px left over.
        const literals = v.replace(/env\([^)]*\)/g, "").match(/-?\d*\.?\d+px/g) ?? [];
        for (const lit of literals) {
          const n = Math.abs(parseFloat(lit));
          if (SCALE.has(n)) continue;
          if (n === 1) continue; // hairlines: border overlaps, 1px vertical padding on inline code/kbd
          if (ALLOW.some((a) => a.file === r.file && a.value === lit && selectorsOf(r).includes(a.selector))) continue;
          off.push(`${r.file} ${r.selector} { ${k}: ${v} }`);
        }
        const bareNumbers = v.replace(/var\([^)]*\)|env\([^)]*\)|-?\d*\.?\d+px|calc|max|min/g, "").match(/\d+/g)?.filter((x) => x !== "0");
        if (bareNumbers?.length) off.push(`${r.file} ${r.selector} { ${k}: ${v} } (non-px unit)`);
      }
    }
    expect(off).toEqual([]);
  });

  test("allowlisted offsets still exist (drop stale entries)", () => {
    for (const a of ALLOW) {
      const hit = rules.some((r) => r.file === a.file && selectorsOf(r).includes(a.selector) && r.decls.some(([, v]) => v.includes(a.value)));
      expect(hit, `${a.file} ${a.selector} ${a.value}`).toBe(true);
    }
  });
});

describe("touch and mobile", () => {
  const coarse = rules.filter((r) => r.file === "app.css" && r.media === "(pointer: coarse)");
  const coarseSelectors = new Set(coarse.flatMap(selectorsOf));
  const usesHit = (sel: string) => coarse.some((r) => selectorsOf(r).includes(sel) && r.decls.some(([k, v]) => /^(min-height|width|height)$/.test(k) && v.includes("var(--hit)")));

  test("controls get a 44px hit area on coarse pointers", () => {
    for (const sel of [".btn", ".icon-btn", "button.chip", "a.chip"]) {
      expect(coarseSelectors.has(sel), sel).toBe(true);
      expect(usesHit(`${sel}::before`), `${sel}::before overlay`).toBe(true);
    }
    for (const sel of [".seg-ctl button", ".tabs button", ".nav-item", ".proj-item", '.menu [role="menuitem"]']) expect(usesHit(sel), sel).toBe(true);
  });

  test("form fields are at least 16px on phones and touch screens", () => {
    const block = rules.filter((r) => r.file === "app.css" && r.media.includes("max-width: 899px") && r.media.includes("pointer: coarse"));
    const sized = new Map(block.flatMap((r) => selectorsOf(r).map((s) => [s, r.decls.find(([k]) => k === "font-size")?.[1]] as const)));
    for (const sel of [".input", ".field select", ".field textarea", ".textarea", '.field input:not([type="radio"]):not([type="checkbox"])']) {
      const v = sized.get(sel);
      expect(v, sel).toBeDefined();
      expect(parseFloat(v!), sel).toBeGreaterThanOrEqual(16);
    }
  });

  test("the topbar, drawer, sheet, toasts and page clear the safe areas", () => {
    const pads = (sel: string, media: string, side: string) =>
      rules.some((r) => r.file === "app.css" && r.media.includes(media) && selectorsOf(r).includes(sel) && r.decls.some(([, v]) => v.includes(`env(safe-area-inset-${side})`)));
    expect(pads(".topbar", "max-width: 899px", "top")).toBe(true);
    expect(pads(".sidebar", "max-width: 899px", "bottom")).toBe(true);
    expect(pads(".sheet", "", "bottom")).toBe(true);
    expect(pads(".toasts", "", "bottom")).toBe(true);
    expect(pads(".page", "max-width: 899px", "bottom")).toBe(true);
  });

  test("modals tighten on narrow screens and footer buttons share the row", () => {
    const narrow = rules.filter((r) => r.file === "app.css" && r.media === "(max-width: 560px)");
    expect(narrow.some((r) => selectorsOf(r).includes(".modal-in") && r.decls.some(([k]) => k === "padding"))).toBe(true);
    expect(narrow.some((r) => selectorsOf(r).includes(".modal-foot > .btn") && r.decls.some(([k, v]) => k === "flex" && v.startsWith("1")))).toBe(true);
  });
});

describe("touch and mobile: scroll snap", () => {
  test("a box that snaps its children also pads its snap area, so snapped content keeps the page gutter", () => {
    const snaps = rules.filter((r) => r.decls.some(([k, v]) => k === "scroll-snap-type" && v !== "none"));
    expect(snaps.length).toBeGreaterThan(0);
    for (const r of snaps) {
      expect(r.decls.some(([k]) => /^scroll-padding/.test(k)), `${r.file} ${r.selector}`).toBe(true);
    }
  });
});

describe("one button system", () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
  const files = walk(SRC).filter((f) => /\.(tsx|css)$/.test(f));

  test("the dashed, block and large icon buttons are shared variants sized by tokens", () => {
    const decl = (sel: string, k: string) => rules.find((r) => r.file === "app.css" && r.media === "" && selectorsOf(r).includes(sel))?.decls.find(([n]) => n === k)?.[1];
    expect(decl(".btn.dashed", "border")).toContain("dashed");
    expect(decl(".btn.block", "width")).toBe("100%");
    expect(decl(".btn.block", "padding")).toBe("0 var(--sp-2)");
    expect([decl(".icon-btn.lg", "width"), decl(".icon-btn.lg", "height")]).toEqual(["var(--ctl-lg)", "var(--ctl-lg)"]);
    // .btn.dashed and .btn.block keep .btn's token height.
    expect(decl(".btn", "height")).toBe("var(--ctl)");
  });

  test("the bespoke add buttons are gone", () => {
    const hits = files.filter((f) => /\b(col-add|side-add|pl-add)\b/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });

  test("no inline layout styles in components", () => {
    const hits = files.filter((f) => f.endsWith(".tsx")).flatMap((f) => (readFileSync(f, "utf8").match(/style=\{\{[^}]*\b(display|gap|margin[\w-]*|padding[\w-]*|"margin-[a-z]+"|"padding-[a-z]+"|"text-decoration")"?\s*:/g) ?? []).map((m) => `${f}: ${m}`));
    expect(hits).toEqual([]);
  });
});
