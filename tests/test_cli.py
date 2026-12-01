"""bin/factory against a tiny local fake of the factory server, in temp dirs."""
import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(ROOT, "bin", "factory")
SECRET_VALUE = "sk_live_do_not_print_me"


class FakeFactory(BaseHTTPRequestHandler):
    calls = []
    reply = {"status": "pending"}

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        FakeFactory.calls.append({
            "path": self.path,
            "token": self.headers.get("x-factory-run-token"),
            "ctype": self.headers.get("content-type"),
            "body": body,
        })
        if self.headers.get("x-factory-run-token") != "tok-1":
            return self._send(401, {"error": "unknown run token"})
        if self.path != "/api/agent/secrets/need":
            return self._send(404, {"error": "Not found"})
        self._send(200, dict(FakeFactory.reply, request={"id": "req-1", "name": body.get("name"), "state": "open"}))

    def _send(self, code, data):
        raw = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *a):
        pass


class CliTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), FakeFactory)
        cls.url = "http://127.0.0.1:%d" % cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        FakeFactory.calls = []
        FakeFactory.reply = {"status": "pending"}
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def run_cli(self, *args, env=None, cwd=None):
        base = {k: v for k, v in os.environ.items() if not k.startswith("FACTORY_")}
        base.pop("GH_TOKEN", None)
        base.update({
            "FACTORY_URL": self.url,
            "FACTORY_RUN_TOKEN": "tok-1",
            "FACTORY_RUN_ID": "api-20261201-ab12",
            "FACTORY_PROJECT_ROOT": self.tmp.name,
            "FACTORY_OUT_DIR": os.path.join(self.tmp.name, "out"),
        })
        for k, v in (env or {}).items():
            if v is None:
                base.pop(k, None)
            else:
                base[k] = v
        p = subprocess.run([sys.executable, CLI] + list(args), env=base, cwd=cwd or self.tmp.name,
                           capture_output=True, text=True, timeout=30)
        return p.returncode, p.stdout, p.stderr

    def test_executable_with_python_shebang(self):
        self.assertTrue(os.access(CLI, os.X_OK))
        with open(CLI) as f:
            self.assertEqual(f.readline().strip(), "#!/usr/bin/env python3")

    def test_need_available_in_env(self):
        code, out, err = self.run_cli("secret", "need", "GH_TOKEN", env={"GH_TOKEN": SECRET_VALUE})
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), "GH_TOKEN is available as $GH_TOKEN")
        self.assertNotIn(SECRET_VALUE, out + err)
        self.assertEqual(FakeFactory.calls, [])

    def test_need_files_request_and_exits_75(self):
        code, out, err = self.run_cli("secret", "need", "GH_TOKEN", "--why", "push the branch")
        self.assertEqual(code, 75, err)
        self.assertIn("STOP now: finish your turn with the line `WAITING-FOR-SECRET GH_TOKEN`.", out)
        self.assertIn("resumes this session with $GH_TOKEN set", out)
        self.assertEqual(len(FakeFactory.calls), 1)
        c = FakeFactory.calls[0]
        self.assertEqual(c["path"], "/api/agent/secrets/need")
        self.assertEqual(c["token"], "tok-1")
        self.assertTrue(c["ctype"].startswith("application/json"))
        self.assertEqual(c["body"], {"name": "GH_TOKEN", "why": "push the branch"})

    def test_need_why_equals_form(self):
        code, _, _ = self.run_cli("secret", "need", "GH_TOKEN", "--why=deploy")
        self.assertEqual(code, 75)
        self.assertEqual(FakeFactory.calls[0]["body"]["why"], "deploy")

    def test_need_granted_but_not_in_env_still_stops(self):
        FakeFactory.reply = {"status": "granted"}
        code, out, _ = self.run_cli("secret", "need", "GH_TOKEN")
        self.assertEqual(code, 75)
        self.assertIn("granted", out)
        self.assertIn("WAITING-FOR-SECRET GH_TOKEN", out)

    def test_need_denied(self):
        FakeFactory.reply = {"status": "denied"}
        code, out, _ = self.run_cli("secret", "need", "GH_TOKEN")
        self.assertEqual(code, 77)
        self.assertIn("denied", out)

    def test_need_bad_token(self):
        code, _, err = self.run_cli("secret", "need", "GH_TOKEN", env={"FACTORY_RUN_TOKEN": "wrong"})
        self.assertEqual(code, 1)
        self.assertIn("token", err)

    def test_need_server_down(self):
        code, _, err = self.run_cli("secret", "need", "GH_TOKEN", env={"FACTORY_URL": "http://127.0.0.1:9"})
        self.assertEqual(code, 69)
        self.assertIn("could not reach the factory", err)

    def test_need_missing_env_is_friendly(self):
        code, _, err = self.run_cli("secret", "need", "GH_TOKEN", env={"FACTORY_URL": None})
        self.assertEqual(code, 2)
        self.assertIn("FACTORY_URL is not set", err)
        self.assertNotIn("Traceback", err)

    def test_need_bad_name(self):
        code, _, err = self.run_cli("secret", "need", "gh-token")
        self.assertEqual(code, 2)
        self.assertIn("UPPER_SNAKE_CASE", err)
        self.assertEqual(FakeFactory.calls, [])

    def test_has(self):
        code, out, err = self.run_cli("secret", "has", "GH_TOKEN", env={"GH_TOKEN": SECRET_VALUE})
        self.assertEqual(code, 0)
        self.assertNotIn(SECRET_VALUE, out + err)
        code, out, _ = self.run_cli("secret", "has", "GH_TOKEN")
        self.assertEqual(code, 1)
        self.assertEqual(FakeFactory.calls, [])

    def write_checks(self, script):
        os.makedirs(os.path.join(self.tmp.name, ".factory"), exist_ok=True)
        with open(os.path.join(self.tmp.name, ".factory", "checks.md"), "w") as f:
            f.write("# Checks\n\nRun these.\n\n```sh\n%s\n```\n\nMore prose.\n" % script)

    def test_check_runs_block_in_cwd(self):
        work = os.path.join(self.tmp.name, "wt")
        os.makedirs(work)
        self.write_checks("echo first\npwd\necho to-stderr >&2")
        code, out, err = self.run_cli("check", cwd=work)
        self.assertEqual(code, 0, err)
        self.assertIn("first", out)
        self.assertIn(os.path.realpath(work), os.path.realpath(out.splitlines()[1]))
        self.assertIn("to-stderr", err)
        self.assertEqual(out.splitlines()[-1], "CHECKS PASS")

    def test_check_exit_code_and_stops_on_failure(self):
        self.write_checks("echo before\n(exit 3)\necho after")
        code, out, _ = self.run_cli("check")
        self.assertEqual(code, 3)
        self.assertIn("before", out)
        self.assertNotIn("after", out)
        self.assertEqual(out.splitlines()[-1], "CHECKS FAIL (exit 3)")

    def test_check_runs_one_at_a_time_per_worktree(self):
        log = os.path.join(self.tmp.name, "order.log")
        self.write_checks("echo start >> %s\nsleep 0.4\necho end >> %s" % (log, log))
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            runs = list(pool.map(lambda _: self.run_cli("check"), range(2)))
        self.assertEqual([r[0] for r in runs], [0, 0])
        with open(log) as f:
            self.assertEqual(f.read().split(), ["start", "end", "start", "end"])
        self.assertTrue(any("waiting for it to finish" in r[2] for r in runs))

    def test_check_without_checks_file(self):
        code, _, err = self.run_cli("check")
        self.assertEqual(code, 1)
        self.assertIn("checks.md", err)

    def test_check_without_project_root(self):
        code, _, err = self.run_cli("check", env={"FACTORY_PROJECT_ROOT": None})
        self.assertEqual(code, 2)
        self.assertIn("FACTORY_PROJECT_ROOT is not set", err)

    def test_out(self):
        code, out, _ = self.run_cli("out", "build-1.md")
        self.assertEqual(code, 0)
        self.assertEqual(out.strip(), os.path.join(self.tmp.name, "out", "build-1.md"))
        self.assertTrue(os.path.isdir(os.path.join(self.tmp.name, "out")))
        code, _, err = self.run_cli("out", "../escape.md")
        self.assertEqual(code, 2)
        code, _, err = self.run_cli("out", "x.md", env={"FACTORY_OUT_DIR": None})
        self.assertIn("FACTORY_OUT_DIR is not set", err)

    def test_help_and_unknown(self):
        code, out, _ = self.run_cli("--help")
        self.assertEqual(code, 0)
        self.assertIn("factory secret need", out)
        code, _, err = self.run_cli("bogus")
        self.assertEqual(code, 2)
        self.assertIn("unknown command", err)


if __name__ == "__main__":
    unittest.main()
