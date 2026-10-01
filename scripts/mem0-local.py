#!/usr/bin/env python3
"""Self-hosted mem0 for the Learning Lab's `mem0-local` arm (docs/BENCHMARK.md).

Serves the subset of mem0's platform API that src/lab/external.ts and mem0's official Claude Code plugin
(MEM0_API_URL; scripts/realbench.py) call, backed by the open-source
`mem0ai` package: an embedded Qdrant store per namespace, fastembed embeddings, and an LLM for
extraction. No API key needed:

- MEM0_LLM_URL unset: the LLM is the Claude Code CLI (`claude -p --model $MEM0_LLM_MODEL`, default
  haiku), served as an OpenAI-compatible /v1/chat/completions by this same process.
- MEM0_LLM_URL set: any OpenAI-compatible endpoint, e.g. Ollama at http://127.0.0.1:11434/v1 with
  MEM0_LLM_MODEL=qwen2.5:7b-instruct. A small model that can't emit mem0's JSON stores nothing and
  flatters Twice: check the smoke test (`--check`) stores memories before recording.

mem0's default extraction prompt keeps personal facts and stores nothing from an agent's tool log
(the smoke test's session gives `[]`), so the arm runs with mem0's documented `custom_instructions`
set to AGENT below: generous to mem0, never tuned to the lab's scenarios. MEM0_INSTRUCTIONS=''
restores the default.

    python3 -m venv .venv && .venv/bin/pip install mem0ai fastembed
    .venv/bin/python scripts/mem0-local.py [--port 8765] [--data DIR] [--check]
"""

import argparse
import json
import os
import re
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

args = argparse.ArgumentParser()
args.add_argument("--port", type=int, default=8765)
args.add_argument("--data", default=os.path.join(tempfile.gettempdir(), "twice-mem0-local"))
args.add_argument("--check", action="store_true", help="add one session, print what was stored, exit")
args.add_argument("--read-only", action="store_true", help="adds are accepted and dropped (a frozen store)")
opts = args.parse_args()

os.environ.setdefault("MEM0_TELEMETRY", "False")  # mem0 phones home (PostHog) by default
DEBUG = os.environ.get("MEM0_LOCAL_DEBUG")
MODEL = os.environ.get("MEM0_LLM_MODEL", "haiku")
LLM_URL = os.environ.get("MEM0_LLM_URL") or f"http://127.0.0.1:{opts.port}/v1"
AGENT = (
    "These are an AI agent's work sessions: the user's requests, and each tool call the agent ran "
    "with its result. Store what would help an agent do this work better next time: errors that "
    "occurred and what fixed them, commands and steps that worked, preconditions that were needed "
    "(services, environment variables, files), instructions and preferences the user gave, and facts "
    "about the project and its environment. Keep commands verbatim."
)
INSTRUCTIONS = os.environ.get("MEM0_INSTRUCTIONS", AGENT) or None
SCRATCH = tempfile.mkdtemp(prefix="mem0-llm-")  # claude -p runs here: no project settings


def claude(messages, json_only):
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    if json_only:
        system += "\n\nRespond with one JSON object only, no prose, no code fence."
    prompt = "\n\n".join(f"{m['role']}: {m['content']}" for m in messages if m["role"] != "system")
    cmd = ["claude", "-p", "--no-session-persistence", "--tools", "", "--model", MODEL,
           "--output-format", "json", "--system-prompt", system or "You are a helpful assistant."]
    # Rate and concurrency limits pass in a minute or two: wait them out rather than fail the add
    # (a failed add is a session mem0 never saw, recorded on the tape as a loss for mem0).
    for attempt in range(8):
        out = subprocess.run(cmd, input=prompt, capture_output=True, text=True, cwd=SCRATCH, timeout=180)
        try:
            r = json.loads(out.stdout)
            if r.get("is_error"):
                print(f"claude -p error (attempt {attempt + 1}): {r.get('api_error_status')} "
                      f"{str(r.get('result'))[:200]}", flush=True)
            else:
                text = r.get("result", "")
                if DEBUG:
                    print(f"--- system:\n{system[-1500:]}\n--- prompt:\n{prompt[-1500:]}\n--- reply:\n{text}", flush=True)
                m = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
                return m.group(1).strip() if m else text.strip()
        except json.JSONDecodeError:
            pass
        time.sleep(min(120, 5 * 2 ** attempt))
    raise RuntimeError(f"claude -p failed: {out.stderr[-300:] or out.stdout[:300]}")


