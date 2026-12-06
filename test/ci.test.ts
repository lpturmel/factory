import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasCiGate,
  isDeterministicCiFailure,
  parseScriptCiRuns,
  startCiGate,
  waitCiGate,
  type CiExec,
} from "../server/checks/ci.ts";
import { runDir } from "../server/core/paths.ts";

describe("GitHub CI gate module", () => {
  let tmpRoot = "";
  let prevFactoryHome: string | undefined;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "factory-ci-test-"));
    prevFactoryHome = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(tmpRoot, "home");
  });

  afterEach(() => {
    if (prevFactoryHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = prevFactoryHome;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("hasCiGate detects script mode, generic github workflows mode, and null when no repo or workflows", () => {
    const repoDir = join(tmpRoot, "proj");
    mkdirSync(repoDir, { recursive: true });
    expect(hasCiGate(repoDir, null)).toBeNull();
    expect(hasCiGate(repoDir, "acme/proj")).toBeNull();

    mkdirSync(join(repoDir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(repoDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");
    expect(hasCiGate(repoDir, "acme/proj")).toBe("github");
    expect(hasCiGate(repoDir, null)).toBeNull();

    mkdirSync(join(repoDir, ".factory", "scripts"), { recursive: true });
    writeFileSync(join(repoDir, ".factory", "scripts", "ci.sh"), "#!/usr/bin/env bash\n", "utf8");
    expect(hasCiGate(repoDir, "acme/proj")).toBe("script");
  });

  test("isDeterministicCiFailure identifies compile/type/lint failures and excludes runtime flakes", () => {
    expect(isDeterministicCiFailure("error[E0308]: mismatched types")).toBe(true);
    expect(isDeterministicCiFailure("src/app.ts(10,5): error TS2322: Type string")).toBe(true);
    expect(isDeterministicCiFailure("Diff in /workspace/src/main.rs at line 12:")).toBe(true);
    expect(isDeterministicCiFailure("test states_open_only ... FAILED\nthread panicked")).toBe(false);
  });

  test("parseScriptCiRuns extracts workflow summaries from ci.sh output", () => {
    const out = [
      "==> watch_runs",
      "  CI - Rust: success, attempt 1 (https://github.com/acme/repo/actions/runs/111)",
      "  E2E (control): success, attempt 2 (https://github.com/acme/repo/actions/runs/222)",
      "",
      "CI passed for HEAD abcdef1234567",
    ].join("\n");
    expect(parseScriptCiRuns(out)).toEqual([
      { name: "CI - Rust", conclusion: "success", attempt: 1, url: "https://github.com/acme/repo/actions/runs/111" },
      { name: "E2E (control)", conclusion: "success", attempt: 2, url: "https://github.com/acme/repo/actions/runs/222" },
    ]);
  });

  test("waitCiGate in generic github mode re-runs a flaky workflow once and passes on attempt 2", async () => {
    const repoDir = join(tmpRoot, "gh-proj");
    mkdirSync(join(repoDir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(repoDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

    let listCalls = 0;
    let rerunCalled = 0;
    const exec: CiExec = async (argv) => {
      const cmd = argv.join(" ");
      if (cmd === "git rev-parse HEAD") return { exitCode: 0, stdout: "deadbeef1234567\n", stderr: "", durationMs: 1 };
      if (cmd === "git status --porcelain") return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "list") {
        listCalls++;
        if (listCalls === 1) {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                databaseId: 9001,
                workflowName: "CI - Rust",
                status: "completed",
                conclusion: "failure",
                url: "https://github.com/acme/gh-proj/actions/runs/9001",
                attempt: 1,
              },
            ]),
            stderr: "",
            durationMs: 1,
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              databaseId: 9001,
              workflowName: "CI - Rust",
              status: "completed",
              conclusion: "success",
              url: "https://github.com/acme/gh-proj/actions/runs/9001",
              attempt: 2,
            },
          ]),
          stderr: "",
          durationMs: 1,
        };
      }
      if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "view") {
        return { exitCode: 0, stdout: "thread panicked at random flake\n", stderr: "", durationMs: 1 };
      }
      if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "rerun") {
        rerunCalled++;
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      }
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    };

    const res = await waitCiGate({
      projectSlug: "gh-proj",
      runId: "run-1",
      iteration: 1,
      projectRoot: repoDir,
      worktree: repoDir,
      repo: "acme/gh-proj",
      branch: "factory/run-1",
      baseRef: "origin/main",
      baseBranch: "main",
      taskTitle: "Test CI flake",
      pushedSha: "deadbeef1234567",
      pollMs: 5,
      settleMs: 10,
      exec,
    });

    expect(res.passed).toBe(true);
    expect(rerunCalled).toBe(1);
    expect(res.runs).toHaveLength(1);
    expect(res.runs?.[0].attempt).toBe(2);
    expect(existsSync(join(runDir("gh-proj", "run-1"), "ci-1.json"))).toBe(true);
  });

  test("waitCiGate fails fast on deterministic failure without re-running and persists failure excerpt", async () => {
    const repoDir = join(tmpRoot, "det-proj");
    mkdirSync(join(repoDir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(repoDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

    let rerunCalled = 0;
    const exec: CiExec = async (argv) => {
      const cmd = argv.join(" ");
      if (cmd === "git rev-parse HEAD") return { exitCode: 0, stdout: "cafebabe1234567\n", stderr: "", durationMs: 1 };
      if (cmd === "git status --porcelain") return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              databaseId: 777,
              workflowName: "CI - Web",
              status: "completed",
              conclusion: "failure",
              url: "https://github.com/acme/det-proj/actions/runs/777",
              attempt: 1,
            },
          ]),
          stderr: "",
          durationMs: 1,
        };
      }
      if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "view") {
        return { exitCode: 0, stdout: "src/index.ts(4,1): error TS2322: Type 'number' is not assignable to type 'string'.\n", stderr: "", durationMs: 1 };
      }
      if (argv[0] === "gh" && argv[1] === "run" && argv[2] === "rerun") {
        rerunCalled++;
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      }
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    };

    const res = await waitCiGate({
      projectSlug: "det-proj",
      runId: "run-2",
      iteration: 1,
      projectRoot: repoDir,
      worktree: repoDir,
      repo: "acme/det-proj",
      branch: "factory/run-2",
      baseRef: "origin/main",
      baseBranch: "main",
      taskTitle: "Test deterministic fail",
      pushedSha: "cafebabe1234567",
      pollMs: 5,
      settleMs: 10,
      exec,
    });

    expect(res.passed).toBe(false);
    expect(rerunCalled).toBe(0);
    expect(res.excerpt).toContain("error TS2322");
    const saved = JSON.parse(readFileSync(join(runDir("det-proj", "run-2"), "ci-1.json"), "utf8"));
    expect(saved.passed).toBe(false);
  });

  test("startCiGate in script mode passes FACTORY_REPO and FACTORY_BRANCH and captures PR URL", async () => {
    const repoDir = join(tmpRoot, "script-proj");
    mkdirSync(join(repoDir, ".factory", "scripts"), { recursive: true });
    writeFileSync(join(repoDir, ".factory", "scripts", "ci.sh"), "#!/usr/bin/env bash\n", "utf8");

    let seenEnv: Record<string, string | undefined> | undefined;
    const exec: CiExec = async (argv, opts) => {
      if (argv.join(" ") === "git rev-parse HEAD") return { exitCode: 0, stdout: "1122334455\n", stderr: "", durationMs: 1 };
      if (argv[0] === "bash") {
        seenEnv = opts?.env;
        return {
          exitCode: 0,
          stdout: "pull request for factory/run-3: https://github.com/acme/script-proj/pull/317\n",
          stderr: "",
          durationMs: 10,
        };
      }
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    };

    const res = await startCiGate({
      projectSlug: "script-proj",
      runId: "run-3",
      iteration: 1,
      projectRoot: repoDir,
      worktree: repoDir,
      repo: "acme/script-proj",
      branch: "factory/run-3",
      baseRef: "origin/main",
      baseBranch: "main",
      taskTitle: "Script mode test",
      exec,
    });

    expect(res.passed).toBe(true);
    expect(res.mode).toBe("script");
    expect(res.prNumber).toBe(317);
    expect(res.prUrl).toBe("https://github.com/acme/script-proj/pull/317");
    expect(seenEnv?.FACTORY_REPO).toBe("acme/script-proj");
    expect(seenEnv?.FACTORY_BRANCH).toBe("factory/run-3");
  });
});
