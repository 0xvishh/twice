#!/usr/bin/env python3
"""tau2-bench retail pilot for benchmark v2 (docs/BENCHMARK.md "Benchmark v2", tau2 pilot).

Runs tau2-bench's official orchestrator, user simulator and DB-state grader, with two changes, both
labeled on every number this produces:
- every LLM call (agent and user simulator) is Claude Haiku through the Claude Code CLI
  (`claude -p`, no API key), with tool calls emulated as JSON in text: "Claude user simulator, not
  comparable to the public leaderboard" (the official simulator is gpt-4.1);
- the agent is tau2's LLMAgent plus a hook layer: it sends the lab sidecar (src/lab/tau2.ts) the
  events a host would (session start, each user turn, each tool call before and after) and adds what
  comes back as context; a deny is shown to the model as the tool's error and the call is not made.

Every LLM reply is taped (one file per arm and order) under a hash of (phase, task, trial,
messages, tools), so a replay is free and deterministic, and trials of one task are independent
samples.

    uv run --project <tau2-bench> python scripts/tau2-twice.py --arm twice --tasks 10 [--live]

Phases: `stream` (learning on: each task once, in the seeded order), then `eval` (frozen: each task
`--trials` times). `--arm none` runs `eval` only: the no-memory baseline.
"""

import argparse
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone

ap = argparse.ArgumentParser()
ap.add_argument("--arm", default="none")
ap.add_argument("--tasks", type=int, default=10)
ap.add_argument("--trials", type=int, default=4)
ap.add_argument("--order", type=int, default=1)
ap.add_argument("--port", type=int, default=8790)
ap.add_argument("--tapes", default="lab-tapes-tau2")
ap.add_argument("--live", action="store_true")
ap.add_argument("--model", default="haiku")
ap.add_argument("--out", default=None)
opts = ap.parse_args()

import litellm  # noqa: E402
from tau2.agent.llm_agent import LLMAgent  # noqa: E402
from tau2.data_model.message import (  # noqa: E402
    AssistantMessage,
    MultiToolMessage,
    ToolMessage,
    UserMessage,
)
from tau2.data_model.simulation import TextRunConfig  # noqa: E402
from tau2.domains.retail.environment import get_tasks  # noqa: E402
from tau2.registry import registry  # noqa: E402
from tau2.runner.batch import run_single_task  # noqa: E402
import tau2.utils.llm_utils as llm_utils  # noqa: E402

SCRATCH = tempfile.mkdtemp(prefix="tau2-llm-")
TAPE = os.path.join(opts.tapes, f"llm-{opts.arm}-order{opts.order}.jsonl")
os.makedirs(opts.tapes, exist_ok=True)
tape = {}
if os.path.exists(TAPE):
    for line in open(TAPE):
        if line.strip():
            e = json.loads(line)
            tape[e["key"]] = e["reply"]
CURRENT = {"phase": "", "task": "", "trial": 0}

TOOL_RULES = (
    "\n\n<tool_protocol>\nYou can call the tools listed below. Reply with exactly one JSON object "
    "and nothing else: either {\"message\": \"<text to send the user>\"} or "
    "{\"tool_call\": {\"name\": \"<tool>\", \"arguments\": {...}}}. One tool call per reply.\n"
    "Tools:\n%s\n</tool_protocol>"
)


def flatten(messages):
    out = []
    for m in messages:
        if m["role"] == "system":
            continue
        if m["role"] == "tool":
            out.append(f"TOOL RESULT ({m.get('tool_call_id', '')}): {m.get('content', '')}")
        elif m.get("tool_calls"):
            for t in m["tool_calls"]:
                out.append(f"{m['role'].upper()} called {t['function']['name']} "
                           f"{t['function']['arguments']} (id {t['id']})")
        else:
            out.append(f"{m['role'].upper()}: {m.get('content') or ''}")
    return "\n\n".join(out)


