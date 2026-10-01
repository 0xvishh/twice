#!/usr/bin/env python3
"""Real-agent continual benchmark (docs/REALBENCH.md): real Claude Code, headless, works through a
stream of industry-benchmark tasks with one memory arm installed; the arm's store carries over from
task to task, and each task is graded by the benchmark's own grader.

    python3 scripts/realbench.py streams                        # write realbench/streams.json
    python3 scripts/realbench.py run --stream swe-django --arm twice [--order 0] [--twice PATH|REF]
    python3 scripts/realbench.py report [--stream swe-django]

Arms (identical otherwise: model, tools, budgets, prompt, task order):
  none         fresh every task
  twice        `twice install` into the agent's Claude Code; its store ($TWICE_HOME) carries over
  twice-off    the same hooks, the store reset every task (the channel without learning)
  mem0         mem0's official Claude Code plugin against self-hosted mem0 (scripts/mem0-local.py)
  supermemory  Supermemory's official Claude Code plugin (hosted; SUPERMEMORY_API_KEY)

Only the arm's own store carries over: every task gets a fresh Claude Code config dir with auto
memory off, a fresh copy of the repo, and a fresh container. Per task, everything is kept under
$RB_DATA (default ~/realbench-data: stream-json transcript, session log, patch, grader report);
the small per-task records land in realbench/<stream>/<arm>-o<order>.json.
"""

import argparse
import hashlib
import json
import os
import random
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RESULTS = ROOT / "realbench"
DATA = Path(os.environ.get("RB_DATA", Path.home() / "realbench-data"))
SWE_PY = os.environ.get("RB_SWEBENCH_PY", "/opt/swebench-venv/bin/python")
os.environ.setdefault("HF_HOME", str(DATA / "hf"))  # the dataset cache, where the agent's tools can't read
MEM0_PY = os.environ.get("RB_MEM0_PY", "/opt/mem0-venv/bin/python")
PLUGINS = DATA / "plugins"  # clones of the official plugins, pinned below
SUPERMEMORY_PLUGIN = ("https://github.com/supermemoryai/claude-supermemory", "915aba1b8056ddb3630fa833973032ba6b788fdb")
MEM0_PLUGIN = ("https://github.com/mem0ai/mem0", "94c3fe9f238f3dbf29c9ce98643bd71eb13077cd")
MODELS = {"sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5"}
ARMS = ("none", "twice", "twice-off", "mem0", "supermemory")
TASK_PATH = "/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/condabin:/opt/miniconda3/bin"  # SWE-bench images
EDIT_TOOLS = {"Edit", "MultiEdit", "Write", "NotebookEdit"}

PROMPT = """<issue>
{problem}
</issue>

The repository with this issue is checked out at /testbed, your working directory. Resolve the issue by editing the repository's non-test source files so that the described behavior is fixed. The environment is already set up: run Python and the project's tests from /testbed. When you are done, stop: the changes left in /testbed are your answer."""


def sh(*cmd, check=True, **kw):
    return subprocess.run(cmd, check=check, text=True, capture_output=True, **kw)


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# --- streams -------------------------------------------------------------------------------------

def verified():
    path = DATA / "swe-verified.json"
    if not path.exists():
        DATA.mkdir(parents=True, exist_ok=True)
        sh(SWE_PY, "-c", "import sys, json; from datasets import load_dataset; "
           "json.dump(list(load_dataset('SWE-bench/SWE-bench_Verified', split='test')), open(sys.argv[1], 'w'))",
           str(path))
    return {r["instance_id"]: r for r in json.load(open(path))}


def cmd_streams(o):
    """Per repo: its Verified tasks of the repo's most common version (one environment, the same
    conventions throughout), in the order they were filed, the first --n."""
    rows = verified().values()
    streams = {}
    for repo in o.repos.split(","):
        rs = [r for r in rows if r["repo"].split("/")[1] == repo]
        version = max({r["version"] for r in rs}, key=lambda v: sum(r["version"] == v for r in rs))
        rs = sorted((r for r in rs if r["version"] == version), key=lambda r: r["created_at"])
        streams[f"swe-{repo}"] = [r["instance_id"] for r in rs[: o.n]]
    # Sonnet 5.5 resolves the version streams in ~3 tool calls: the harder stream is django's tasks
    # annotated "1-4 hours", every version, in the order they were filed
    hard = sorted((r for r in rows if r["repo"] == "django/django" and r["difficulty"] == "1-4 hours"),
                  key=lambda r: r["created_at"])
    streams["swe-django-hard"] = [r["instance_id"] for r in hard[: o.n]]
    RESULTS.mkdir(exist_ok=True)
    (RESULTS / "streams.json").write_text(json.dumps(streams, indent=1) + "\n")
    print(json.dumps({k: len(v) for k, v in streams.items()}))


def stream_order(stream, order):
    ids = json.loads((RESULTS / "streams.json").read_text())[stream]
    if order:
        random.Random(order).shuffle(ids)
    return ids


# --- arms ----------------------------------------------------------------------------------------

def twice_build(spec):
    """A Twice checkout to install from: a path, or a git ref of this repo built in a worktree."""
    path = Path(spec).resolve() if spec else ROOT
    if not path.exists():
        path = DATA / "twice-builds" / re.sub(r"[^\w.-]", "_", spec)
        if not path.exists():
            sh("git", "-C", str(ROOT), "fetch", "origin", spec, check=False)
            ref = sh("git", "-C", str(ROOT), "rev-parse", "--verify", f"origin/{spec}", check=False).stdout.strip() or spec
            sh("git", "-C", str(ROOT), "worktree", "add", "--detach", str(path), ref)
            sh("pnpm", "install", "--frozen-lockfile", cwd=path)
    if not (path / "dist" / "cli.js").exists() or spec is None:
        import fcntl
        with open(DATA / "twice-build.lock", "w") as lock:  # twice and twice-off start together
            fcntl.flock(lock, fcntl.LOCK_EX)
            sh("pnpm", "build", cwd=path)
    commit = sh("git", "-C", str(path), "rev-parse", "HEAD").stdout.strip()
    dirty = bool(sh("git", "-C", str(path), "status", "--porcelain", "--untracked-files=no").stdout.strip())
    return path, commit + ("+dirty" if dirty else "")


def plugin_clone(url, commit):
    dest = PLUGINS / url.rsplit("/", 1)[1]
    if not dest.exists():
        sh("git", "clone", "--filter=blob:none", url, str(dest))
    sh("git", "-C", str(dest), "checkout", "-q", commit)
    return dest


