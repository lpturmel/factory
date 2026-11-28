"""Tests for factory/jobs/<id>/progress.json, the liveness record `factory/bin/job`
writes while agents or the gate run, and the `job progress` command.

Run from the repo root: python3 -m unittest discover -s tests
"""
import fcntl
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_job_effort import job_fixture  # noqa: E402

REPO = Path(__file__).resolve().parents[1]
JOB = REPO / "templates" / "factory" / "bin" / "job"
OLD = "2026-01-01T00:00:00Z"


class ProgressTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="factory-progress-"))
        self.home = self.tmp / "claude-home"
        self.home.mkdir()
        self.factory = self.tmp / "factory"
        self.jobs = self.factory / "jobs"
        self.jobs.mkdir(parents=True)
        (self.factory / "backlog").mkdir()
        cfg = {"backlog": "local", "merge": "local", "gate_timeout_sec": 600,
               "models": {"agents": {"intake": "fable", "spec-writer": "opus", "builder": "opus", "approver": "opus"}},
               "reviewers": [{"name": "code-reviewer", "model": "sonnet", "when": "always"}]}
        (self.factory / "config.json").write_text(json.dumps(cfg))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- helpers ----

    def add_job(self, job):
        d = self.jobs / job["id"]
        d.mkdir(parents=True, exist_ok=True)
        (d / "job.json").write_text(json.dumps(job, indent=2) + "\n")

    def job(self, jid):
        return json.loads((self.jobs / jid / "job.json").read_text())

    def progress_file(self, jid):
        return self.jobs / jid / "progress.json"

    def progress(self, jid):
        return json.loads(self.progress_file(jid).read_text())

    def write_progress(self, jid, rec):
        self.progress_file(jid).write_text(json.dumps(rec))

    def env(self):
        return dict(os.environ, FACTORY_ROOT=str(self.tmp), CLAUDE_CONFIG_DIR=str(self.home),
                    PYTHONDONTWRITEBYTECODE="1", TEST_JOB_SCRIPT=str(JOB), TEST_PYTHON=sys.executable)

    def run_job(self, *args, timeout=60):
        return subprocess.run([sys.executable, str(JOB)] + list(args), cwd=str(self.tmp), env=self.env(),
                              text=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=timeout)

    def next_line(self, jid):
        p = self.run_job("next", jid)
        lines = p.stdout.strip().splitlines()
        self.assertEqual(len(lines), 1, p.stdout + p.stderr)
        return lines[0]

    def gate_record(self, jid, stage="gate"):
        return {"version": 1, "job": jid, "stage": stage, "round": 1, "waiting_on": "gate", "agents": [],
                "started_at": OLD, "heartbeat_at": OLD, "until": "2999-01-01T00:00:00Z"}

    def agent_record(self, jid, stage="build"):
        return {"version": 1, "job": jid, "stage": stage, "round": 1, "waiting_on": "agent", "agents": ["builder"],
                "started_at": OLD, "heartbeat_at": OLD, "until": OLD}

    # ---- agent records ----

    def spec_job(self, jid):
        # a job at stage spec is still at round 0 (jobs are created at round 0
        # and intake -> spec keeps it); spec -> build starts round 1
        j = job_fixture(jid, "spec")
        j["round"] = 0
        j["history"][0]["round"] = 0
        return j

    def test_spawn_writes_agent_record(self):
        self.add_job(self.spec_job("local-a"))
        (self.jobs / "local-a" / "spec.md").write_text("## Summary\n\n- x\n")
        self.assertEqual(self.next_line("local-a"), "local-a build SPAWN builder:opus out=build-1.md")
        rec = self.progress("local-a")
        self.assertEqual(rec["waiting_on"], "agent")
        self.assertEqual(rec["agents"], ["builder"])
        self.assertEqual(rec["stage"], "build")
        self.assertEqual(rec["round"], 1)
        self.assertEqual(rec["job"], "local-a")
        self.assertEqual(rec["version"], 1)
        for k in ("started_at", "heartbeat_at", "until"):
            self.assertRegex(rec[k], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertGreater(rec["until"], rec["heartbeat_at"])
        self.assertNotIn("progress", self.job("local-a"))

    def test_review_spawn_names_reviewers(self):
        reviewers = [{"name": "code-reviewer", "model": "sonnet"}, {"name": "ui-reviewer", "model": "haiku"}]
        self.add_job(job_fixture("local-a", "review", reviewers))
        self.assertIn("SPAWN", self.next_line("local-a"))
        self.assertEqual(self.progress("local-a")["agents"], ["code-reviewer", "ui-reviewer"])

    def test_error_removes_record(self):
        self.add_job(self.spec_job("local-a"))
        (self.jobs / "local-a" / "spec.md").write_text("## Summary\n\n- x\n")
        self.assertIn("SPAWN", self.next_line("local-a"))
        self.assertTrue(self.progress_file("local-a").exists())
        j = self.job("local-a")
        j["spawns"]["build-1.md"] = 2  # asked twice already: the next `next` gives up
        self.add_job(j)
        self.assertTrue(self.next_line("local-a").startswith("ERROR local-a:"))
        self.assertFalse(self.progress_file("local-a").exists())

    def test_wait_removes_record(self):
        self.add_job(job_fixture("local-a", "needs-human"))
        self.write_progress("local-a", self.agent_record("local-a", "approve"))
        self.assertIn(" WAIT human", self.next_line("local-a"))
        self.assertFalse(self.progress_file("local-a").exists())

    def test_check_refreshes_agent_record(self):
        self.add_job(job_fixture("local-a", "build"))
        self.write_progress("local-a", self.agent_record("local-a"))
        p = self.run_job("check", "local-a")  # no worktree: ERROR, but the builder is alive
        self.assertIn("no worktree", p.stdout)
        rec = self.progress("local-a")
        self.assertGreater(rec["heartbeat_at"], OLD)
        self.assertGreater(rec["until"], rec["heartbeat_at"])
        self.assertEqual(rec["started_at"], OLD)
        self.assertEqual(rec["waiting_on"], "agent")

    def test_check_leaves_gate_record_and_missing_file_alone(self):
        self.add_job(job_fixture("local-a", "build"))
        self.run_job("check", "local-a")
        self.assertFalse(self.progress_file("local-a").exists())
        self.write_progress("local-a", self.gate_record("local-a"))
        self.run_job("check", "local-a")
        self.assertEqual(self.progress("local-a"), self.gate_record("local-a"))

    # ---- job progress ----

    def test_progress_sets_detail_on_gate_record(self):
        self.add_job(job_fixture("local-a", "gate"))
        self.write_progress("local-a", self.gate_record("local-a"))
        url = "https://github.com/acme/x/actions/runs/1"
        p = self.run_job("progress", "local-a", "--text", "E2E run", "--url", url)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.progress("local-a")["detail"], {"text": "E2E run", "url": url})

    def test_progress_drops_bad_urls_and_caps_text(self):
        self.add_job(job_fixture("local-a", "gate"))
        self.write_progress("local-a", self.gate_record("local-a"))
        for bad in ("javascript:alert(1)", "file:///etc/passwd", "ftp://x", "https://" + "a" * 2000, " https://x"):
            p = self.run_job("progress", "local-a", "--text", "t", "--url", bad)
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertEqual(self.progress("local-a")["detail"], {"text": "t"}, bad)
        self.run_job("progress", "local-a", "--text", "x" * 500)
        self.assertEqual(len(self.progress("local-a")["detail"]["text"]), 200)

    def test_progress_is_a_noop_on_agent_record_or_no_file(self):
        self.add_job(job_fixture("local-a", "build"))
        p = self.run_job("progress", "local-a", "--text", "t", "--url", "https://x")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertFalse(self.progress_file("local-a").exists())
        self.write_progress("local-a", self.agent_record("local-a"))
        p = self.run_job("progress", "local-a", "--text", "t", "--url", "https://x")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.progress("local-a"), self.agent_record("local-a"))
        p = self.run_job("progress", "no-such-job", "--text", "t")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertFalse((self.jobs / "no-such-job").exists())

    def test_progress_usage_error(self):
        self.assertEqual(self.run_job("progress").returncode, 2)
        self.assertEqual(self.run_job("progress", "local-a", "--bogus").returncode, 2)

    def test_progress_does_not_take_the_job_lock(self):
        self.add_job(job_fixture("local-a", "gate"))
        self.write_progress("local-a", self.gate_record("local-a"))
        with open(self.jobs / "local-a" / ".lock", "w") as fh:
            fcntl.flock(fh, fcntl.LOCK_EX)
            try:
                p = self.run_job("progress", "local-a", "--text", "waiting", timeout=20)
            finally:
                fcntl.flock(fh, fcntl.LOCK_UN)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.progress("local-a")["detail"], {"text": "waiting"})

    # ---- gate ----

    def git(self, cwd, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com",
                        "-c", "commit.gpgsign=false"] + list(args),
                       cwd=str(cwd), check=True, capture_output=True, text=True)

    def test_gate_record_exists_while_checks_run(self):
        wt = self.tmp / "wt"
        wt.mkdir()
        self.git(wt, "init", "-q", "-b", "main")
        (wt / "a.txt").write_text("a\n")
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-q", "-m", "base")
        self.git(wt, "checkout", "-q", "-b", "factory/local-a")
        (wt / "b.txt").write_text("b\n")
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-q", "-m", "work")
        seen = self.tmp / "seen"
        (self.factory / "checks.sh").write_text(
            "set -eu\n"
            'echo "$FACTORY_JOB_ID" > "$FACTORY_ROOT/seen/id"\n'
            'cp "$FACTORY_ROOT/factory/jobs/$FACTORY_JOB_ID/progress.json" "$FACTORY_ROOT/seen/before.json"\n'
            '"$TEST_PYTHON" "$TEST_JOB_SCRIPT" progress "$FACTORY_JOB_ID" --text "E2E run" '
            '--url "https://ci.example.com/run/7"\n'
            'cp "$FACTORY_ROOT/factory/jobs/$FACTORY_JOB_ID/progress.json" "$FACTORY_ROOT/seen/after.json"\n')
        seen.mkdir()
        j = job_fixture("local-a", "gate", [{"name": "code-reviewer", "model": "sonnet"}])
        j["worktree"] = str(wt)
        j["branch"] = "factory/local-a"
        j["verdicts"]["gate"] = {}
        self.add_job(j)
        line = self.next_line("local-a")
        self.assertEqual(line, "local-a review SPAWN code-reviewer:sonnet out=review-1-code-reviewer.md")
        self.assertEqual((seen / "id").read_text().strip(), "local-a")
        before = json.loads((seen / "before.json").read_text())
        self.assertEqual(before["waiting_on"], "gate")
        self.assertEqual(before["stage"], "gate")
        self.assertEqual(before["agents"], [])
        self.assertNotIn("detail", before)
        after = json.loads((seen / "after.json").read_text())
        self.assertEqual(after["detail"], {"text": "E2E run", "url": "https://ci.example.com/run/7"})
        # the gate record is gone; the reviewers' agent record replaced it
        rec = self.progress("local-a")
        self.assertEqual(rec["waiting_on"], "agent")
        self.assertEqual(rec["stage"], "review")
        self.assertEqual(rec["agents"], ["code-reviewer"])
        self.assertEqual(self.job("local-a")["verdicts"]["gate"], {"1": "PASS"})

    def test_gate_fail_out_of_rounds_clears_record(self):
        wt = self.tmp / "wt"
        wt.mkdir()
        self.git(wt, "init", "-q", "-b", "main")
        (wt / "a.txt").write_text("a\n")
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-q", "-m", "base")  # no commits ahead: the gate fails
        (self.factory / "checks.sh").write_text("exit 0\n")
        j = job_fixture("local-a", "gate")
        j["worktree"] = str(wt)
        j["round"] = j["max_rounds"]
        self.add_job(j)
        self.assertIn(" WAIT human", self.next_line("local-a"))
        self.assertFalse(self.progress_file("local-a").exists())


if __name__ == "__main__":
    unittest.main()