def claude(system, prompt):
    cmd = ["claude", "-p", "--no-session-persistence", "--tools", "", "--model", opts.model,
           "--output-format", "json", "--system-prompt", system]
    for attempt in range(8):
        r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, cwd=SCRATCH, timeout=300)
        try:
            j = json.loads(r.stdout)
            if not j.get("is_error"):
                return j.get("result", "")
        except json.JSONDecodeError:
            pass
        time.sleep(min(120, 5 * 2 ** attempt))
    raise RuntimeError(f"claude -p failed: {r.stderr[-300:] or r.stdout[:300]}")


def completion(model, messages, tools=None, tool_choice=None, **kw):
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system")
    if tools:
        system += TOOL_RULES % json.dumps([t["function"] for t in tools])
    prompt = flatten(messages) + "\n\nYour reply:"
    key = hashlib.sha256(json.dumps([CURRENT, model, system, prompt]).encode()).hexdigest()
    if key not in tape:
        if not opts.live:
            raise RuntimeError(f"no taped reply for {key}: record with --live")
        tape[key] = claude(system, prompt)
        with open(TAPE, "a") as f:
            f.write(json.dumps({"key": key, "reply": tape[key]}) + "\n")
    text = tape[key]
    # a reply wrapped in a code fence (the NL-assertion judge asks for bare JSON)
    fenced = re.fullmatch(r"\s*```(?:json)?\s*(.*?)\s*```\s*", text, re.S)
    if fenced:
        text = fenced.group(1)
    msg = {"role": "assistant", "content": text.strip()}
    if tools:
        m = re.search(r"\{.*\}", text, re.S)
        try:
            j = json.loads(m.group(0)) if m else {}
        except json.JSONDecodeError:
            j = {}
        if isinstance(j.get("tool_call"), dict) and j["tool_call"].get("name"):
            t = j["tool_call"]
            tid = "call_" + hashlib.sha256((key + t["name"]).encode()).hexdigest()[:20]
            msg = {"role": "assistant", "content": None, "tool_calls": [
                {"id": tid, "type": "function",
                 "function": {"name": t["name"], "arguments": json.dumps(t.get("arguments") or {})}}]}
        elif isinstance(j.get("message"), str):
            msg["content"] = j["message"]
    if not msg.get("tool_calls") and not (msg.get("content") or "").strip():
        # tau2 refuses an empty turn: the model said nothing usable
        msg["content"] = "(no reply)"
    return litellm.ModelResponse(model=model, choices=[{"index": 0, "finish_reason": "stop", "message": msg}])


llm_utils.completion = completion
llm_utils.get_response_cost = lambda *a, **k: 0.0

# ---------------------------------------------------------------------------------------------
# The hook layer

EPOCH = datetime(2026, 9, 1, tzinfo=timezone.utc)
SESSION = {"sid": "", "n": 0, "now": EPOCH, "frozen": False, "names": {}}


def hook(event, **input):
    SESSION["now"] += timedelta(seconds=5)
    body = json.dumps({"event": event, "now": SESSION["now"].isoformat().replace("+00:00", "Z"),
                       "frozen": SESSION["frozen"],
                       "input": {"session_id": SESSION["sid"], **input}}).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{opts.port}/", data=body, method="POST")
    out = json.loads(urllib.request.urlopen(req, timeout=600).read() or b"{}")
    return (out.get("hookSpecificOutput") or {}) if isinstance(out, dict) else {}


def with_context(text, ctx):
    return f"{text or ''}\n\n[context from your tooling]\n{ctx}" if ctx else text


