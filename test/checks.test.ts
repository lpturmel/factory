import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatChecksMd, formatVerifyMd, parseChecksMd, parseVerifyMd } from "../server/checks/parser.ts";
import { detectRepoProfile } from "../server/checks/detect.ts";
import { extractFailureExcerpt } from "../server/checks/excerpt.ts";

describe("checks & verify markdown parsing", () => {
  test("round-trips named checks", () => {
    const input = [
      { name: "typecheck", command: "bun run typecheck" },
      { name: "tests", command: "bun test" },
    ];
    const md = formatChecksMd(input);
    expect(parseChecksMd(md)).toEqual(input);
  });

  test("round-trips verify checklist items", () => {
    const items = ["All named checks pass", "Screenshots verified on desktop and mobile"];
    const md = formatVerifyMd(items, true);
    expect(parseVerifyMd(md)).toEqual(items);
  });
});

describe("repo auto-detection", () => {
  test("detects Bun scripts and visual UI framework from package.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-detect-"));
    try {
      writeFileSync(join(dir, "bun.lock"), "");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "demo-ui",
          scripts: { dev: "vite", typecheck: "tsc --noEmit", test: "bun test", build: "vite build" },
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
          devDependencies: { vite: "^6.0.0" },
        }),
      );
      const profile = detectRepoProfile(dir);
      expect(profile.visual).toBe(true);
      expect(profile.visualReason).toContain("react");
      expect(profile.devUrl).toBe("http://127.0.0.1:5173");
      expect(profile.checks.map((c) => c.name)).toEqual(["typecheck", "tests", "build"]);
      expect(profile.checks.find((c) => c.name === "tests")?.command).toBe("bun test");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("failure excerpt extraction", () => {
  test("distills TypeScript errors and strips ANSI noise", () => {
    const noisy = [
      "\x1b[32m> app@1.0.0 typecheck\x1b[0m",
      "\x1b[32m> tsc --noEmit\x1b[0m",
      "",
      "\x1b[31msrc/auth.ts(42,10): error TS2322: Type 'string' is not assignable to type 'number'.\x1b[0m",
      "  42 | const port: number = 'abc';",
      "src/api.ts:19:5 - error TS2304: Cannot find name 'foo'.",
    ].join("\n");
    const excerpt = extractFailureExcerpt(noisy, "");
    expect(excerpt).toContain("src/auth.ts(42,10): error TS2322");
    expect(excerpt).toContain("src/api.ts:19:5 - error TS2304");
    expect(excerpt).not.toContain("\x1b[");
    expect(excerpt).not.toContain("> app@1.0.0");
  });

  test("distills Bun test failures while skipping passing lines", () => {
    const out = [
      "bun test v1.4.0",
      "✓ adds numbers [0.2ms]",
      "✓ subtracts numbers [0.1ms]",
      "(fail) validates email format [1.2ms]",
      "Expected: true",
      "Received: false",
      " 2 pass",
      " 1 fail",
    ].join("\n");
    const excerpt = extractFailureExcerpt(out, "");
    expect(excerpt).toContain("(fail) validates email format");
    expect(excerpt).toContain("Expected: true");
    expect(excerpt).toContain("Received: false");
    expect(excerpt).not.toContain("✓ adds numbers");
  });
});
