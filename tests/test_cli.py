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


FAKE_BROWSER = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["FAKE_ARGV_LOG"], "a") as f:
    f.write(json.dumps(sys.argv[1:]) + "\\n")
if os.environ.get("FAKE_WRITE", "1") == "1":
    for a in sys.argv[1:]:
        if a.startswith("--screenshot="):
            with open(a[len("--screenshot="):], "wb") as f:
                f.write(b"\\x89PNG\\r\\n\\x1a\\nfake")
"""


class ScreenshotTest(unittest.TestCase):
    url = "http://127.0.0.1:9"  # never contacted: screenshot talks only to the (fake) browser
    run_cli = CliTest.run_cli

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.browser = os.path.join(self.tmp.name, "fake-chrome")
        with open(self.browser, "w") as f:
            f.write(FAKE_BROWSER)
        os.chmod(self.browser, 0o755)
        self.log = os.path.join(self.tmp.name, "argv.log")

    def shot(self, *args, write=True, chrome=None):
        return self.run_cli("screenshot", *args, env={
            "FACTORY_CHROME": chrome or self.browser, "FAKE_ARGV_LOG": self.log,
            "FAKE_WRITE": "1" if write else "0"})

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as f:
            return [json.loads(line) for line in f]

    def test_default_widths_write_two_pngs_into_out_dir(self):
        code, out, err = self.shot("http://localhost:5173/?mock")
        self.assertEqual(code, 0, err)
        shots = os.path.join(self.tmp.name, "out", "screenshots")
        self.assertEqual(out.split(), [os.path.join(shots, "shot-1280.png"), os.path.join(shots, "shot-390.png")])
        for p in out.split():
            self.assertTrue(os.path.getsize(p) > 0)
        calls = self.calls()
        self.assertEqual(len(calls), 2)
        self.assertIn("--headless", calls[0])
        self.assertIn("--window-size=1280,900", calls[0])
        self.assertIn("--window-size=390,844", calls[1])
        self.assertIn("--blink-settings=preferredColorScheme=1", calls[0])
        self.assertEqual(calls[0][-1], "http://localhost:5173/?mock")

    def test_widths_name_out_height_and_dark(self):
        out_dir = os.path.join(self.tmp.name, "pics")
        code, out, err = self.shot("http://127.0.0.1:8080/board", "--widths", "800", "--name=board",
                                   "--out", out_dir, "--height", "600", "--dark")
        self.assertEqual(code, 0, err)
        self.assertEqual(out.split(), [os.path.join(out_dir, "board-800-dark.png")])
        call = self.calls()[0]
        self.assertIn("--window-size=800,600", call)
        self.assertIn("--blink-settings=preferredColorScheme=0", call)

    def test_out_defaults_to_the_steps_screenshot_dir(self):
        step_dir = os.path.join(self.tmp.name, "out", "screenshots", "review-2-ui")
        code, out, err = self.run_cli("screenshot", "http://localhost:5173/", "--widths", "390", "--name", "board", env={
            "FACTORY_CHROME": self.browser, "FAKE_ARGV_LOG": self.log, "FACTORY_SCREENSHOT_DIR": step_dir})
        self.assertEqual(code, 0, err)
        self.assertEqual(out.split(), [os.path.join(step_dir, "board-390.png")])
        # --out still wins over the step's folder
        other = os.path.join(self.tmp.name, "elsewhere")
        code, out, err = self.run_cli("screenshot", "http://localhost:5173/", "--widths", "390", "--out", other, env={
            "FACTORY_CHROME": self.browser, "FAKE_ARGV_LOG": self.log, "FACTORY_SCREENSHOT_DIR": step_dir})
        self.assertEqual(code, 0, err)
        self.assertEqual(out.split(), [os.path.join(other, "shot-390.png")])

    def test_out_defaults_to_cwd_without_out_dir(self):
        code, out, err = self.run_cli("screenshot", "http://[::1]:3000/", "--widths", "390", env={
            "FACTORY_CHROME": self.browser, "FAKE_ARGV_LOG": self.log, "FACTORY_OUT_DIR": None})
        self.assertEqual(code, 0, err)
        self.assertEqual(out.strip(), os.path.join(os.path.realpath(self.tmp.name), "screenshots", "shot-390.png"))

    def test_only_loopback_urls(self):
        for url in ("https://example.com/", "file:///etc/passwd", "http://10.0.0.5:3000/", "localhost:3000",
                    # parser mismatches: Chrome reads '\\' as '/', so it would open evil.example
                    "http://evil.example\\@localhost/", "http://127.1:9\\@localhost:5173/",
                    "http://u@localhost/", "http://localhost:5173/ x", "http://local\thost/"):
            code, _, err = self.shot(url)
            self.assertEqual(code, 2, url)
            self.assertIn("only captures the worktree's own server", err)
        self.assertEqual(self.calls(), [])

    def test_at_sign_outside_the_host_is_fine(self):
        code, _, err = self.shot("http://localhost:5173/u/a@b?to=x@y#c@d", "--widths", "390")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.calls()[0][-1], "http://localhost:5173/u/a@b?to=x@y#c@d")

    def test_bad_arguments(self):
        for args in ((), ("http://localhost/", "--widths", "abc"), ("http://localhost/", "--bogus"),
                     ("http://localhost/", "--name", "../x"), ("http://localhost/", "http://localhost/2")):
            code, _, _ = self.shot(*args)
            self.assertEqual(code, 2, args)
        self.assertEqual(self.calls(), [])

    def test_no_file_written_exits_1(self):
        code, out, err = self.shot("http://localhost:5173/", write=False)
        self.assertEqual(code, 1)
        self.assertIn("width 1280", err)
        self.assertEqual(out, "")

    def test_missing_browser_exits_69(self):
        code, _, err = self.shot("http://localhost:5173/", chrome=os.path.join(self.tmp.name, "nope"))
        self.assertEqual(code, 69)
        self.assertIn("no headless browser found", err)
        self.assertIn("nope", err)

    def test_warns_when_not_headless_shell(self):
        _, _, err = self.shot("http://localhost:5173/", "--widths", "390")
        self.assertIn("not chrome-headless-shell", err)
        shell_dir = os.path.join(self.tmp.name, "pw")
        os.mkdir(shell_dir)
        shell = os.path.join(shell_dir, "chrome-headless-shell")
        os.link(self.browser, shell)
        code, _, err = self.shot("http://localhost:5173/", "--widths", "390", chrome=shell)
        self.assertEqual(code, 0, err)
        self.assertNotIn("warning", err)

    def test_help_lists_screenshot(self):
        code, out, _ = self.run_cli("--help")
        self.assertEqual(code, 0)
        self.assertIn("factory screenshot URL", out)


if __name__ == "__main__":
    unittest.main()
