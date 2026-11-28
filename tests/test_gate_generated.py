"""Tests for config.generated_paths: the gate restores and commits regenerated
files, `job` records the regenerate commit, and `job check` restores only the
generated drift its own run created.

Run from the repo root: python3 -m unittest discover -s tests
"""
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
BIN = REPO / "templates" / "factory" / "bin"
GATE = BIN / "gate"
JOB = BIN / "job"
SUBJECT = "chore(factory): regenerate generated files"
PROTECTED = ["factory/checks.sh", "factory/config.json", "factory/bin/*", ".claude/agents/*"]
MISSING = object()


def load_factorylib():
    old = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(BIN))
    try:
        import factorylib
    finally:
        sys.path.remove(str(BIN))
        sys.dont_write_bytecode = old
    return factorylib


F = load_factorylib()


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="factory-gen-")).resolve()
        self.factory = self.tmp / "factory"
        self.jobs = self.factory / "jobs"
        self.jobs.mkdir(parents=True)
        (self.factory / "backlog").mkdir()
        self.home = self.tmp / "claude-home"  # no transcripts: cost scanning finds nothing
        self.home.mkdir()
        (self.tmp / "gitconfig").write_text("")
        self.write_config(["gen/**"])
        self.write_checks("exit 0\n")

    def tearDown(self):
        shutil.rmtree(str(self.tmp), ignore_errors=True)

    # ---- helpers ----

    def env(self, **extra):
        e = dict(os.environ, FACTORY_ROOT=str(self.tmp), CLAUDE_CONFIG_DIR=str(self.home),
                 PYTHONDONTWRITEBYTECODE="1", GIT_CONFIG_GLOBAL=str(self.tmp / "gitconfig"),
                 GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.com",
                 GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com")
        e.pop("FACTORY_JOB_ID", None)
        e.update(extra)
        return e

    def write_config(self, gen=MISSING, protected=PROTECTED):
        cfg = {"backlog": "local", "merge": "local", "gate_timeout_sec": 600,
               "protected_paths": list(protected),
               "models": {"agents": {"intake": "fable", "spec-writer": "opus", "builder": "opus",
                                     "approver": "opus"}},
               "reviewers": [{"name": "code-reviewer", "model": "sonnet", "when": "always"}]}
        if gen is not MISSING:
            cfg["generated_paths"] = gen
        (self.factory / "config.json").write_text(json.dumps(cfg))

    def write_checks(self, body):
        (self.factory / "checks.sh").write_text('touch "$FACTORY_ROOT/ran"\n' + body)

    def ran(self):
        return (self.tmp / "ran").exists()

    def git(self, cwd, *args):
        p = subprocess.run(["git"] + list(args), cwd=str(cwd), env=self.env(), capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, "git %s: %s" % (" ".join(args), p.stderr))
        return p.stdout

    def head(self, wt):
        return self.git(wt, "rev-parse", "HEAD").strip()

    def status(self, wt):
        return self.git(wt, "status", "--porcelain", "--untracked-files=all")

    def write(self, wt, rel, text):
        p = Path(wt) / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)

    def read(self, wt, rel):
        return (Path(wt) / rel).read_text()


