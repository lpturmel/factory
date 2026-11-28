"""Shared helpers for the factory scripts. Python 3 stdlib only.

Every script lives in <project>/factory/bin/ of the MAIN checkout and is always
invoked from there, so ROOT is the main checkout even when the work happens in
a job worktree.
"""
import datetime
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(os.environ.get("FACTORY_ROOT") or Path(__file__).resolve().parents[2])
FACTORY = ROOT / "factory"
JOBS = FACTORY / "jobs"
CONFIG_PATH = FACTORY / "config.json"
RISKS = ["low", "medium", "high"]


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def die(msg, code=2):
    print("ERROR " + msg)
    sys.exit(code)


def load_config():
    try:
        return json.loads(CONFIG_PATH.read_text())
    except FileNotFoundError:
        die("no factory/config.json at %s" % CONFIG_PATH)
    except json.JSONDecodeError as e:
        die("factory/config.json is not valid JSON: %s" % e)


def atomic_write(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-", suffix=path.suffix)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, str(path))


def atomic_write_json(path, obj):
    atomic_write(path, json.dumps(obj, indent=2, sort_keys=False) + "\n")


# ---------- progress.json (liveness for the dashboard) ----------
#
# factory/jobs/<id>/progress.json says what a job is waiting on while `job next`
# (or feedback/approve/merge) has spawned agents or is running the gate. It is
# optional, never read by the scripts' own logic, and never touches job.json.
# Writes hold an flock on jobs/<id>/.progress.lock (never the job's .lock, which
# `job next` holds while the gate runs checks.sh, and checks.sh may call
# `job progress`).

PROGRESS_AGENT_WINDOW_SEC = 60 * 60
PROGRESS_TEXT_MAX = 200
PROGRESS_URL_MAX = 2000
_PROGRESS_URL_RE = re.compile(r"^https?://", re.I)


def iso_in(sec):
    t = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(seconds=int(sec))
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def progress_path(jid):
    return JOBS / jid / "progress.json"


class _progress_lock:
    def __init__(self, jid):
        self.path = JOBS / jid / ".progress.lock"
        self.fh = None

    def __enter__(self):
        import fcntl
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fh = open(self.path, "w")
        fcntl.flock(self.fh, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        import fcntl
        try:
            fcntl.flock(self.fh, fcntl.LOCK_UN)
        finally:
            self.fh.close()
        return False


def _progress_read(jid):
    try:
        rec = json.loads(progress_path(jid).read_text())
    except (OSError, ValueError):
        return None
    return rec if isinstance(rec, dict) else None


def progress_write(jid, record):
    """Replace the job's progress record. Fills version/job/started_at/heartbeat_at."""
    t = now()
    rec = {"version": 1, "job": jid}
    rec.update(record)
    rec.setdefault("started_at", t)
    rec.setdefault("heartbeat_at", t)
    with _progress_lock(jid):
        atomic_write_json(progress_path(jid), rec)
    return rec


def progress_touch(jid, window_sec=PROGRESS_AGENT_WINDOW_SEC):
    """Push heartbeat_at and until forward on an agent record. No-op otherwise.
    Returns True if it wrote."""
    with _progress_lock(jid):
        rec = _progress_read(jid)
        if not rec or rec.get("waiting_on") != "agent":
            return False
        rec["heartbeat_at"] = now()
        rec["until"] = iso_in(window_sec)
        atomic_write_json(progress_path(jid), rec)
    return True


def progress_clear(jid):
    with _progress_lock(jid):
        try:
            progress_path(jid).unlink()
        except FileNotFoundError:
            pass


def clean_progress_url(url):
    """The URL if it is http(s) and at most PROGRESS_URL_MAX characters, else None."""
    if not isinstance(url, str) or len(url) > PROGRESS_URL_MAX or not _PROGRESS_URL_RE.match(url):
        return None
    if any(c.isspace() or ord(c) < 32 for c in url):
        return None
    return url


def progress_detail(jid, text=None, url=None):
    """Set detail {text?, url?} on a gate record. No-op (returns False) when there
    is no record or it is not waiting on the gate."""
    with _progress_lock(jid):
        rec = _progress_read(jid)
        if not rec or rec.get("waiting_on") != "gate":
            return False
        detail = {}
        if isinstance(text, str) and text.strip():
            detail["text"] = " ".join(text.split())[:PROGRESS_TEXT_MAX]
        u = clean_progress_url(url)
        if u:
            detail["url"] = u
        if detail:
            rec["detail"] = detail
        else:
            rec.pop("detail", None)
        rec["heartbeat_at"] = now()
        atomic_write_json(progress_path(jid), rec)
    return True


def summary_md(bullets, body=""):
    """A script-written stage file: ## Summary with 3-5 bullets, then body."""
    bullets = [b for b in bullets if b][:5]
    while len(bullets) < 3:
        bullets.append("-")
    out = "## Summary\n\n" + "".join("- %s\n" % b for b in bullets)
    if body:
        out += "\n" + body.rstrip() + "\n"
    return out


# ---------- front matter (local backlog files) ----------

FM_RE = re.compile(r"\A---\n(.*?)\n---\n?", re.S)


def parse_front_matter(text):
    m = FM_RE.match(text)
    if not m:
        return {}, text
    meta = {}
    for line in m.group(1).splitlines():
        if ":" in line and not line.lstrip().startswith("#"):
            k, v = line.split(":", 1)
            meta[k.strip()] = v.strip().strip('"').strip("'")
    return meta, text[m.end():]


def set_front_matter_key(text, key, value):
    m = FM_RE.match(text)
    if not m:
        return "---\n%s: %s\n---\n%s" % (key, value, text)
    lines = m.group(1).splitlines()
    for i, line in enumerate(lines):
        if line.split(":", 1)[0].strip() == key:
            lines[i] = "%s: %s" % (key, value)
            break
    else:
        lines.append("%s: %s" % (key, value))
    return "---\n" + "\n".join(lines) + "\n---\n" + text[m.end():]


# ---------- models ----------

def resolve_model(alias, config):
    aliases = (config.get("models") or {}).get("aliases") or {}
    return aliases.get(alias, alias)


EFFORTS = ["low", "medium", "high", "xhigh", "max"]
FIXED_AGENTS = ["intake", "spec-writer", "builder", "approver"]


def _shown(v):
    """A config value made safe to echo on one line: JSON-quoted, at most 40 characters."""
    s = v[:38] if isinstance(v, str) else v  # 38 + two quotes
    try:
        out = json.dumps(s)
    except (TypeError, ValueError):
        out = repr(s)
    return out[:40]


def known_agents(config):
    names = list(FIXED_AGENTS)
    for r in config.get("reviewers") or []:
        if isinstance(r, dict) and isinstance(r.get("name"), str):
            names.append(r["name"])
    return names


def efforts_error(config):
    """None if models.efforts is absent or valid; otherwise a one-line message."""
    models = config.get("models")
    if not isinstance(models, dict) or "efforts" not in models:
        return None
    efforts = models["efforts"]
    allowed = "allowed: %s" % ", ".join(EFFORTS)
    if not isinstance(efforts, dict):
        return "config models.efforts must be an object of agent -> effort (%s)" % allowed
    known = known_agents(config)
    for k, v in efforts.items():
        if k not in known:
            return "config models.efforts key %s is not a known agent (agents: %s; %s)" % (
                _shown(k), ", ".join(known), allowed)
        if not isinstance(v, str) or v not in EFFORTS:
            return "config models.efforts[%s] = %s is not a valid effort (%s)" % (_shown(k), _shown(v), allowed)
    return None


def effort_for(config, agent):
    """The configured effort for agent, or None. Assumes efforts_error(config) is None."""
    models = config.get("models")
    efforts = models.get("efforts") if isinstance(models, dict) else None
    if not isinstance(efforts, dict):
        return None
    v = efforts.get(agent)
    return v if isinstance(v, str) and v in EFFORTS else None


def model_for_risk(model, risk):
    """A reviewer's model is an alias, or {risk: alias}."""
    if isinstance(model, dict):
        if risk in model:
            return model[risk]
        # fall back to the nearest lower risk, then anything
        for r in reversed(RISKS[: RISKS.index(risk) + 1] if risk in RISKS else []):
            if r in model:
                return model[r]
        return next(iter(model.values()))
    return model


# ---------- routing ----------

def reviewer_matches(when, risk, surfaces):
    whens = when if isinstance(when, list) else [when]
    for w in whens:
        if w == "always":
            return True
        if w in RISKS:
            if risk in RISKS and RISKS.index(risk) >= RISKS.index(w):
                return True
        elif w in surfaces:
            return True
    return False


def route(config, risk, surfaces):
    out = []
    for r in config.get("reviewers") or []:
        if reviewer_matches(r.get("when", "always"), risk, surfaces):
            alias = model_for_risk(r.get("model", "sonnet"), risk)
            out.append({"name": r["name"], "model": alias, "model_id": resolve_model(alias, config)})
    return out


# ---------- shell ----------

def run(cmd, cwd=None, check=False, input=None, timeout=None, env=None):
    p = subprocess.run(cmd, cwd=str(cwd) if cwd else None, input=input, text=True,
                       capture_output=True, timeout=timeout, env=env)
    if check and p.returncode != 0:
        raise RuntimeError("%s failed (%d): %s" % (" ".join(cmd), p.returncode,
                                                    (p.stderr or p.stdout).strip()[-800:]))
    return p


def git(*args, cwd=None, check=True):
    return run(["git"] + list(args), cwd=cwd or ROOT, check=check)


def _git_dirs(cwd, *flags):
    """Resolved paths printed by `git rev-parse <flags>` run in cwd, or None on any
    failure (git missing, timeout, not a repo). Relative output is joined to cwd."""
    try:
        p = run(["git", "rev-parse"] + list(flags), cwd=cwd, timeout=10)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    lines = p.stdout.splitlines() if p.returncode == 0 else []
    if len(lines) != len(flags):
        return None
    try:
        return [(Path(cwd) / line).resolve() for line in lines]
    except (OSError, RuntimeError, ValueError):
        return None


def main_checkout_error():
    """None when the caller's cwd is inside the main checkout ROOT; otherwise the
    message telling the user where to run /factory. Fails closed: if git cannot
    answer for the cwd or for ROOT, the cwd is treated as a mismatch."""
    try:
        root = ROOT.resolve()
    except (OSError, RuntimeError):
        root = ROOT
    try:
        cwd = Path(os.getcwd()).resolve()
    except (OSError, RuntimeError):
        cwd = None
    shown = str(cwd) if cwd is not None else (os.environ.get("PWD") or "?")
    msg = "run /factory from %s (this session is in %s); project permissions only apply there" % (root, shown)
    if cwd is None:
        return msg
    here = _git_dirs(cwd, "--show-toplevel", "--git-common-dir")
    there = _git_dirs(root, "--git-common-dir")
    if here is None or there is None:
        return msg
    toplevel, common = here
    if toplevel == root and common == there[0]:
        return None
    return msg


# ---------- generated paths ----------
#
# config.generated_paths: fnmatch globs (repo-relative, like protected_paths) for
# committed files that checks.sh regenerates. The gate restores drift in them
# before checks and commits drift a passing run leaves behind. A path that also
# matches protected_paths is never generated.

REGEN_SUBJECT = "chore(factory): regenerate generated files"
_JOB_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def _globs(config, key):
    v = config.get(key)
    return [p for p in v if isinstance(p, str)] if isinstance(v, list) else []


def generated_paths_error(config):
    """None if generated_paths is absent, null or valid; otherwise a one-line message."""
    import fnmatch
    gen = config.get("generated_paths")
    if gen is None:
        return None
    if not isinstance(gen, list) or not all(isinstance(g, str) and g for g in gen):
        return "generated_paths must be a list of non-empty strings"
    protected = _globs(config, "protected_paths")
    for g in gen:
        if g.startswith("/"):
            return "generated_paths entry %s must be relative to the repo root" % _shown(g)
        if ".." in g.split("/"):
            return "generated_paths entry %s must not contain a '..' segment" % _shown(g)
        if g == ".git" or g.startswith(".git/"):
            return "generated_paths entry %s must not be inside .git" % _shown(g)
        for q in protected:
            if g == q or fnmatch.fnmatch(g, q) or fnmatch.fnmatch(q, g):
                return "generated_paths entry %s overlaps protected_paths entry %s" % (_shown(g), _shown(q))
    return None


def generated_list(config):
    """The generated_paths globs. Assumes generated_paths_error(config) is None."""
    return _globs(config, "generated_paths")


def matches_generated(path, config):
    import fnmatch
    return any(fnmatch.fnmatch(path, p) for p in generated_list(config))


def matches_protected(path, config):
    import fnmatch
    return any(fnmatch.fnmatch(path, p) for p in _globs(config, "protected_paths"))


def is_generated(path, config):
    """True if path matches generated_paths and no protected_paths entry."""
    return matches_generated(path, config) and not matches_protected(path, config)


def status_paths(cwd):
    """[(XY code, repo-relative path)] from `git status --porcelain=v1 -z -uall --no-renames`."""
    out = git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", cwd=cwd).stdout
    return [(e[:2], e[3:]) for e in out.split("\0") if len(e) > 3]


def restore_paths(cwd, entries):
    """Put exactly these (code, path) status entries back to HEAD: tracked paths
    (staged or not) with `git restore`, untracked files with `git clean -f`.
    Every path is a literal pathspec, so glob characters in names can't widen it."""
    tracked = sorted({p for c, p in entries if c != "??"})
    untracked = sorted({p for c, p in entries if c == "??"})
    if tracked:
        git("--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", *tracked, cwd=cwd)
    if untracked:
        git("--literal-pathspecs", "clean", "-f", "-q", "--", *untracked, cwd=cwd)


def commit_generated(cwd, paths, job_id=None):
    """Stage exactly these paths and commit them as the regenerate commit.
    Returns the new HEAD sha."""
    git("--literal-pathspecs", "add", "-A", "--", *sorted(paths), cwd=cwd)
    args = ["commit", "--no-verify", "-q", "-m", REGEN_SUBJECT]
    if job_id and _JOB_ID_RE.fullmatch(job_id):
        args += ["-m", "Factory-Job: %s" % job_id]
    git(*args, cwd=cwd)
    return git("rev-parse", "HEAD", cwd=cwd).stdout.strip()


def commit_files(cwd, rev="HEAD"):
    """Paths a commit changed relative to its first parent."""
    out = git("diff-tree", "--no-commit-id", "--name-only", "-r", "--no-renames", "-z", rev, cwd=cwd).stdout
    return [p for p in out.split("\0") if p]


def section(text, heading):
    """Body of '## <heading>' up to the next '## ' heading, or None."""
    m = re.search(r"^##\s+%s\s*$(.*?)(?=^##\s|\Z)" % re.escape(heading), text, re.M | re.S)
    return m.group(1).strip() if m else None


def verdict(text, key, allowed):
    m = re.search(r"^\s*\**%s\**\s*:\s*\**\s*([A-Za-z-]+)" % re.escape(key), text, re.M)
    if not m:
        return None
    v = m.group(1).upper()
    return v if v in allowed else None