def config(ns):
    path = os.path.join(opts.data, re.sub(r"[^\w.-]", "_", ns))
    return {
        "llm": {"provider": "openai", "config": {"model": MODEL, "api_key": "local",
                                                 "openai_base_url": LLM_URL, "temperature": 0}},
        "embedder": {"provider": "fastembed", "config": {"model": "BAAI/bge-small-en-v1.5"}},
        "vector_store": {"provider": "qdrant", "config": {"path": path, "on_disk": True,
                                                          "collection_name": "lab",
                                                          "embedding_model_dims": 384}},
        "history_db_path": os.path.join(path, "history.db"),
        "custom_instructions": INSTRUCTIONS,
    }


# One Memory per namespace (a lab seed), each behind its own lock: seeds record in parallel, and an
# embedded Qdrant store is never shared between threads.
stores, stores_lock = {}, threading.Lock()


def store(ns):
    from mem0 import Memory

    with stores_lock:
        if ns not in stores:
            os.makedirs(os.path.join(opts.data, re.sub(r"[^\w.-]", "_", ns)), exist_ok=True)
            stores[ns] = (Memory.from_config(config(ns)), threading.Lock())
        return stores[ns]


def user_of(b):
    """The request's user_id, wherever it sits: mem0's Claude Code plugin nests it in AND/OR filters."""
    if isinstance(b, dict) and isinstance(b.get("user_id"), str):
        return b["user_id"]
    for v in b.values() if isinstance(b, dict) else b if isinstance(b, list) else []:
        if u := user_of(v):
            return u
    return ""


def results(r):
    return r.get("results", []) if isinstance(r, dict) else r


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body, code=200):
        data = json.dumps(body, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def do_GET(self):
        # the add below is synchronous: its event is done by the time the arm polls
        if re.fullmatch(r"/v1/event/[^/]+/", urlparse(self.path).path):
            return self.reply({"status": "SUCCEEDED"})
        self.reply({"error": "not found"}, 404)

    def do_DELETE(self):
        url = urlparse(self.path)
        if url.path != "/v1/memories/":
            return self.reply({"error": "not found"}, 404)
        ns = parse_qs(url.query).get("user_id", [""])[0]
        mem, lock = store(ns)
        with lock:
            mem.delete_all(user_id=ns)
        self.reply({"message": "deleted"})

    def do_POST(self):
        path, b = urlparse(self.path).path, self.body()
        try:
            if path == "/v1/chat/completions":
                fmt = (b.get("response_format") or {}).get("type") == "json_object"
                text = claude(b["messages"], fmt)
                return self.reply({"id": "local", "object": "chat.completion", "created": int(time.time()),
                                   "model": MODEL, "choices": [{"index": 0, "finish_reason": "stop",
                                   "message": {"role": "assistant", "content": text}}]})
            ns = user_of(b)
            mem, lock = store(ns)
            with lock:
                if path == "/v3/memories/add/" and opts.read_only:
                    return self.reply({"results": [], "event_id": "local"})
                if path == "/v3/memories/add/":
                    t = time.time()
                    # a client's own extraction instructions win, as on the platform: the plugin's
                    # project lane (agent_custom_instructions) is the one about the repository
                    r = mem.add(b["messages"], user_id=ns, metadata=b.get("metadata"),
                                infer=b.get("infer", True),
                                prompt=b.get("agent_custom_instructions") or b.get("custom_instructions"))
                    print(f"add {ns}: {time.time() - t:.0f} s, {len(results(r))} changes", flush=True)
                    return self.reply({"results": results(r), "event_id": "local"})
                if path == "/v3/memories/search/":
                    r = mem.search(b["query"], top_k=b.get("top_k", 5), filters={"user_id": ns})
                    return self.reply({"results": results(r)})
                if path == "/v3/memories/":
                    r = mem.get_all(filters={"user_id": ns}, top_k=10_000)
                    return self.reply({"results": results(r), "next": None})
            self.reply({"error": "not found"}, 404)
        except Exception as e:  # the arm retries 5xx with backoff
            self.reply({"error": str(e)[:500]}, 500)


def check():
    ns = "twice-local-check"
    mem, _ = store(ns)
    mem.delete_all(user_id=ns)
    mem.add([{"role": "user", "content": "Run the tests."},
             {"role": "assistant", "content": "ran `pnpm test` → failed: ECONNREFUSED 127.0.0.1:5432"},
             {"role": "assistant", "content": "ran `docker compose up -d` → ok"},
             {"role": "assistant", "content": "ran `pnpm test` → ok"}], user_id=ns, metadata={"cwd": "/w"})
    got = [m["memory"] for m in results(mem.get_all(filters={"user_id": ns}))]
    mem.delete_all(user_id=ns)
    print(json.dumps(got, indent=2))
    return got


server = ThreadingHTTPServer(("127.0.0.1", opts.port), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
if opts.check:
    raise SystemExit(0 if check() else "mem0-local stored nothing: this LLM can't drive mem0")
print(f"mem0-local on http://127.0.0.1:{opts.port} (LLM {MODEL} via {LLM_URL}, data {opts.data})")
threading.Event().wait()