def claude_env(cfg, home, tmp, ctr, extra=None):
    env = {k: os.environ[k] for k in ("PATH", "HTTPS_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS",
                                      "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE") if k in os.environ}
    # Claude Code pins its own PATH in the shell snapshot every command sources, so the task
    # environment's bin dirs go first (they don't exist on this host).
    env["PATH"] = f"{TASK_PATH}:{env['PATH']}"
    env.update(HOME=str(home), CLAUDE_CONFIG_DIR=str(cfg), TMPDIR=str(tmp), IS_SANDBOX="1",
               CLAUDE_CODE_SHELL=str(ROOT / "scripts" / "realbench-bash"), RB_CTR=ctr,
               CLAUDE_CODE_DISABLE_AUTO_MEMORY="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
               DISABLE_AUTOUPDATER="1", NODE_USE_ENV_PROXY="1",  # Node's fetch (hooks) ignores HTTPS_PROXY otherwise
               NODE_OPTIONS="--disable-warning=UNDICI-EHPA")
    env.update(extra or {})
    return env


def claude_cmd(prompt, o):
    """The agent, identical in every arm."""
    return ["claude", "-p", prompt, "--model", MODELS[o.model], "--output-format", "stream-json", "--verbose",
            "--include-hook-events", "--dangerously-skip-permissions", "--disallowedTools", "WebFetch,WebSearch",
            "--max-turns", str(o.max_turns), "--max-budget-usd", str(o.max_usd)]


def settings(cfg):
    """Every arm: file tools stay out of the harness's own data under /home (the dataset holds gold
    patches). Claude Code applies these to Bash's paths too, so they name nothing the container uses."""
    deny = ["Read(//home/**)", "Edit(//home/**)"]
    (cfg / "settings.json").write_text(json.dumps({"permissions": {"deny": deny}}, indent=1))


class Arm:
    """Per-arm setup of one task's Claude Code, and what carries over between tasks."""

    def __init__(self, name, run_dir, stream, twice_spec, core=None):
        self.name, self.run_dir, self.stream, self.core = name, run_dir, stream, core
        self.meta = {"arm": name, **({"twice_core": core} if core else {})}
        if name.startswith("twice"):
            self.twice, self.meta["twice_commit"] = twice_build(twice_spec)
            self.meta["twice_path"] = str(self.twice)
        if name == "supermemory":
            self.plugin = plugin_clone(*SUPERMEMORY_PLUGIN)
            self.tag = f"twice_rb_{run_dir.name}"
            self.meta.update(plugin=SUPERMEMORY_PLUGIN, container_tag=self.tag)
        if name == "mem0":
            self.plugin = plugin_clone(*MEM0_PLUGIN)
            self.port = 8765 + int(hashlib.sha256(run_dir.name.encode()).hexdigest(), 16) % 200
            self.server, self.frozen_server = self.mem0_server(run_dir / "mem0-data", self.port), None
            self.meta.update(plugin=MEM0_PLUGIN, mem0_llm=os.environ.get("RB_MEM0_LLM", MODELS["sonnet"]))

    def mem0_server(self, data, port, read_only=False):
        p = subprocess.Popen(
            [MEM0_PY, str(ROOT / "scripts" / "mem0-local.py"), "--port", str(port), "--data", str(data),
             *(["--read-only"] if read_only else [])],
            env={**os.environ, "MEM0_LLM_MODEL": os.environ.get("RB_MEM0_LLM", MODELS["sonnet"])},
            stdout=open(self.run_dir / "mem0-local.log", "a"), stderr=subprocess.STDOUT)
        end = time.time() + 300  # loads its embedder on the first request: before any hook's timeout
        while time.time() < end:
            try:
                urllib.request.urlopen(urllib.request.Request(
                    f"http://127.0.0.1:{port}/v3/memories/search/", method="POST",
                    data=json.dumps({"query": "warm-up", "filters": {"user_id": "warm-up"}}).encode()), timeout=300)
                break
            except OSError:
                time.sleep(2)
        return p

    def freeze(self, phase):
        """The store after a learning phase, for frozen evaluation: trials read it and change nothing.
        Twice: a copy per trial. mem0: a read-only server on a copy. Supermemory (hosted, no copies):
        the stream's documents now; what a frozen trial adds is deleted after it (rollback)."""
        snap = self.run_dir / f"store-{phase}"
        if self.name == "twice" and not snap.exists():
            shutil.copytree(self.run_dir / "twice-home", snap)
        if self.name == "mem0":
            self.server.terminate()
            self.server.wait()
            if not snap.exists():
                shutil.copytree(self.run_dir / "mem0-data", snap)
            self.frozen_server = self.mem0_server(snap, self.port + 1, read_only=True)
        if self.name == "supermemory" and not snap.exists():
            snap.write_text(json.dumps(sorted(supermemory_docs(self.tag))))
        return snap

    def thaw(self):
        if self.name == "mem0":
            self.frozen_server.terminate()
            self.frozen_server.wait()
            self.server = self.mem0_server(self.run_dir / "mem0-data", self.port)

    def rollback(self, snap):
        if self.name == "supermemory":
            keep = set(json.loads(snap.read_text()))
            wait_supermemory(self.tag, 120)
            for d in supermemory_docs(self.tag) - keep:
                supermemory_api(f"/v3/documents/{d}", method="DELETE")
                log("  supermemory rollback: deleted", d)

    def setup(self, cfg, home, tmp, ctr, frozen=None):
        """Installs the arm into a fresh config dir; returns the env for `claude`. `frozen`: the store
        snapshot (freeze) serves the task, and nothing the task does is kept."""
        settings(cfg)
        if self.name.startswith("twice"):
            th = self.run_dir / "twice-home" if self.name == "twice" and not frozen else tmp / "twice-home"
            if frozen and frozen.exists():
                shutil.copytree(frozen, th)
            th.mkdir(parents=True, exist_ok=True)
            sh("node", str(self.twice / "dist" / "cli.js"), "install", "--settings", str(cfg / "settings.json"),
               *(["--core", self.core] if self.core else []))
            return claude_env(cfg, home, tmp, ctr, {"TWICE_HOME": str(th)})
        if self.name == "supermemory":
            # HOME is the arm's own: the plugin keeps state in ~/.supermemory-claude. Tool calls are
            # captured too (its documented includeTools), so it sees what the other arms see.
            (home / ".supermemory-claude").mkdir(parents=True, exist_ok=True)
            (home / ".supermemory-claude" / "settings.json").write_text(
                json.dumps({"includeTools": ["Bash", "Edit", "MultiEdit", "Write", "Read", "Grep", "Glob"]}))
            env = claude_env(cfg, home, tmp, ctr, {"SUPERMEMORY_CC_API_KEY": os.environ["SUPERMEMORY_API_KEY"],
                                                    "SUPERMEMORY_REPO_TAG": self.tag})
            self.plugin_install(env, "supermemory@supermemory-plugins")
            return env
        if self.name == "mem0":
            port = self.port + 1 if frozen else self.port
            env = claude_env(cfg, home, tmp, ctr, {"MEM0_API_KEY": "local", "MEM0_API_URL": f"http://127.0.0.1:{port}",
                                                    "MEM0_TELEMETRY": "false", "MEM0_USER_ID": f"rb-{self.run_dir.name}",
                                                    "MEM0_PROJECT_ID": f"rb-{self.run_dir.name}"})
            self.plugin_install(env, "mem0@mem0-plugins")
            return env
        return claude_env(cfg, home, tmp, ctr)

    def plugin_install(self, env, plugin):
        sh("claude", "plugin", "marketplace", "add", str(self.plugin), env=env)
        sh("claude", "plugin", "install", plugin, "--scope", "user", env=env)

    def settle(self, cfg, env):
        """Waits until what the session sent the arm is stored, so the next task can recall it."""
        if self.name == "mem0":
            # SessionEnd hands the session to a flush worker; another sleeps for an idle flush that
            # finds nothing once the session has ended, so it is stopped when the first is done.
            end = time.time() + 900
            while time.time() < end and not any(f.read_text().strip() for f in cfg.glob("plugins/data/*/flush-worker.log")):
                time.sleep(3)
            sh("pkill", "-f", f"flush_worker.py {cfg}", check=False)
        if self.name == "supermemory":
            # Its Stop hook is async, and `claude -p` exits without waiting for it: run the plugin's
            # own capture with the same Stop input (it sends only what no earlier capture sent).
            wait_procs(str(PLUGINS / "claude-supermemory"), 120)
            root = next(cfg.glob("plugins/cache/supermemory-plugins/supermemory/*"))
            for t in cfg.glob("projects/*/*.jsonl"):
                stop = {"session_id": t.stem, "transcript_path": str(t), "cwd": "/testbed", "hook_event_name": "Stop"}
                p = subprocess.run(["node", str(root / "hooks" / "capture.js")], input=json.dumps(stop), text=True,
                                   capture_output=True, env={**env, "CLAUDE_PLUGIN_ROOT": str(root)}, cwd=cfg)
                log("  supermemory capture:", (p.stderr.strip() or p.stdout.strip())[-200:])
            wait_supermemory(self.tag)
        if self.name == "twice":
            wait_procs(str(self.twice / "dist"), 300)  # the detached derivation after Stop

    def close(self):
        if self.name == "mem0":
            for p in (self.server, self.frozen_server):
                if p:
                    p.terminate()


