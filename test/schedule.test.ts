import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextAfter, parseCron } from "../shared/cron.ts";
import { localHost } from "../server/core/host.ts";
import { onboardProject, getProject } from "../server/projects/store.ts";
import { getTask, updateTask } from "../server/projects/backlog.ts";
import { FactoryEngine } from "../server/engine/engine.ts";
import { createSchedule, deleteSchedule, listSchedules } from "../server/schedule/store.ts";
import { tickSchedules } from "../server/schedule/scheduler.ts";

describe("Cron parser and Scheduled Tasks", () => {
  let tmp = "";
  let prevHome: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-sched-"));
    prevHome = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = join(tmp, "home");
    process.env.FACTORY_SECRETS_BACKEND = "file";
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = prevHome;
    rmSync(tmp, { recursive: true, force: true });
  });

  test("parses valid 5-field cron expressions and rejects bad ones", () => {
    expect(parseCron("0 9 * * 1-5").ok).toBe(true);
    expect(parseCron("*/15 * * * *").ok).toBe(true);
    expect(parseCron("0 9 * *").ok).toBe(false);
    expect(parseCron("99 * * * *").ok).toBe(false);

    const base = new Date(2026, 0, 1, 8, 30, 0); // Jan 1 2026 08:30 local
    const next = nextAfter("0 9 * * *", base);
    expect(next?.getHours()).toBe(9);
    expect(next?.getMinutes()).toBe(0);
  });

  test("fires due schedules and dispatches a run cleanly", async () => {
    const repoDir = join(tmp, "sched-repo");
    await localHost.exec(["git", "init", "-b", "main", repoDir]);
    await localHost.exec(["git", "config", "user.email", "t@t.dev"], { cwd: repoDir });
    await localHost.exec(["git", "config", "user.name", "T"], { cwd: repoDir });
    writeFileSync(join(repoDir, "a.txt"), "1\n");
    await localHost.exec(["git", "add", "-A"], { cwd: repoDir });
    await localHost.exec(["git", "commit", "-m", "init"], { cwd: repoDir });

    const proj = await onboardProject({ path: repoDir, backlog: "local", checks: [] });
    const sched = await createSchedule({
      project: proj.slug,
      title: "Nightly sweep",
      body: "Check dependencies",
      mode: "normal",
      cron: "* * * * *",
      enabled: true,
    });

    expect(listSchedules(proj.slug)).toHaveLength(1);

    const engine = new FactoryEngine({
      getProject,
      getTask,
      updateTaskStatus: async (p, t, status, runId) => {
        await updateTask(p, t, { status, ...(runId ? { latestRunId: runId } : {}) });
      },
      executeTurn: async (spec) => {
        let finalText = "Verdict: PASS\nSummary: Clean.\nScope-Downgrade: none\n- [x] OK — clean";
        if (spec.prompt.startsWith("You are the **Spec Writer**")) {
          finalText = "Verdict: READY\nMerge: auto-merge\nScope-Reason: Tiny nightly sweep.";
        } else if (spec.prompt.startsWith("You are the **Builder**")) {
          writeFileSync(join(spec.cwd, "a.txt"), "2\n");
          finalText = "## What changed\n- Swept";
        }
        return { exitCode: 0, finalText, allText: "", pid: 999999 };
      },
    });

    const future = new Date(Date.now() + 2 * 60 * 1000);
    const fired = await tickSchedules(engine, future);
    expect(fired).toBe(1);

    const updated = listSchedules(proj.slug)[0];
    expect(updated.lastRunId).toBeTruthy();
    await engine.waitForRun(updated.lastRunId!);

    expect(await deleteSchedule(sched.id)).toBe(true);
    expect(listSchedules(proj.slug)).toHaveLength(0);
  });
});