class HookedAgent(LLMAgent):
    def get_init_state(self, message_history=None):
        state = super().get_init_state(message_history)
        ctx = hook("SessionStart", source="startup").get("additionalContext")
        if ctx:
            state.system_messages[0].content = with_context(state.system_messages[0].content, ctx)
        return state

    def generate_next_message(self, message, state):
        if isinstance(message, UserMessage):
            ctx = hook("UserPromptSubmit", prompt=message.content or "").get("additionalContext")
            message = message.model_copy(update={"content": with_context(message.content, ctx)})
        tms = message.tool_messages if isinstance(message, MultiToolMessage) else (
            [message] if isinstance(message, ToolMessage) else [])
        if tms:
            done = []
            for tm in tms:
                name = SESSION["names"].get(tm.id, "tool")
                if tm.error:
                    ctx = hook("PostToolUseFailure", tool_name=name, tool_use_id=tm.id,
                               error=tm.content or "").get("additionalContext")
                else:
                    ctx = hook("PostToolUse", tool_name=name, tool_use_id=tm.id,
                               tool_response={"stdout": tm.content or ""}).get("additionalContext")
                done.append(tm.model_copy(update={"content": with_context(tm.content, ctx)}))
            message = message.model_copy(update={"tool_messages": done}) if isinstance(
                message, MultiToolMessage) else done[0]
        for _ in range(4):
            msg = self._generate_next_message(message, state)
            denied = []
            for tc in msg.tool_calls or []:
                name = f"mcp__retail__{tc.name}"
                SESSION["names"][tc.id] = name
                out = hook("PreToolUse", tool_name=name, tool_input=tc.arguments, tool_use_id=tc.id)
                if out.get("permissionDecision") == "deny":
                    denied.append(ToolMessage(id=tc.id, role="tool", error=True,
                                              content=f"PreToolUse hook error: {out.get('permissionDecisionReason')}"))
            if not denied:
                state.messages.append(msg)
                return msg, state
            # the call is not made: the model sees the deny as the tool's error and decides again
            state.messages.append(msg)
            message = denied[0] if len(denied) == 1 else MultiToolMessage(role="tool", tool_messages=denied)
        state.messages.append(msg)
        return msg, state


registry.register_agent_factory(
    lambda tools, domain_policy, **kw: HookedAgent(tools=tools, domain_policy=domain_policy,
                                                  llm=kw.get("llm"), llm_args=kw.get("llm_args")),
    "hooked_agent")

# ---------------------------------------------------------------------------------------------

tasks = get_tasks("test")
rng = random.Random(opts.order)
rng.shuffle(tasks)
tasks = tasks[: opts.tasks]
config = TextRunConfig(domain="retail", agent="hooked_agent", user="user_simulator",
                       llm_agent=f"claude-{opts.model}", llm_args_agent={},
                       llm_user=f"claude-{opts.model}", llm_args_user={}, max_steps=60, max_errors=10)

sidecar = subprocess.Popen(
    ["node", "src/lab/tau2.ts", "--arm", opts.arm, "--port", str(opts.port), "--order", str(opts.order),
     "--dir", tempfile.mkdtemp(prefix="tau2-arm-"), "--tapes", opts.tapes] + (["--live"] if opts.live else []),
    stdout=subprocess.PIPE, text=True)
sidecar.stdout.readline()

results = []
OUT = opts.out or os.path.join(opts.tapes, f"results-{opts.arm}-order{opts.order}.jsonl")
open(OUT, "w").close()


def run(phase, task, trial, frozen):
    CURRENT.update(phase=phase, task=task.id, trial=trial)
    SESSION.update(sid=f"tau2-{opts.order}-{phase}-{task.id}-{trial}", names={}, frozen=frozen)
    SESSION["n"] += 1
    SESSION["now"] = EPOCH + timedelta(hours=8 * SESSION["n"])
    sim = run_single_task(config, task, seed=trial)
    hook("Stop", stop_hook_active=False)
    reward = sim.reward_info.reward if sim.reward_info else 0.0
    results.append({"arm": opts.arm, "phase": phase, "task": task.id, "trial": trial, "reward": reward,
                    "messages": len(sim.messages)})
    print(json.dumps(results[-1]), flush=True)
    with open(OUT, "a") as f:
        f.write(json.dumps(results[-1]) + "\n")


try:
    if opts.arm != "none":
        for t in tasks:
            run("stream", t, 0, frozen=False)
    for trial in range(opts.trials):
        for t in tasks:
            run("eval", t, trial, frozen=True)
finally:
    sidecar.terminate()