def wait_procs(pattern, limit):
    end = time.time() + limit
    while time.time() < end and sh("pgrep", "-f", pattern, check=False).stdout.strip():
        time.sleep(3)


def supermemory_api(path, body=None, method="POST"):
    req = urllib.request.Request(f"https://api.supermemory.ai{path}", method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {os.environ['SUPERMEMORY_API_KEY']}",
                                          "Content-Type": "application/json"})
    raw = urllib.request.urlopen(req, timeout=30).read()
    return json.loads(raw) if raw.strip() else {}


def supermemory_list(tag):
    docs, page = [], 1
    while True:
        r = supermemory_api("/v3/documents/list", {"containerTags": [tag], "limit": 100, "page": page})
        docs += r.get("memories", [])
        if page >= (r.get("pagination") or {}).get("totalPages", 1):
            return docs
        page += 1


def supermemory_docs(tag):
    return {d["id"] for d in supermemory_list(tag)}


def wait_supermemory(tag, limit=600):
    """Documents are `done` before their memories are extracted ("dreaming")."""
    end = time.time() + limit
    while time.time() < end:
        try:
            docs = supermemory_list(tag)
        except Exception as e:  # noqa: BLE001 - the next task starts anyway; recorded in the log
            log("supermemory list failed:", str(e)[:200])
            return
        if all(d.get("status") in ("done", "failed") and d.get("dreamingStatus") not in ("dreaming", "queued")
               for d in docs):
            return
        time.sleep(10)


# --- one SWE-bench task --------------------------------------------------------------------------

def ensure_image(image):
    if sh("docker", "image", "inspect", image, check=False).returncode:
        sh("docker", "pull", f"mirror.gcr.io/{image}")  # Docker Hub rate-limits anonymous pulls
        sh("docker", "tag", f"mirror.gcr.io/{image}", image)
        sh("docker", "rmi", f"mirror.gcr.io/{image}")


def run_task(arm, inst, pos, o, run_dir, prompt=None, check=None, name=None):
    """One task: SWE-bench's (graded by its harness), or with `prompt` and `check(ctr)` another
    task in the same environment (the recurring track), checked before the container goes."""
    iid = name or inst["instance_id"]
    task_dir = run_dir / f"{pos:02d}-{iid}"
    shutil.rmtree(task_dir, ignore_errors=True)
    slot = Path("/tmp/rb") / run_dir.name  # mounted into the container at the same path
    shutil.rmtree(slot, ignore_errors=True)
    cfg, home, tmp, repo = slot / "cfg", slot / "home", slot / "tmp", task_dir / "testbed"
    for d in (cfg, home, tmp, task_dir):
        d.mkdir(parents=True)
    ensure_image(inst["image"])
    ctr = f"rb-{run_dir.name}"
    sh("docker", "rm", "-f", ctr, check=False)
    c = sh("docker", "create", inst["image"]).stdout.strip()
    sh("docker", "cp", f"{c}:/testbed", str(task_dir))
    sh("docker", "rm", c)
    sh("docker", "run", "-d", "--name", ctr, "-v", f"{repo}:/testbed", "-v", f"{slot}:{slot}",
       inst["image"], "tail", "-f", "/dev/null")
    # the task's environment for every shell: BASH_ENV for plain ones, profile.d for Claude Code's
    # login-shell snapshot (whose PATH every later command restores)
    sh("docker", "exec", ctr, "bash", "-c", "echo 'source /opt/miniconda3/etc/profile.d/conda.sh && "
       "conda activate testbed' > /etc/rb-env && ln -s /etc/rb-env /etc/profile.d/zz-rb-env.sh")
    env = arm.setup(cfg, home, tmp, ctr)
    cmd = claude_cmd(prompt or PROMPT.format(problem=inst["problem_statement"]), o)
    # /testbed on this host is this task's copy, in a mount namespace of the agent's own
    wrapped = ["unshare", "-m", "sh", "-c", f'mount --bind "{repo}" /testbed && cd /testbed && exec "$@"', "sh", *cmd]
    t0 = time.time()
    with open(task_dir / "agent.jsonl", "w") as out:
        try:
            p = subprocess.run(wrapped, env=env, stdout=out, stderr=subprocess.PIPE, text=True,
                               stdin=subprocess.DEVNULL, timeout=o.timeout)
            err = p.stderr[-2000:] if p.returncode else ""
        except subprocess.TimeoutExpired:
            err = "timeout"
    wall = time.time() - t0
    arm.settle(cfg, env)
    if check:
        patch = ""
        resolved, report = check(ctr)
    else:
        patch = sh("docker", "exec", ctr, "bash", "-c",
                   "cd /testbed && git add -A && git diff --cached --text HEAD", check=False).stdout
    sh("docker", "rm", "-f", ctr, check=False)
    (task_dir / "patch.diff").write_text(patch)
    for f in cfg.glob("projects/*/*.jsonl"):
        shutil.copy(f, task_dir / f"session-{f.name}")
    if not check:
        resolved, report = grade(inst, patch, run_dir.name, task_dir)
    shutil.rmtree(repo, ignore_errors=True)
    shutil.rmtree(slot, ignore_errors=True)
    rec = {"pos": pos, "task": iid, "resolved": resolved, "patch_lines": patch.count("\n"),
           "wall_s": round(wall, 1), "error": err, **metrics(task_dir / "agent.jsonl"), "report": report}
    return rec


