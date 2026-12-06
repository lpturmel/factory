import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NamedCheck } from "../../shared/types.ts";

export interface DetectedRepoProfile {
  checks: NamedCheck[];
  visual: boolean;
  visualReason: string | null;
  devCommand?: string;
  devUrl?: string;
  verifyItems: string[];
}

const VISUAL_DEPS = [
  "react",
  "react-dom",
  "next",
  "vite",
  "vue",
  "nuxt",
  "svelte",
  "solid-js",
  "@angular/core",
  "astro",
  "electron",
  "tailwindcss",
  "@remix-run/react",
];

function detectPkgRunner(dir: string): "bun" | "pnpm" | "yarn" | "npm" {
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun";
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  return "npm";
}

function runScriptCmd(runner: "bun" | "pnpm" | "yarn" | "npm", script: string): string {
  if (runner === "bun") return script === "test" ? "bun test" : `bun run ${script}`;
  if (runner === "yarn") return `yarn ${script}`;
  return `${runner} run ${script}`;
}

function inspectPackageJson(dir: string, relPrefix = ""): {
  checks: NamedCheck[];
  visualReason: string | null;
  devCommand?: string;
  devUrl?: string;
} {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return { checks: [], visualReason: null };
  let pkg: Record<string, any>;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    return { checks: [], visualReason: null };
  }

  const runner = detectPkgRunner(dir);
  const scripts: Record<string, string> = pkg.scripts ?? {};
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const cdPrefix = relPrefix ? `cd ${relPrefix} && ` : "";

  const checks: NamedCheck[] = [];
  const checkMap: Array<[string, string[]]> = [
    ["typecheck", ["typecheck", "type-check", "check:types", "tsc"]],
    ["lint", ["lint", "check:lint"]],
    ["tests", ["test", "test:unit", "test:ci"]],
    ["build", ["build"]],
  ];

  for (const [label, candidates] of checkMap) {
    const found = candidates.find((k) => typeof scripts[k] === "string" && scripts[k].trim());
    if (found) {
      checks.push({ name: label, command: `${cdPrefix}${runScriptCmd(runner, found)}` });
    }
  }

  const hitVisual = VISUAL_DEPS.filter((d) => d in deps);
  let visualReason: string | null = null;
  if (hitVisual.length > 0) {
    visualReason = `Detected UI dependencies (${hitVisual.slice(0, 3).join(", ")})`;
  }

  let devCommand: string | undefined;
  let devUrl: string | undefined;
  if (typeof scripts.dev === "string") {
    devCommand = `${cdPrefix}${runScriptCmd(runner, "dev")}`;
    if ("next" in deps) devUrl = "http://127.0.0.1:3000";
    else if ("vite" in deps) devUrl = "http://127.0.0.1:5173";
    else devUrl = "http://127.0.0.1:3000";
  }

  return { checks, visualReason, devCommand, devUrl };
}

/** Deterministic, zero-LLM repo inspection for fast onboarding. */
export function detectRepoProfile(repoPath: string): DetectedRepoProfile {
  const checks: NamedCheck[] = [];
  let visualReason: string | null = null;
  let devCommand: string | undefined;
  let devUrl: string | undefined;

  // 1. Root package.json
  const rootPkg = inspectPackageJson(repoPath);
  checks.push(...rootPkg.checks);
  if (rootPkg.visualReason) {
    visualReason = rootPkg.visualReason;
    devCommand = rootPkg.devCommand;
    devUrl = rootPkg.devUrl;
  }

  // 2. Common frontend subfolders (web/, ui/, frontend/, app/)
  for (const sub of ["web", "ui", "frontend", "client"]) {
    const subDir = join(repoPath, sub);
    if (existsSync(join(subDir, "package.json"))) {
      const subPkg = inspectPackageJson(subDir, sub);
      if (checks.length === 0) checks.push(...subPkg.checks);
      if (!visualReason && subPkg.visualReason) {
        visualReason = `${subPkg.visualReason} in ${sub}/`;
        devCommand = subPkg.devCommand;
        devUrl = subPkg.devUrl;
      }
    }
  }

  // 3. Plain HTML site fallback
  if (!visualReason && existsSync(join(repoPath, "index.html"))) {
    visualReason = "Detected root index.html";
  }

  // 4. Non-JS ecosystems
  if (existsSync(join(repoPath, "Cargo.toml"))) {
    checks.push({ name: "cargo-check", command: "cargo check" });
    checks.push({ name: "tests", command: "cargo test" });
  }
  if (existsSync(join(repoPath, "go.mod"))) {
    checks.push({ name: "tests", command: "go test ./..." });
    checks.push({ name: "vet", command: "go vet ./..." });
  }
  if (existsSync(join(repoPath, "pyproject.toml")) || existsSync(join(repoPath, "pytest.ini"))) {
    checks.push({ name: "tests", command: "pytest" });
  }
  if (checks.length === 0 && existsSync(join(repoPath, "scripts", "check.sh"))) {
    checks.push({ name: "checks", command: "./scripts/check.sh" });
  }
  if (checks.length === 0 && existsSync(join(repoPath, "Makefile"))) {
    const mk = readFileSync(join(repoPath, "Makefile"), "utf8");
    if (/^test:/m.test(mk)) checks.push({ name: "tests", command: "make test" });
    if (/^lint:/m.test(mk)) checks.push({ name: "lint", command: "make lint" });
  }

  const visual = visualReason !== null;
  const verifyItems = [
    "All named project checks pass cleanly",
    "Implementation satisfies the spec with clean error handling and no regressions",
    "New or modified behavior is covered by automated tests",
    ...(visual
      ? ["Visual check screenshots captured for affected screens and verified clean on desktop and mobile"]
      : []),
  ];

  return { checks, visual, visualReason, devCommand, devUrl, verifyItems };
}