class GateTest(Base):
    def make_wt(self, parent=None):
        wt = (parent or self.tmp) / "wt"
        wt.mkdir(parents=True)
        self.git(wt, "init", "-q", "-b", "main")
        self.write(wt, "gen/a.txt", "old\n")
        self.write(wt, "src.txt", "src\n")
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-q", "-m", "base")
        self.git(wt, "checkout", "-q", "-b", "factory/local-a")
        self.write(wt, "work.txt", "work\n")
        self.git(wt, "add", "-A")
        self.git(wt, "commit", "-q", "-m", "work")
        return wt

    def gate(self, wt, job_id="local-a"):
        out = wt.parent / "gate-1.md"
        env = self.env(FACTORY_JOB_ID=job_id) if job_id else self.env()
        p = subprocess.run([sys.executable, str(GATE), str(wt), "main", str(out)], cwd=str(self.tmp),
                           env=env, capture_output=True, text=True, timeout=120)
        return p, (out.read_text() if out.exists() else "")

    def test_drift_only_in_generated_paths_is_restored_before_checks(self):
        wt = self.make_wt()
        head = self.head(wt)
        self.write(wt, "gen/a.txt", "stale\n")
        self.git(wt, "add", "gen/a.txt")
        self.write(wt, "gen/new.txt", "untracked\n")
        self.write_checks('cat gen/a.txt > "$FACTORY_ROOT/seen"\ntest ! -e gen/new.txt\n')
        p, md = self.gate(wt)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(p.stdout.strip(), "PASS")
        self.assertTrue(self.ran())
        self.assertEqual((self.tmp / "seen").read_text(), "old\n")
        self.assertIn("Restored before checks:", md)
        self.assertIn("- `gen/a.txt`", md)
        self.assertIn("- `gen/new.txt`", md)
        self.assertEqual(self.status(wt), "")
        self.assertEqual(self.head(wt), head)

    def test_regenerated_files_are_committed(self):
        wt = self.make_wt()
        head = self.head(wt)
        self.write_checks("printf 'new\\n' > gen/a.txt\nmkdir -p gen/sub\nprintf 'c\\n' > gen/sub/c.txt\n")
        p, md = self.gate(wt)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertRegex(p.stdout.strip(), r"^PASS regenerated [0-9a-f]{12} \(2 files\)$")
        new = self.head(wt)
        self.assertEqual(self.git(wt, "rev-list", "--count", "%s..HEAD" % head).strip(), "1")
        self.assertEqual(self.git(wt, "rev-parse", "HEAD~1").strip(), head)
        self.assertEqual(self.git(wt, "log", "-1", "--format=%s").strip(), SUBJECT)
        self.assertIn("Factory-Job: local-a", self.git(wt, "log", "-1", "--format=%b"))
        files = self.git(wt, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split()
        self.assertEqual(sorted(files), ["gen/a.txt", "gen/sub/c.txt"])
        self.assertEqual(self.status(wt), "")
        self.assertIn(p.stdout.split()[2], new)
        self.assertIn("Regenerate commit: `%s`" % new, md)
        self.assertIn("Result: PASS", md)

    def test_bad_job_id_gets_no_trailer(self):
        wt = self.make_wt()
        self.write_checks("printf 'new\\n' > gen/a.txt\n")
        p, _ = self.gate(wt, job_id="bad id\nX-Evil: 1")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.git(wt, "log", "-1", "--format=%B").strip(), SUBJECT)

    def test_uncommitted_change_outside_generated_paths_fails_and_restores_nothing(self):
        wt = self.make_wt()
        self.write(wt, "gen/a.txt", "stale\n")
        self.write(wt, "src.txt", "edited\n")
        p, md = self.gate(wt)
        self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
        self.assertEqual(p.stdout.strip(), "FAIL uncommitted changes in worktree")
        self.assertFalse(self.ran())
        self.assertEqual(self.read(wt, "gen/a.txt"), "stale\n")
        self.assertEqual(self.read(wt, "src.txt"), "edited\n")
        self.assertNotIn("Restored before checks", md)

    def test_checks_writing_outside_generated_paths_fails(self):
        wt = self.make_wt()
        head = self.head(wt)
        self.write_checks("printf 'new\\n' > gen/a.txt\nprintf 'oops\\n' > src.txt\n")
        p, _ = self.gate(wt)
        self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
        self.assertEqual(p.stdout.strip(), "FAIL checks.sh changed files outside generated_paths: src.txt")
        self.assertEqual(self.head(wt), head)
        self.assertEqual(self.read(wt, "gen/a.txt"), "old\n")
        self.assertEqual(self.read(wt, "src.txt"), "oops\n")

    def test_failing_checks_commit_nothing_and_restore_generated(self):
        wt = self.make_wt()
        head = self.head(wt)
        self.write_checks("printf 'new\\n' > gen/a.txt\nprintf 'u\\n' > gen/u.txt\nexit 1\n")
        p, _ = self.gate(wt)
        self.assertEqual(p.returncode, 1, p.stdout + p.stderr)
        self.assertEqual(p.stdout.strip(), "FAIL checks.sh exited 1")
        self.assertEqual(self.head(wt), head)
        self.assertEqual(self.read(wt, "gen/a.txt"), "old\n")
        self.assertFalse((wt / "gen" / "u.txt").exists())
        self.assertEqual(self.status(wt), "")

    def test_empty_or_missing_generated_paths_behave_as_before(self):
        mds = []
        for i, gen in enumerate([MISSING, None, []]):
            with self.subTest(gen=gen):
                self.write_config(gen)
                wt = self.make_wt(self.tmp / ("v%d" % i))
                head = self.head(wt)
                self.write_checks("printf 'new\\n' > gen/a.txt\n")
                p, md = self.gate(wt)
                self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
                self.assertEqual(p.stdout.strip(), "PASS")
                self.assertEqual(self.head(wt), head)
                self.assertEqual(self.read(wt, "gen/a.txt"), "new\n")  # drift left behind, as today
                self.assertNotIn("Generated files", md)
                mds.append(md)
                # a dirty generated file before the gate still fails, as today
                (self.tmp / "ran").unlink()
                p, _ = self.gate(wt)
                self.assertEqual(p.stdout.strip(), "FAIL uncommitted changes in worktree")
                self.assertFalse(self.ran())
                self.assertEqual(self.read(wt, "gen/a.txt"), "new\n")
        self.assertEqual(mds[0], mds[1])
        self.assertEqual(mds[0], mds[2])

    def test_overlap_with_protected_paths_is_a_config_error(self):
        self.write_config(["factory/**"], protected=["factory/bin/*"])
        wt = self.make_wt()
        head = self.head(wt)
        self.write(wt, "gen/a.txt", "stale\n")
        p, md = self.gate(wt)
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertTrue(p.stdout.strip().startswith("ERROR config: "), p.stdout)
        self.assertIn("Result: ERROR", md)
        self.assertFalse(self.ran())
        self.assertEqual(self.read(wt, "gen/a.txt"), "stale\n")
        self.assertEqual(self.head(wt), head)

    def test_file_matching_both_lists_is_never_committed(self):
        # The lists pass validation, but gen/x.json matches both at runtime.
        self.write_config(["gen/**"], protected=["factory/bin/*", "*/x.json"])
        self.assertIsNone(F.generated_paths_error(json.loads((self.factory / "config.json").read_text())))
        wt = self.make_wt()
        head = self.head(wt)
        self.write_checks("printf 'new\\n' > gen/a.txt\nprintf '{}' > gen/x.json\n")
        p, md = self.gate(wt)
        self.assertEqual(p.returncode, 3, p.stdout + p.stderr)
        self.assertTrue(p.stdout.strip().startswith("ERROR config: "), p.stdout)
        self.assertIn("gen/x.json", p.stdout)
        self.assertIn("Result: ERROR", md)
        self.assertEqual(self.head(wt), head)
        self.assertEqual(self.read(wt, "gen/x.json"), "{}")