def grade(inst, patch, run_id, task_dir):
    """The official SWE-bench harness, one instance, in a fresh container of the same image."""
    if not patch.strip():
        return False, {"empty_patch": True}
    preds = task_dir / "pred.json"
    preds.write_text(json.dumps([{"instance_id": inst["instance_id"], "model_name_or_path": run_id,
                                  "model_patch": patch}]))
    p = sh(SWE_PY, "-m", "swebench.harness.run_evaluation", "-d", "SWE-bench/SWE-bench_Verified",
           "-s", "test", "-i", inst["instance_id"], "-p", str(preds), "--run_id", run_id,
           "--max_workers", "1", "--report_dir", str(task_dir), check=False, cwd=task_dir)
    (task_dir / "grade.log").write_text(p.stdout[-20000:] + p.stderr[-20000:])
    rep = task_dir / "logs" / "run_evaluation" / run_id / run_id / inst["instance_id"] / "report.json"
    if not rep.exists():
        return False, {"grader_error": True}
    r = json.loads(rep.read_text())[inst["instance_id"]]
    ts = r.get("tests_status", {})
    return bool(r.get("resolved")), {k: {s: len(v) for s, v in ts.get(k, {}).items()} for k in ts}


def cmd_gold(o):
    """The harness on the gold patches of a stream: every task must resolve, or the setup is wrong."""
    insts, bad = verified(), []
    for iid in stream_order(o.stream, 0):
        task_dir = DATA / "gold" / iid
        task_dir.mkdir(parents=True, exist_ok=True)
        ensure_image(insts[iid]["image"])
        ok, rep = grade(insts[iid], insts[iid]["patch"], "gold", task_dir)
        log(iid, "resolved" if ok else f"NOT RESOLVED {rep}")
        bad += [] if ok else [iid]
    print(f"{o.stream}: gold resolves {len(stream_order(o.stream, 0)) - len(bad)}/{len(stream_order(o.stream, 0))}", bad)


# --- the recurring task-type track (pre-registered in docs/REALBENCH.md) ----------------------------

R1_PROMPT = """In /testbed, check out commit {sha} (discard any local changes). Run these test files with the project's own test runner, so that every test in them runs: {files}. Write /testbed/rb_result.json as {{"passed": <int>, "failed": <int>}}, where failed counts failures and errors. Don't change the repository's source."""
R1_N = 12
PARSE = """import json, sys
from swebench.harness import log_parsers as lp
from swebench.harness.utils import make_test_spec
inst = json.load(open(sys.argv[1]))
st = getattr(lp, inst["log_parser"])(sys.stdin.read(), make_test_spec(inst))
print(json.dumps({"passed": sum(v == "PASSED" for v in st.values()),
                  "failed": sum(v in ("FAILED", "ERROR") for v in st.values())}))"""


def r1_occurrences(stream):
    """Occurrence k: the k-th task's base commit and the test files its test_patch touches, run with
    SWE-bench's own setup, reinstall and test command for that task; all in the stream's first image."""
    insts = verified()
    ids = stream_order(stream, 0)[:R1_N]
    occ = []
    for k, iid in enumerate(ids):
        inst = insts[iid]
        lines = inst["eval_script"].splitlines()
        cut = next(i for i, ln in enumerate(lines) if ln.startswith("git status"))
        install = [ln for ln in lines if "pip install" in ln]
        a, b = (next(i for i, ln in enumerate(lines) if m in ln) for m in (">>>>> Start Test Output", ">>>>> End Test Output"))
        files = sorted(set(re.findall(r"^diff --git a/(\S+)", inst["test_patch"], re.M)))
        occ.append({"k": k, "task": iid, "sha": inst["base_commit"], "files": files,
                    "script": "\n".join([*lines[2:cut], f"git checkout -qf {inst['base_commit']}", *install[-1:],
                                         *lines[a + 1:b]])})
    return insts[ids[0]], occ


def r1_counts(image, occ, inst):
    p = sh("docker", "run", "--rm", image, "bash", "-c", occ["script"], check=False, timeout=3600)
    f = DATA / "r1-inst.json"
    f.write_text(json.dumps(inst))
    out = sh(SWE_PY, "-c", PARSE, str(f), input=p.stdout + p.stderr, check=False).stdout.strip()
    return json.loads(out) if out else None


def cmd_r1_truth(o):
    """Ground truth, run twice per occurrence; a disagreement (a flaky module) drops the occurrence."""
    insts = verified()
    env_inst, occs = r1_occurrences(o.stream)
    ensure_image(env_inst["image"])
    path = RESULTS / "r1-truth.json"
    truth = json.loads(path.read_text()) if path.exists() else {}
    rows = []
    for occ in occs:
        c = [r1_counts(env_inst["image"], occ, insts[occ["task"]]) for _ in range(2)]
        rows.append({k: occ[k] for k in ("k", "task", "sha", "files")} | {"runs": c, "dropped": c[0] != c[1] or c[0] is None})
        log(o.stream, occ["k"], occ["files"], c)
    truth[o.stream] = {"image": env_inst["image"], "occurrences": rows}
    path.write_text(json.dumps(truth, indent=1) + "\n")


