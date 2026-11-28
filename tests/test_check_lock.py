"""Tests for the per-job check lock (factory/jobs/<id>/checks.lock) that serializes
checks.sh runs from `gate`, `job check` and `builder-check`, and for the
checks-pass.json record `job check` leaves for builder-check.

Run from the repo root: python3 -m unittest discover -s tests
"""
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_job_effort import job_fixture  # noqa: E402

REPO = Path(__file__).resolve().parents[1]
BIN = REPO / "templates" / "factory" / "bin"
JOB = BIN / "job"
GATE = BIN / "gate"
BUILDER_CHECK = BIN / "builder-check"

# A fake checks.sh: records its pid and start/end times per TEST_TAG, sleeps
# TEST_SLEEP seconds and exits TEST_EXIT. Everything goes outside the worktree.
FAKE_CHECKS = """set -u
now() { "$TEST_PYTHON" -c 'import time; print("%.3f" % time.time())'; }
tag="${TEST_TAG:-run}"
echo "$$" > "$FACTORY_ROOT/pid-$tag"
echo "start $(now) $tag" >> "$FACTORY_ROOT/events"
sleep "${TEST_SLEEP:-0}"
echo "end $(now) $tag" >> "$FACTORY_ROOT/events"
echo "fake checks $tag"
exit "${TEST_EXIT:-0}"
"""


class CheckLockTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="factory-checklock-"))
        self.home = self.tmp / "claude-home"
        self.home.mkdir()
        self.factory = self.tmp / "factory"
        self.jobs = self.factory / "jobs"
        self.jobs.mkdir(parents=True)
        (self.factory / "backlog").mkdir()
        self.write_config(600)
        (self.factory / "checks.sh").write_text(FAKE_CHECKS)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- helpers ----

    def write_config(self, gate_timeout_sec):
        cfg = {"backlog": "local", "merge": "local", "gate_timeout_sec": gate_timeout_sec,
               "protected_paths": [],
               "models": {"agents": {"intake": "fable", "spec-writer": "opus", "builder": "opus",
                                     "approver": "opus"}},
               "reviewers": [{"name": "code-reviewer", "model": "sonnet", "when": "always"}]}
        (self.factory / "config.json").write_text(json.dumps(cfg))

    def git(self, cwd, *args):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com",
                               "-c", "commit.gpgsign=false"] + list(args),
                              cwd=str(cwd), check=True, capture_output=True, text=True).stdout

    def commit(self, wt, name):
        (wt / name).write_text(name + "\n")
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-q", "-m", name)

    def head(self, wt):
        return self.git(wt, "rev-parse", "HEAD").strip()

    def make_job(self, jid):
        wt = self.tmp / ("wt-" + jid)
        wt.mkdir()
        self.git(wt, "init", "-q", "-b", "main")
        self.commit(wt, "a.txt")
        self.git(wt, "checkout", "-q", "-b", "factory/" + jid)
        self.commit(wt, "b.txt")
        j = job_fixture(jid, "build")
        j["worktree"] = str(wt)
        j["branch"] = "factory/" + jid
        d = self.jobs / jid
        d.mkdir(parents=True, exist_ok=True)
        (d / "job.json").write_text(json.dumps(j, indent=2) + "\n")
        return wt

    def env(self, **extra):
        e = {k: v for k, v in os.environ.items()
             if not k.startswith("TEST_") and k not in ("FACTORY_BUILDER_CHECK_LOCK_WAIT_SEC", "FACTORY_JOB_ID")}
        e.update(FACTORY_ROOT=str(self.tmp), CLAUDE_CONFIG_DIR=str(self.home),
                 PYTHONDONTWRITEBYTECODE="1", TEST_PYTHON=sys.executable)
        e.update({k: str(v) for k, v in extra.items()})
        return e

    def start(self, argv, **extra):
        return subprocess.Popen([sys.executable] + [str(a) for a in argv], cwd=str(self.tmp),
                                env=self.env(**extra), text=True, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def finish(self, p, timeout=90):
        out, err = p.communicate(timeout=timeout)
        return p.returncode, out, err

    def run_cmd(self, argv, **extra):
        return self.finish(self.start(argv, **extra))

    def gate(self, jid, wt, **extra):
        return self.run_cmd([GATE, wt, "main", self.jobs / jid / "gate-1.md"], **extra)

    def builder_check(self, jid, **extra):
        transcript = self.tmp / ("transcript-%s.jsonl" % jid)
        prompt = "Factory job: %s\nAgent: builder\nRound: 1\n" % (self.jobs / jid)
        transcript.write_text(json.dumps({"type": "user", "message": {"role": "user", "content": prompt}}) + "\n")
        return subprocess.run([sys.executable, str(BUILDER_CHECK)], cwd=str(self.tmp), env=self.env(**extra),
                              input=json.dumps({"agent_transcript_path": str(transcript)}),
                              text=True, capture_output=True, timeout=90)

    def events(self):
        try:
            return (self.tmp / "events").read_text().splitlines()
        except FileNotFoundError:
            return []

    def interval(self, tag):
        start = end = None
        for line in self.events():
            kind, t, name = line.split()
            if name == tag:
                if kind == "start":
                    start = float(t)
                else:
                    end = float(t)
        self.assertIsNotNone(start, "%s never started: %s" % (tag, self.events()))
        self.assertIsNotNone(end, "%s never ended: %s" % (tag, self.events()))
        return start, end

    def ran(self, tag):
        return any(line.split()[2] == tag for line in self.events())

    def wait_started(self, tag, timeout=20):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if any(line.startswith("start ") and line.split()[2] == tag for line in self.events()):
                return
            time.sleep(0.05)
        self.fail("%s did not start" % tag)

    def assertNoOverlap(self, a, b):
        (s1, e1), (s2, e2) = self.interval(a), self.interval(b)
        self.assertTrue(e1 <= s2 or e2 <= s1, "%s %s overlaps %s %s" % (a, (s1, e1), b, (s2, e2)))

    def hold_lock(self, jid):
        fh = open(self.jobs / jid / "checks.lock", "a")
        fcntl.flock(fh, fcntl.LOCK_EX)
        self.addCleanup(fh.close)
        return fh

    def record(self, jid):
        return self.jobs / jid / "checks-pass.json"

    # ---- serialization ----

    def test_two_job_checks_on_one_job_do_not_overlap(self):
        self.make_job("j1")
        a = self.start([JOB, "check", "j1"], TEST_TAG="a", TEST_SLEEP=1.5)
        b = self.start([JOB, "check", "j1"], TEST_TAG="b", TEST_SLEEP=1.5)
        ra, oa, _ = self.finish(a)
        rb, ob, _ = self.finish(b)
        self.assertEqual((ra, rb), (0, 0), oa + ob)
        self.assertNoOverlap("a", "b")
        self.assertIn("CHECKS PASS (exit 0)", oa)
        self.assertIn("CHECKS PASS (exit 0)", ob)
        self.assertRegex(oa + ob, r"(?m)^waited [1-9]\d*s for check lock$")

    def test_two_jobs_run_in_parallel(self):
        self.make_job("j1")
        self.make_job("j2")
        a = self.start([JOB, "check", "j1"], TEST_TAG="a", TEST_SLEEP=1.5)
        b = self.start([JOB, "check", "j2"], TEST_TAG="b", TEST_SLEEP=1.5)
        self.assertEqual(self.finish(a)[0], 0)
        self.assertEqual(self.finish(b)[0], 0)
        (s1, e1), (s2, e2) = self.interval("a"), self.interval("b")
        self.assertTrue(s1 < e2 and s2 < e1, "expected overlap: %s %s" % ((s1, e1), (s2, e2)))

    def gate_after_check(self, check_exit, gate_exit):
        wt = self.make_job("j1")
        c = self.start([JOB, "check", "j1"], TEST_TAG="check", TEST_SLEEP=2, TEST_EXIT=check_exit)
        self.wait_started("check")
        rc, out, err = self.gate("j1", wt, TEST_TAG="gate", TEST_EXIT=gate_exit)
        crc, cout, _ = self.finish(c)
        self.assertEqual(crc, 0 if check_exit == 0 else 1, cout)
        self.assertNoOverlap("check", "gate")
        log = (self.jobs / "j1" / "gate-1.log").read_text()
        self.assertRegex(log.splitlines()[0], r"^waited [1-9]\d*s for check lock$")
        md = (self.jobs / "j1" / "gate-1.md").read_text()
        self.assertRegex(md, r"(?m)^- check lock: waited [1-9]\d*s$")
        self.assertIn("fake checks gate", log)
        self.assertNotIn("fake checks check", log)
        return rc, out.strip(), md

    def test_gate_waits_and_passes_on_its_own_run(self):
        rc, line, md = self.gate_after_check(check_exit=1, gate_exit=0)
        self.assertEqual(rc, 0, line)
        self.assertRegex(line, r"^PASS \(waited [1-9]\d*s for check lock\)$")
        self.assertIn("Result: PASS", md)

    def test_gate_waits_and_fails_on_its_own_run(self):
        rc, line, md = self.gate_after_check(check_exit=0, gate_exit=3)
        self.assertEqual(rc, 1, line)
        self.assertRegex(line, r"^FAIL checks\.sh exited 3 \(waited [1-9]\d*s for check lock\)$")
        self.assertIn("Result: FAIL", md)

    def test_gate_without_wait_says_so(self):
        wt = self.make_job("j1")
        rc, out, _ = self.gate("j1", wt, TEST_TAG="gate")
        self.assertEqual((rc, out.strip()), (0, "PASS"))
        log = (self.jobs / "j1" / "gate-1.log").read_text()
        self.assertEqual(log.splitlines()[0], "check lock: no wait")
        self.assertIn("- check lock: no wait", (self.jobs / "j1" / "gate-1.md").read_text())

    def test_gate_lock_busy_fails_without_running_checks(self):
        self.write_config(1)
        wt = self.make_job("j1")
        self.hold_lock("j1")
        t0 = time.time()
        rc, out, _ = self.gate("j1", wt, TEST_TAG="gate")
        self.assertLess(time.time() - t0, 20)
        self.assertEqual(rc, 1, out)
        self.assertRegex(out.strip(), r"^FAIL check lock busy: waited \d+s \(gate_timeout_sec\)$")
        md = (self.jobs / "j1" / "gate-1.md").read_text()
        self.assertIn("Result: FAIL", md)
        self.assertNotIn("timed out", md)
        self.assertFalse(self.ran("gate"))

    # ---- release ----

    def test_lock_is_free_after_a_failing_run(self):
        self.make_job("j1")
        rc, out, _ = self.run_cmd([JOB, "check", "j1"], TEST_TAG="a", TEST_EXIT=1)
        self.assertEqual(rc, 1, out)
        self.assertIn("CHECKS FAIL (exit 1)", out)
        rc, out, _ = self.run_cmd([JOB, "check", "j1"], TEST_TAG="b")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("waited", out)

    def test_gate_timeout_kills_checks_and_frees_lock(self):
        self.write_config(2)
        wt = self.make_job("j1")
        rc, out, _ = self.gate("j1", wt, TEST_TAG="gate", TEST_SLEEP=30)
        self.assertEqual(rc, 1, out)
        self.assertEqual(out.strip(), "FAIL checks.sh timed out")
        pid = int((self.tmp / "pid-gate").read_text().strip())
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        t0 = time.time()
        rc, out, _ = self.run_cmd([JOB, "check", "j1"], TEST_TAG="next")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("waited", out)
        s, _ = self.interval("next")
        self.assertLess(s - t0, 5)

    # ---- job check record ----

    def test_job_check_writes_record_on_clean_pass(self):
        wt = self.make_job("j1")
        rc, out, _ = self.run_cmd([JOB, "check", "j1"])
        self.assertEqual(rc, 0, out)
        rec = json.loads(self.record("j1").read_text())
        self.assertEqual(rec["head"], self.head(wt))
        self.assertRegex(rec["at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")

    def test_job_check_failing_run_leaves_no_record(self):
        self.make_job("j1")
        self.assertEqual(self.run_cmd([JOB, "check", "j1"])[0], 0)
        self.assertTrue(self.record("j1").exists())
        self.assertEqual(self.run_cmd([JOB, "check", "j1"], TEST_EXIT=1)[0], 1)
        self.assertFalse(self.record("j1").exists())

    def test_job_check_dirty_tree_leaves_no_record(self):
        wt = self.make_job("j1")
        (wt / "untracked.txt").write_text("x\n")
        rc, out, _ = self.run_cmd([JOB, "check", "j1"])
        self.assertEqual(rc, 0, out)
        self.assertFalse(self.record("j1").exists())

    def test_job_check_lock_busy(self):
        self.write_config(1)
        self.make_job("j1")
        self.hold_lock("j1")
        rc, out, _ = self.run_cmd([JOB, "check", "j1"], TEST_TAG="a")
        self.assertEqual(rc, 1, out)
        self.assertRegex(out.strip(), r"^ERROR j1 check lock busy: waited \d+s$")
        self.assertFalse(self.ran("a"))

    # ---- builder-check ----

    def test_builder_check_skips_when_record_matches_head(self):
        self.make_job("j1")
        self.assertEqual(self.run_cmd([JOB, "check", "j1"])[0], 0)
        p = self.builder_check("j1", TEST_TAG="bc", TEST_EXIT=1)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertFalse(self.ran("bc"))

    def test_builder_check_runs_after_new_commit(self):
        wt = self.make_job("j1")
        self.assertEqual(self.run_cmd([JOB, "check", "j1"])[0], 0)
        self.commit(wt, "c.txt")
        p = self.builder_check("j1", TEST_TAG="bc", TEST_EXIT=1)
        self.assertEqual(p.returncode, 2, p.stderr)
        self.assertTrue(self.ran("bc"))

    def test_builder_check_runs_on_dirty_tree(self):
        wt = self.make_job("j1")
        self.assertEqual(self.run_cmd([JOB, "check", "j1"])[0], 0)
        (wt / "untracked.txt").write_text("x\n")
        p = self.builder_check("j1", TEST_TAG="bc", TEST_EXIT=1)
        self.assertEqual(p.returncode, 2, p.stderr)
        self.assertTrue(self.ran("bc"))

    def test_builder_check_runs_without_record(self):
        self.make_job("j1")
        p = self.builder_check("j1", TEST_TAG="bc", TEST_EXIT=1)
        self.assertEqual(p.returncode, 2, p.stderr)
        self.assertIn("fake checks bc", p.stderr)

    def test_builder_check_runs_on_malformed_record(self):
        wt = self.make_job("j1")
        for bad in ("{not json", json.dumps({"head": "abc"}), json.dumps([self.head(wt)])):
            self.record("j1").write_text(bad)
            p = self.builder_check("j1", TEST_TAG="bc", TEST_EXIT=1)
            self.assertEqual(p.returncode, 2, bad + p.stderr)
        self.assertTrue(self.ran("bc"))

    def test_builder_check_passing_run(self):
        self.make_job("j1")
        p = self.builder_check("j1", TEST_TAG="bc")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertTrue(self.ran("bc"))
        self.assertFalse(self.record("j1").exists())  # only `job check` writes the record

    def test_builder_check_gives_up_on_busy_lock(self):
        self.make_job("j1")
        self.hold_lock("j1")
        t0 = time.time()
        p = self.builder_check("j1", TEST_TAG="bc", TEST_EXIT=1, FACTORY_BUILDER_CHECK_LOCK_WAIT_SEC="0.5")
        self.assertLess(time.time() - t0, 20)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertFalse(self.ran("bc"))

    def test_builder_check_waits_for_job_check(self):
        self.make_job("j1")
        c = self.start([JOB, "check", "j1"], TEST_TAG="check", TEST_SLEEP=1.5, TEST_EXIT=1)
        self.wait_started("check")
        p = self.builder_check("j1", TEST_TAG="bc", TEST_EXIT=1)
        self.finish(c)
        self.assertEqual(p.returncode, 2, p.stderr)
        self.assertNoOverlap("check", "bc")

    def test_builder_check_outside_jobs_runs_unlocked(self):
        wt = self.make_job("j1")
        other = self.tmp / "elsewhere" / "j1"
        other.mkdir(parents=True)
        shutil.copy(self.jobs / "j1" / "job.json", other / "job.json")
        transcript = self.tmp / "transcript-other.jsonl"
        transcript.write_text(json.dumps({"type": "user", "message": {
            "role": "user", "content": "Factory job: %s\nAgent: builder\n" % other}}) + "\n")
        self.hold_lock("j1")
        p = subprocess.run([sys.executable, str(BUILDER_CHECK)], cwd=str(self.tmp),
                           env=self.env(TEST_TAG="bc", TEST_EXIT=1, FACTORY_BUILDER_CHECK_LOCK_WAIT_SEC="0.5"),
                           input=json.dumps({"agent_transcript_path": str(transcript)}),
                           text=True, capture_output=True, timeout=90)
        self.assertEqual(p.returncode, 2, p.stderr)
        self.assertTrue(self.ran("bc"))
        self.assertFalse((other / "checks.lock").exists())
        self.assertTrue(wt.is_dir())

    def test_builder_check_stop_hook_active_exits_first(self):
        self.make_job("j1")
        self.hold_lock("j1")
        transcript = self.tmp / "t.jsonl"
        transcript.write_text("Factory job: %s\n" % (self.jobs / "j1"))
        p = subprocess.run([sys.executable, str(BUILDER_CHECK)], cwd=str(self.tmp), env=self.env(TEST_TAG="bc"),
                           input=json.dumps({"agent_transcript_path": str(transcript), "stop_hook_active": True}),
                           text=True, capture_output=True, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertFalse(self.ran("bc"))


if __name__ == "__main__":
    unittest.main()