class ValidationTest(unittest.TestCase):
    def err(self, gen, protected=PROTECTED):
        return F.generated_paths_error({"generated_paths": gen, "protected_paths": protected})

    def test_valid(self):
        self.assertIsNone(F.generated_paths_error({}))
        for gen in (None, [], ["gen/**"], ["backend/bindings/*", "backend/.sqlx/**"]):
            self.assertIsNone(self.err(gen), gen)

    def test_invalid(self):
        for gen in ("gen/**", [""], [5], ["/abs/**"], ["a/../b"], [".."], [".git"], [".git/hooks/*"],
                    ["factory/bin/*"], ["factory/**"], ["factory/bin/job"], ["*"]):
            self.assertIsNotNone(self.err(gen), gen)

    def test_matching(self):
        config = {"generated_paths": ["backend/bindings/*"], "protected_paths": ["*/x.ts"]}
        self.assertTrue(F.is_generated("backend/bindings/a/b.ts", config))
        self.assertFalse(F.is_generated("backend/bindings/a/x.ts", config))  # also protected
        self.assertFalse(F.is_generated("backend/src/a.rs", config))
        config["generated_paths"] = ["backend/bindings/**"]
        self.assertTrue(F.is_generated("backend/bindings/a/b.ts", config))


class JobTest(Base):
    """`job` with a local merge: the main checkout is self.tmp, the job worktree is
    a real `git worktree` of it."""

    def setUp(self):
        super().setUp()
        (self.tmp / ".gitignore").write_text("factory/\nworktrees/\nclaude-home/\ngitconfig\nran\nseen\n")
        self.git(self.tmp, "init", "-q", "-b", "main")
        self.write(self.tmp, "gen/a.txt", "v1\n")
        self.write(self.tmp, "gen/b.txt", "b\n")
        self.write(self.tmp, "gen/[ab].txt", "ab\n")
        self.write(self.tmp, "schema.txt", "v1\n")
        self.write(self.tmp, "src.txt", "src\n")
        self.git(self.tmp, "add", "-A")
        self.git(self.tmp, "commit", "-q", "-m", "base")
        self.wt = self.tmp / "worktrees" / "local-a"
        self.git(self.tmp, "worktree", "add", "-q", "-b", "factory/local-a", str(self.wt), "main")
        self.write(self.wt, "work.txt", "work\n")
        self.git(self.wt, "add", "-A")
        self.git(self.wt, "commit", "-q", "-m", "work")
        (self.factory / "backlog" / "local-a.md").write_text("---\ntitle: a\nstatus: ready\n---\n")

    def add_job(self, stage):
        j = job_fixture("local-a", stage, [{"name": "code-reviewer", "model": "sonnet",
                                             "model_id": "claude-sonnet-5-5"}])
        j["worktree"] = str(self.wt)
        j["branch"] = "factory/local-a"
        j["verdicts"]["gate"] = {}
        j["verdicts"]["review"] = {}
        d = self.jobs / "local-a"
        d.mkdir(parents=True, exist_ok=True)
        (d / "job.json").write_text(json.dumps(j, indent=2) + "\n")

    def job(self):
        return json.loads((self.jobs / "local-a" / "job.json").read_text())

    def run_job(self, *args):
        return subprocess.run([sys.executable, str(JOB)] + list(args), cwd=str(self.tmp), env=self.env(),
                              text=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=120)

    def next_line(self):
        p = self.run_job("next", "local-a")
        lines = p.stdout.strip().splitlines()
        self.assertEqual(len(lines), 1, p.stdout + p.stderr)
        return lines[0]

    def test_gate_stage_records_regenerate_commit_without_a_round(self):
        self.add_job("gate")
        self.write_checks("printf 'v2\\n' > gen/a.txt\n")
        self.assertEqual(self.next_line(), "local-a review SPAWN code-reviewer:sonnet out=review-1-code-reviewer.md")
        j = self.job()
        self.assertEqual(j["stage"], "review")
        self.assertEqual(j["round"], 1)
        self.assertEqual(j["verdicts"]["gate"], {"1": "PASS"})
        sha = self.head(self.wt)
        self.assertEqual(j["regenerated"], [{"gate": "gate-1.md", "round": 1, "sha": sha, "files": ["gen/a.txt"]}])
        self.assertEqual(self.git(self.wt, "log", "-1", "--format=%s").strip(), SUBJECT)
        self.assertIn("Factory-Job: local-a", self.git(self.wt, "log", "-1", "--format=%b"))
        self.assertEqual(self.status(self.wt), "")

    def test_gate_stage_without_regeneration_records_nothing(self):
        self.add_job("gate")
        self.assertEqual(self.next_line(), "local-a review SPAWN code-reviewer:sonnet out=review-1-code-reviewer.md")
        self.assertNotIn("regenerated", self.job())

    def test_config_error_keeps_stage_and_round(self):
        self.write_config(["factory/**"], protected=["factory/bin/*"])
        self.add_job("gate")
        line = self.next_line()
        self.assertTrue(line.startswith("ERROR local-a: config: generated_paths entry"), line)
        j = self.job()
        self.assertEqual(j["stage"], "gate")
        self.assertEqual(j["round"], 1)
        self.assertEqual(j["verdicts"]["gate"], {})
        self.assertNotIn("regenerated", j)
        self.assertEqual(list((self.jobs / "local-a").glob("feedback-*.md")), [])
        self.assertFalse(self.ran())

    def test_merge_gate_commits_drift_from_base_and_fast_forwards(self):
        # Base moves on: schema.txt changes, so the checks regenerate gen/a.txt after the merge.
        self.write(self.tmp, "schema.txt", "v2\n")
        self.git(self.tmp, "commit", "-q", "-am", "schema v2")
        self.add_job("merging")
        self.write_checks("cp schema.txt gen/a.txt\n")
        self.assertEqual(self.next_line(), "local-a merged DONE merged")
        j = self.job()
        self.assertEqual(j["stage"], "merged")
        self.assertEqual(j["verdicts"]["merge_gate"], {"1": "PASS"})
        self.assertEqual(len(j["regenerated"]), 1)
        rec = j["regenerated"][0]
        self.assertEqual(rec["gate"], "merge-gate-1.md")
        self.assertEqual(rec["files"], ["gen/a.txt"])
        self.assertEqual(self.head(self.tmp), rec["sha"])
        self.assertEqual(self.git(self.tmp, "log", "-1", "--format=%s").strip(), SUBJECT)
        self.assertEqual(self.read(self.tmp, "gen/a.txt"), "v2\n")

    def test_check_restores_only_drift_its_run_created(self):
        self.add_job("build")
        # builder edits from before the run, inside and outside the generated paths
        self.write(self.wt, "gen/a.txt", "mine\n")
        self.write(self.wt, "src.txt", "mine\n")
        self.write_checks("printf 'r\\n' > 'gen/[ab].txt'\nprintf 'r\\n' > gen/b.txt\nprintf 'u\\n' > gen/new.txt\n")
        p = self.run_job("check", "local-a")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        lines = p.stdout.strip().splitlines()
        self.assertEqual(lines[-2], "RESTORED generated: gen/[ab].txt, gen/b.txt, gen/new.txt "
                                    "(the gate commits regenerated files)")
        self.assertEqual(lines[-1], "CHECKS PASS (exit 0)")
        self.assertEqual(self.read(self.wt, "gen/a.txt"), "mine\n")  # a literal pathspec: [ab] did not match it
        self.assertEqual(self.read(self.wt, "src.txt"), "mine\n")
        self.assertEqual(self.read(self.wt, "gen/[ab].txt"), "ab\n")
        self.assertEqual(self.read(self.wt, "gen/b.txt"), "b\n")
        self.assertFalse((self.wt / "gen" / "new.txt").exists())

    def test_check_with_empty_generated_paths_restores_nothing(self):
        self.write_config([])
        self.add_job("build")
        self.write_checks("printf 'r\\n' > gen/b.txt\n")
        p = self.run_job("check", "local-a")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertNotIn("RESTORED", p.stdout)
        self.assertEqual(self.read(self.wt, "gen/b.txt"), "r\n")


if __name__ == "__main__":
    unittest.main()