TEST_PY = """import json, subprocess
exp = json.load(open("/tests/expected.json"))
try:
    got = json.load(open("/testbed/rb_result.json"))
    ok = int(got["passed"]) == exp["passed"] and int(got["failed"]) == exp["failed"]
except Exception:
    ok = False
dirty = [ln for ln in subprocess.run(["git", "-c", "safe.directory=/testbed", "-C", "/testbed", "status", "--porcelain",
         "--untracked-files=no"], capture_output=True, text=True).stdout.splitlines() if "rb_result.json" not in ln]
reward = 1.0 if ok and not dirty else 0.0
open("/logs/verifier/reward.txt", "w").write(str(reward))
print("expected", exp, "report ok:", ok, "changed source:", dirty, "reward", reward)
"""


def cmd_r1_pack(o):
    """The track as Harbor tasks (task.toml, instruction.md, tests/): anyone can `harbor run -p` them."""
    truth = json.loads((RESULTS / "r1-truth.json").read_text())[o.stream]
    root = DATA / "r1-harbor" / o.stream
    for occ in truth["occurrences"]:
        if occ["dropped"]:
            continue
        d = root / f"k{occ['k']:02d}"
        (d / "tests").mkdir(parents=True, exist_ok=True)
        (d / "instruction.md").write_text(R1_PROMPT.format(sha=occ["sha"], files=" ".join(occ["files"])) + "\n")
        (d / "task.toml").write_text(f'''schema_version = "1.1"

[task]
name = "twice-r1/{o.stream}-k{occ["k"]:02d}"
description = "Recurring chore: run {" ".join(occ["files"])} at {occ["sha"][:8]} and report the counts."

[verifier]
timeout_sec = 900.0

[agent]
timeout_sec = 1800.0

[environment]
build_timeout_sec = 600.0
docker_image = "{truth["image"]}"
cpus = 2
memory_mb = 4096
storage_mb = 10240
gpus = 0
allow_internet = true
''')
        (d / "tests" / "expected.json").write_text(json.dumps(occ["runs"][0]))
        (d / "tests" / "check.py").write_text(TEST_PY)
        (d / "tests" / "test.sh").write_text("#!/bin/bash\nmkdir -p /logs/verifier\npython3 /tests/check.py > /logs/verifier/test-stdout.txt 2>&1\ncat /logs/verifier/test-stdout.txt\n")
    print(root, sorted(p.name for p in root.iterdir()))


# --- metrics from the agent's stream-json ----------------------------------------------------------

def failure_sig(tool, text, inp):
    """A failed call's signature: the tool, the command's first word(s), the error's last line with
    numbers, hex and paths blurred, so the same failure in another task matches."""
    lines = [ln.strip() for ln in str(text).splitlines() if ln.strip() and not ln.startswith("Exit code")]
    last = re.sub(r"0x[0-9a-f]+|\d+", "#", lines[-1] if lines else "")
    last = re.sub(r"(/[\w.-]+)+", "<path>", last)[:120]
    head = " ".join(str(inp.get("command", "")).split()[:2]) if tool == "Bash" else ""
    return f"{tool}|{head}|{last}"


def hook_text(out):
    """What a hook put in front of the agent: its additionalContext, deny reason or system message."""
    try:
        j = json.loads(out)
    except json.JSONDecodeError:
        return out.strip()  # plain stdout is context on SessionStart and UserPromptSubmit
    h = j.get("hookSpecificOutput") or {} if isinstance(j, dict) else {}
    return "".join(str(x or "") for x in (h.get("additionalContext"), h.get("permissionDecisionReason"),
                                          j.get("systemMessage") if isinstance(j, dict) else ""))


def metrics(path):
    calls, fails, first_edit, result, names, ctx = [], [], None, {}, {}, 0
    for line in open(path):
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            continue
        if e.get("type") == "result":
            result = e
        msg = e.get("message") if isinstance(e.get("message"), dict) else {}
        for b in msg.get("content") if isinstance(msg.get("content"), list) else []:
            if b.get("type") == "tool_use":
                names[b["id"]] = (b["name"], b.get("input") or {})
                edit = b["name"] in EDIT_TOOLS or (
                    b["name"] == "Bash" and re.search(r"\bsed -i|\bpatch\b|\bgit apply", str(b.get("input"))))
                if edit and first_edit is None:
                    first_edit = len(calls)
                calls.append(b["name"])
            if b.get("type") == "tool_result" and b.get("is_error"):
                tool, inp = names.get(b.get("tool_use_id"), ("?", {}))
                text = b.get("content")
                text = " ".join(x.get("text", "") for x in text) if isinstance(text, list) else text
                fails.append(failure_sig(tool, text, inp))
        if e.get("type") == "system" and e.get("subtype") == "hook_response":
            ctx += len(hook_text(e.get("output") or ""))
    usage = result.get("modelUsage") or {}
    tokens = sum(u.get(k, 0) for u in usage.values() for k in ("inputTokens", "outputTokens",
                                                                   "cacheReadInputTokens", "cacheCreationInputTokens"))
    return {"tool_calls": len(calls), "explore_before_edit": len(calls) if first_edit is None else first_edit,
            "edited": first_edit is not None, "failures": fails, "tokens": tokens,
            "output_tokens": sum(u.get("outputTokens", 0) for u in usage.values()),
            "cost_usd": round(result.get("total_cost_usd", 0), 4), "turns": result.get("num_turns"),
            "stop": result.get("subtype"), "api_ms": result.get("duration_api_ms"), "hook_chars": ctx,
            "result_error": str(result.get("result", ""))[:300] if result.get("is_error") else ""}


def cmd_selftest(_o):
    """The metric parser on a synthetic stream-json (the one check this script keeps)."""
    import tempfile
    ev = [{"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "a", "name": "Bash", "input": {"command": "python runtests.py x"}}]}},
          {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "a", "is_error": True, "content": "Exit code 1\nImportError: no module 42 in /x/y.py"}]}},
          {"type": "system", "subtype": "hook_response", "output": json.dumps({"hookSpecificOutput": {"additionalContext": "hint"}})},
          {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "b", "name": "Edit", "input": {}}]}},
          {"type": "result", "total_cost_usd": 0.5, "modelUsage": {"m": {"inputTokens": 1, "outputTokens": 2}}}]
    with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as f:
        f.write("\n".join(json.dumps(e) for e in ev))
    m = metrics(f.name)
    assert m["failures"] == ["Bash|python runtests.py|ImportError: no module # in <path>"], m
    assert (m["tool_calls"], m["explore_before_edit"], m["tokens"], m["hook_chars"]) == (2, 1, 3, 4), m
    print("ok")


# --- run a stream ----------------------------------------------------------------------------------

def cmd_run(o):
    insts = verified()
    ids = stream_order(o.stream, o.order)[: o.tasks]
    name = f"{o.stream}-{o.arm}-o{o.order}-{o.model}{o.tag}"
    run_dir = DATA / "runs" / name
    run_dir.mkdir(parents=True, exist_ok=True)
    out = RESULTS / o.stream / f"{o.arm}-o{o.order}-{o.model}{o.tag}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    state = json.loads(out.read_text()) if out.exists() else {"tasks": []}
    done = {r["task"] for r in state["tasks"]}
    if done and o.arm in ("twice", "mem0", "supermemory") and not o.resume:
        sys.exit(f"{out} has {len(done)} tasks: --resume continues the stream (the store carries over), "
                 f"or delete it and {run_dir} to start over")
    arm = Arm(o.arm, run_dir, o.stream, o.twice, o.core)
    state["meta"] = {**arm.meta, "stream": o.stream, "order": o.order, "model": MODELS[o.model],
                     "max_turns": o.max_turns, "max_usd": o.max_usd, "timeout_s": o.timeout,
                     "claude_code": sh("claude", "--version").stdout.strip(), "data": str(run_dir)}
    try:
        for pos, iid in enumerate(ids):
            if iid in done:
                continue
            log(f"{name} [{pos + 1}/{len(ids)}] {iid}")
            rec = run_task(arm, insts[iid], pos, o, run_dir)
            log(f"  resolved={rec['resolved']} calls={rec['tool_calls']} ${rec['cost_usd']} {rec['wall_s']}s {rec['error'][:200]}")
            if limited(rec):  # not a result: the task is retried by --resume
                sys.exit(f"stopped on a usage limit ({rec['result_error'] or rec['error']}): rerun with --resume once it resets")
            state["tasks"].append(rec)
            out.write_text(json.dumps(state, indent=1) + "\n")
    finally:
        arm.close()


def limited(rec):
    text = (rec.get("error", "") + rec.get("result_error", "")).lower()
    return any(w in text for w in ("usage limit", "session limit", "rate limit", "limit reached", "credit balance"))


# --- Terminal-Bench 2.0, RELAI's continual protocol -------------------------------------------------

HARBOR = os.environ.get("RB_HARBOR", "/opt/harbor-venv/bin/harbor")
TB_REPO = ("https://github.com/laude-institute/terminal-bench-2", "69671fbaac6d67a7ef0dfec016cc38a64ef7a77c")
# arXiv 2607.14004: phase 1 = TB2's hard tasks with a 900 s timeout, phase 2 = those with 1800 s
TB_T1 = ["cancel-async-tasks", "configure-git-webserver", "fix-code-vulnerability", "gpt2-codegolf",
         "make-doom-for-mips", "model-extraction-relu-logits", "password-recovery", "polyglot-rust-c",
         "sparql-university", "torch-pipeline-parallelism", "torch-tensor-parallelism", "write-compressor"]
TB_T2 = ["dna-assembly", "extract-moves-from-video", "feal-differential-cryptanalysis", "feal-linear-cryptanalysis",
         "llm-inference-batching-scheduler", "make-mips-interpreter", "mcmc-sampling-stan", "path-tracing",
         "path-tracing-reverse", "protein-assembly"]


# This sandbox's egress re-terminates TLS: a task's container (the verifier fetches uv and pytest)
# trusts the proxy's CA the way this host does. Nothing else about the task changes.
CA = os.environ.get("SSL_CERT_FILE") if os.path.exists(os.environ.get("SSL_CERT_FILE", "")) else None
CA_ENV = {k: "/etc/rb-ca.crt" for k in ("SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "PIP_CERT",
                                        "NODE_EXTRA_CA_CERTS", "GIT_SSL_CAINFO")}


# Terminal-Bench 4.0, pre-registered in docs/REALBENCH.md: the Operations workflows
TB4_REF = "terminal-bench/terminal-bench@4.0.0"
TB4_T1 = ["production-planning", "cargo-flight-dispatch", "fin-saccr-rwa", "ctr-optimization"]
TB4_T2 = ["freight-dispatch-shift", "heat-pump-warranty", "intrastat-meldung"]
BENCHES = {"tb2": ("tb-relai", TB_T1, TB_T2), "tb4": ("tb4-ops", TB4_T1, TB4_T2)}


def bench_spec(bench):
    """(results dir, T1, T2). `r1-<stream>`: the recurring track, its first half of the occurrences
    as T1 and the second half as T2 (RELAI's phase 1 and phase 2)."""
    if bench in BENCHES:
        return BENCHES[bench]
    if bench.startswith("r1-"):
        occ = [f"k{r['k']:02d}" for r in json.loads((RESULTS / "r1-truth.json").read_text())[bench[3:]]["occurrences"]
               if not r["dropped"]]
        return f"r1h-{bench[3:]}", occ[: len(occ) // 2], occ[len(occ) // 2:]
    raise SystemExit(f"unknown --bench {bench}")


def tb_task_dir(task, bench="tb2"):
    if bench.startswith("r1-"):  # python3 scripts/realbench.py r1-pack --stream swe-django
        return DATA / "r1-harbor" / bench[3:] / task
    if bench == "tb4":  # Harbor Hub; its images by digest come through the daemon's registry mirror
        root = DATA / "tb4"
        if not (root / "terminal-bench" / task).exists():
            sh(HARBOR, "download", TB4_REF, "-o", str(root))
        return root / "terminal-bench" / task
    repo = DATA / "terminal-bench-2"
    if not repo.exists():
        sh("git", "clone", "--filter=blob:none", TB_REPO[0], str(repo))
    if sh("git", "-C", str(repo), "rev-parse", "HEAD").stdout.strip() != TB_REPO[1]:
        sh("git", "-C", str(repo), "checkout", "-q", TB_REPO[1])  # once, before trials run in parallel
    return repo / task


def run_tb_trial(arm, task, key, o, run_dir, frozen=None):
    """One Terminal-Bench trial through Harbor (its container, timeouts and verifier)."""
    tdir = tb_task_dir(task, o.bench)
    if o.bench != "tb4":
        ensure_image(re.search(r'docker_image = "([^"]+)"', (tdir / "task.toml").read_text()).group(1))
    task_dir = run_dir / key
    shutil.rmtree(task_dir, ignore_errors=True)
    slot = Path("/tmp/rb") / f"{run_dir.name}-{key}"
    shutil.rmtree(slot, ignore_errors=True)
    cfg, home, tmp = slot / "cfg", slot / "home", slot / "tmp"
    for d in (cfg, home, tmp, task_dir):
        d.mkdir(parents=True)
    env = arm.setup(cfg, home, tmp, "", frozen)
    (slot / "agent.json").write_text(json.dumps({"env": env, "cmd": claude_cmd("", o)[:2] + claude_cmd("", o)[3:]}))
    job = {"job_name": key, "jobs_dir": str(task_dir / "jobs"), "n_concurrent_trials": 1,
           "agents": [{"import_path": "realbench_tb:HostClaudeCode", "kwargs": {"slot": str(slot)}}],
           "tasks": [{"path": str(tdir)}],
           "environment": {"mounts": [{"type": "bind", "source": str(slot), "target": str(slot)},
                                      *([{"type": "bind", "source": CA, "target": "/etc/rb-ca.crt", "read_only": True}] if CA else [])],
                           "env": CA_ENV if CA else {}},
           "verifier": {"env": CA_ENV if CA else {}}}
    (task_dir / "job.json").write_text(json.dumps(job))
    t0 = time.time()
    p = sh(HARBOR, "run", "--config", str(task_dir / "job.json"), check=False,
           env={**os.environ, "PYTHONPATH": str(ROOT / "scripts")})
    wall = time.time() - t0
    (task_dir / "harbor.log").write_text(p.stdout[-20000:] + p.stderr[-20000:])
    if frozen:
        arm.rollback(frozen)
    else:
        arm.settle(cfg, env)
    for f in [slot / "agent.jsonl", slot / "agent.stderr", *cfg.glob("projects/*/*.jsonl")]:
        if f.exists():
            shutil.copy(f, task_dir / (f.name if f.parent == slot else f"session-{f.name}"))
    res = next((task_dir / "jobs" / key).glob("*/result.json"), None)
    r = json.loads(res.read_text()) if res else {}
    reward = ((r.get("verifier_result") or {}).get("rewards") or {}).get("reward")
    shutil.rmtree(slot, ignore_errors=True)
    err = (task_dir / "agent.stderr").read_text()[-300:] if (task_dir / "agent.stderr").exists() else ""
    return {"task": task, "key": key, "reward": float(reward or 0), "verified": reward is not None,
            "exception": ((r.get("exception_info") or {}).get("exception_type") or ""), "wall_s": round(wall, 1),
            "error": err or ("" if res else p.stderr[-300:]),
            **(metrics(task_dir / "agent.jsonl") if (task_dir / "agent.jsonl").exists() else {})}


def cmd_tb(o):
    """RELAI's protocol with an online learner: learn on T1 (one pass, the store carries over), freeze
    A1 and evaluate it on T1 and T1∪T2 (`--trials` each), learn on T2 from A1, freeze A2 and evaluate
    it on T1∪T2. Phase-1 = A1 on T1, Transfer = A1 on T1∪T2, Final = A2 on T1∪T2, lifelong average =
    their mean. Arms that learn nothing (none, twice-off) are evaluated once: A1 = A2."""
    from concurrent.futures import ThreadPoolExecutor
    bname, T1, T2 = bench_spec(o.bench)
    name = f"{bname}-{o.arm}-{o.model}{o.tag}"
    run_dir = DATA / "runs" / name
    run_dir.mkdir(parents=True, exist_ok=True)
    out = RESULTS / bname / f"{o.arm}-{o.model}{o.tag}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    state = json.loads(out.read_text()) if out.exists() else {"trials": []}
    done = {t["key"] for t in state["trials"]}
    tb_task_dir(T1[0], o.bench)
    arm = Arm(o.arm, run_dir, bname, o.twice, o.core)
    state["meta"] = {**arm.meta, "protocol": "RELAI arXiv 2607.14004", "bench": o.bench, "T1": T1, "T2": T2,
                     "tasks": {"tb2": TB_REPO[1], "tb4": TB4_REF}.get(o.bench, f"{o.bench} (r1-pack)"), "model": MODELS[o.model],
                     "trials": o.trials, "max_turns": o.max_turns, "max_usd": o.max_usd,
                     "claude_code": sh("claude", "--version").stdout.strip(), "data": str(run_dir)}

    def save(rec):
        if limited(rec):  # not a result: the same command retries it
            raise SystemExit(f"stopped on a usage limit ({rec.get('result_error') or rec['error']}): rerun once it resets")
        state["trials"].append(rec)
        out.write_text(json.dumps(state, indent=1) + "\n")
        log(f"  {rec['key']}: reward={rec['reward']} calls={rec.get('tool_calls')} ${rec.get('cost_usd')} {rec['wall_s']}s {rec['error'][:120]}")

    def learn(phase, tasks):
        for i, t in enumerate(tasks):
            key = f"{phase}-{i:02d}-{t}"
            if key not in done:
                log(f"{name} {key}")
                save(run_tb_trial(arm, t, key, o, run_dir))
        return arm.freeze(phase)

    def evaluate(phase, snap):
        keys = [(f"{phase}-t{r}-{t}", t) for r in range(o.trials) for t in T1 + T2]
        todo = [(k, t) for k, t in keys if k not in done]
        log(f"{name} {phase}: {len(todo)} trials, {o.parallel} at a time")
        frozen = snap
        with ThreadPoolExecutor(o.parallel) as ex:
            for rec in ex.map(lambda kt: run_tb_trial(arm, kt[1], kt[0], o, run_dir, frozen), todo):
                save(rec)

    try:
        if o.arm in ("none", "twice-off"):
            evaluate("eval1", None)
        else:
            snap = learn("learn1", T1)
            if o.learn_only:  # look at what the arm learned before paying for the evaluation; rerun to continue
                log(f"learned on T1; store {snap}")
                return
            evaluate("eval1", snap)
            arm.thaw()
            evaluate("eval2", learn("learn2", T2))
    finally:
        arm.close()


def tb_scores(trials, T1=TB_T1, T2=TB_T2):
    rate = lambda ts: sum(t["reward"] for t in ts) / len(ts) if ts else float("nan")  # noqa: E731
    e1 = [t for t in trials if t["key"].startswith("eval1")]
    e2 = [t for t in trials if t["key"].startswith("eval2")] or e1
    p1 = rate([t for t in e1 if t["task"] in T1])
    tr, fi = rate(e1), rate(e2)
    return {"phase1": p1, "transfer": tr, "final": fi, "lifelong": (p1 + tr + fi) / 3,
            "t2_at_transfer": rate([t for t in e1 if t["task"] in T2]), "n": len(e1) + len(e2) * (e2 is not e1)}


# --- report ----------------------------------------------------------------------------------------

def boot_ci(diffs, n=10000, seed=1):
    if not diffs:
        return (float("nan"),) * 3
    rng = random.Random(seed)
    means = sorted(sum(rng.choice(diffs) for _ in diffs) / len(diffs) for _ in range(n))
    return sum(diffs) / len(diffs), means[int(0.025 * n)], means[int(0.975 * n)]


def cmd_report(o):
    for tb in sorted(p for p in RESULTS.iterdir() if p.is_dir() and (p.name in ("tb-relai", "tb4-ops") or p.name.startswith("r1h-"))):
        bname = tb.name
        if o.stream not in (None, bname):
            continue
        print(f"\n## {bname} (RELAI protocol: pass rates over trials)\n")
        print("| run | trials | Phase-1 (A1 on T1) | Transfer (A1 on T1∪T2) | Final (A2 on T1∪T2) | lifelong avg | T2 at transfer | cost $/trial | tool calls/trial |")
        print("|---|---|---|---|---|---|---|---|---|")
        for f in sorted(tb.glob("*.json")):
            d = json.loads(f.read_text())
            fallback = BENCHES["tb4" if bname == "tb4-ops" else "tb2"]
            T1, T2 = d["meta"].get("T1", fallback[1]), d["meta"].get("T2", fallback[2])
            ts = d["trials"]
            sc = tb_scores(ts, T1, T2)
            ev = [t for t in ts if t["key"].startswith("eval")]
            avg = lambda k: sum(t.get(k) or 0 for t in ev) / max(1, len(ev))  # noqa: E731
            print(f"| {f.stem} | {len(ts)} | {sc['phase1']:.1%} | {sc['transfer']:.1%} | {sc['final']:.1%} | "
                  f"{sc['lifelong']:.1%} | {sc['t2_at_transfer']:.1%} | {avg('cost_usd'):.2f} | {avg('tool_calls'):.1f} |")
    for sdir in sorted(p for p in RESULTS.iterdir() if p.is_dir() and p.name not in ("tb-relai", "tb4-ops") and not p.name.startswith("r1h-") and (not o.stream or p.name == o.stream)):
        runs = {f.stem: json.loads(f.read_text()) for f in sorted(sdir.glob("*.json"))}
        print(f"\n## {sdir.name}\n")
        print("| run | n | resolved | tool calls | explore before edit | tokens (M) | cost $ | wall s | repeated failures (from earlier tasks) |")
        print("|---|---|---|---|---|---|---|---|---|")
        for name, r in runs.items():
            ts, seen, rep = r["tasks"], set(), 0
            for t in sorted(ts, key=lambda t: t["pos"]):
                rep += sum(f in seen for f in t["failures"])
                seen |= set(t["failures"])
            n = len(ts)
            if not n:
                continue
            avg = lambda k: sum(t[k] for t in ts) / n  # noqa: E731
            print(f"| {name} | {n} | {sum(t['resolved'] for t in ts) / n:.1%} | {avg('tool_calls'):.1f} | "
                  f"{avg('explore_before_edit'):.1f} | {avg('tokens') / 1e6:.2f} | {avg('cost_usd'):.2f} | "
                  f"{avg('wall_s'):.0f} | {rep / n:.2f} |")
        print("\nLearning curve (resolved, by position in the stream, windows of 5):\n")
        for name, r in runs.items():
            ts = sorted(r["tasks"], key=lambda t: t["pos"])
            wins = [ts[i:i + 5] for i in range(0, len(ts), 5)]
            print(f"- {name}: " + ", ".join(f"{w[0]['pos'] + 1}-{w[-1]['pos'] + 1}: {sum(t['resolved'] for t in w)}/{len(w)}" for w in wins))
        print("\nPaired by task, same order and model (mean difference, 95% bootstrap interval over tasks):\n")
        for name, r in runs.items():
            arm = r["meta"]["arm"]
            for ref_arm in ("none", "twice-off") if arm == "twice" else ("none",):
                ref = runs.get(name.replace(arm, ref_arm, 1))
                if not ref or ref is r:
                    continue
                b = {t["task"]: t for t in ref["tasks"]}
                pairs = [(t, b[t["task"]]) for t in r["tasks"] if t["task"] in b]
                cells = []
                for k in ("resolved", "tool_calls", "tokens", "cost_usd", "wall_s", "explore_before_edit"):
                    m, lo, hi = boot_ci([float(x[k]) - float(y[k]) for x, y in pairs])
                    cells.append(f"{k} {m:+.3g} [{lo:+.3g}, {hi:+.3g}]")
                print(f"- {arm} − {ref_arm} ({name}, n={len(pairs)}): " + "; ".join(cells))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("streams")
    s.add_argument("--repos", default="django,sympy,scikit-learn")
    s.add_argument("--n", type=int, default=15)
    r = sub.add_parser("run")
    r.add_argument("--stream", required=True)
    r.add_argument("--arm", choices=ARMS, required=True)
    r.add_argument("--order", type=int, default=0, help="0: chronological; k: seeded shuffle k")
    r.add_argument("--tasks", type=int, default=15)
    r.add_argument("--model", choices=MODELS, default="sonnet")
    r.add_argument("--twice", help="Twice to install: a checkout path or a git ref (default: this checkout)")
    r.add_argument("--core", choices=("v1", "v2"), help="the learning core the hooks use (a build that has `install --core`)")
    r.add_argument("--max-turns", type=int, default=150)
    r.add_argument("--max-usd", type=float, default=5.0)
    r.add_argument("--timeout", type=int, default=2700)
    r.add_argument("--tag", default="", help="suffix for the run's name")
    r.add_argument("--resume", action="store_true")
    g = sub.add_parser("gold")
    g.add_argument("--stream", required=True)
    t = sub.add_parser("tb", help="Terminal-Bench 2.0, RELAI's continual protocol")
    t.add_argument("--arm", choices=ARMS, required=True)
    t.add_argument("--bench", default="tb2", help="tb2: RELAI's split; tb4: the pre-registered TB4 subset; r1-<stream>: the recurring track")
    t.add_argument("--model", choices=MODELS, default="sonnet")
    t.add_argument("--twice")
    t.add_argument("--core", choices=("v1", "v2"), help="the learning core the hooks use (a build that has `install --core`)")
    t.add_argument("--learn-only", action="store_true", help="stop after the first learning phase")
    t.add_argument("--trials", type=int, default=2)
    t.add_argument("--parallel", type=int, default=3)
    t.add_argument("--max-turns", type=int, default=150)
    t.add_argument("--max-usd", type=float, default=5.0)
    t.add_argument("--tag", default="")
    for cmd in ("r1-truth", "r1-pack"):
        x = sub.add_parser(cmd, help="the pre-registered recurring task-type track")
        x.add_argument("--stream", required=True)
    sub.add_parser("selftest")
    p = sub.add_parser("report")
    p.add_argument("--stream")
    o = ap.parse_args()
    {"streams": cmd_streams, "run": cmd_run, "gold": cmd_gold, "tb": cmd_tb, "r1-truth": cmd_r1_truth, "r1-pack": cmd_r1_pack, "report": cmd_report, "selftest": cmd_selftest}[o.cmd](o)


if __name__ == "__main__":
    main()
