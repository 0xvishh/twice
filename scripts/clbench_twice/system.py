"""Installed as src.systems.twice_claude; pinned upstream lifecycle is inherited."""
from __future__ import annotations

from contextlib import closing
import json
import re
import shlex
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path
from typing import Any

from ...interface import observation_marks_instance_complete
from ...registry import register_system
from ..claude.system import ClaudeCodeSystem, _parse_events
from .doctor import tree_hash

CONTAINER_ASSETS = "/workspace/.twice-runtime"
CONTAINER_STORE = "/workspace/.twice-state"


def validate_config(model: str, lineage: str, arm: str, track: str, phase: str) -> None:
    if not model or "fable" in model.lower():
        raise ValueError("explicit non-Fable model identifier required")
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", lineage):
        raise ValueError("declare an environment_lineage identity; do not use a shared cwd")
    if arm not in {"twice", "stateless", "twice-reset"}:
        raise ValueError("arm must be twice, stateless or twice-reset")
    if track not in {"official", "derived-fresh"}:
        raise ValueError("track must be official or derived-fresh")
    if arm == "twice-reset" and track != "derived-fresh":
        raise ValueError("reset-hook control requires the declared derived-fresh track")
    if arm == "stateless" and track != "derived-fresh":
        raise ValueError("hooks-off stateless requires derived-fresh; use official baseline reset schedule")
    if phase != "online":
        raise ValueError("frozen evaluation unsupported: native hooks mutate learner state")


@register_system("twice_claude")
class TwiceClaudeSystem(ClaudeCodeSystem):
    """Native CLI diagnostic; structured task-action procedure learning unsupported."""

    supports_baseline = True
    parallel_safe = True

    def __init__(
        self, model: str, twice_dist: str, environment_lineage: str,
        arm: str = "twice", core: str = "v2", track: str = "official",
        phase: str = "online", timeout: int = 300, max_turns: int | None = None,
        allowed_tools: list[str] | None = None, reasoning_effort: str | None = "low",
        version: str = "2.1.119", docker_image: str = "node:22-slim",
    ):
        validate_config(model, environment_lineage, arm, track, phase)
        if core not in {"v1", "v2"}:
            raise ValueError("core must be v1 or v2")
        self._twice_dist = Path(twice_dist).expanduser().resolve()
        for name in ("hook.js", "events.js", "ledger/index.js"):
            if not (self._twice_dist / name).is_file():
                raise ValueError("Twice dist missing; run pnpm build in the chosen revision")
        self._dist_hash = tree_hash(self._twice_dist)
        self._lineage, self._arm, self._core, self._track = environment_lineage, arm, core, track
        self._turn = 0
        self._context: dict[str, Any] | None = None
        self._native_invocations: list[dict[str, Any]] = []
        self._usage_cursor = 0
        self._adapter_timings: list[dict[str, Any]] = []
        self._hook_history: list[dict[str, Any]] = []
        super().__init__(
            model=model, name="twice_claude", timeout=timeout, max_turns=max_turns,
            allowed_tools=allowed_tools, reasoning_effort=reasoning_effort,
            version=version, docker_image=docker_image,
            single_conversation=track == "official", memory_instruction="",
        )
        result = self._docker_exec("node -e 'require(\"node:sqlite\")'", timeout=10)
        if result.returncode:
            raise RuntimeError("container lacks required node:sqlite runtime")

    @property
    def store(self) -> Path:
        return Path(self._tmp_dir) / ".twice-state"

    def _initialize_workspace(self) -> None:
        super()._initialize_workspace()
        workspace = Path(self._tmp_dir)
        assets = workspace / ".twice-runtime"
        assets.mkdir(exist_ok=True)
        if tree_hash(self._twice_dist) != self._dist_hash:
            raise RuntimeError("Twice build changed during run")
        shutil.copytree(self._twice_dist, assets / "dist", dirs_exist_ok=True)
        shutil.copy2(Path(__file__).with_name("hook_bridge.mjs"), assets / "hook_bridge.mjs")
        self.store.mkdir(exist_ok=True)
        settings: dict[str, Any] = {"autoMemoryEnabled": False}
        if self._arm != "stateless":
            events = ("SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
                      "PostToolUseFailure", "Stop")
            settings["hooks"] = {
                event: [{"matcher": "", "hooks": [{"type": "command", "timeout": 120,
                    "command": f"node {CONTAINER_ASSETS}/hook_bridge.mjs {event}"}]}]
                for event in events
            }
        (workspace / ".claude/settings.json").write_text(json.dumps(settings))

    def _docker_exec(self, command: str, *, timeout: int | None = None):
        prefix = (
            f"export TWICE_HOME={CONTAINER_STORE} TWICE_CORE={self._core} "
            "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1; "
        )
        try:
            result = super()._docker_exec(prefix + command, timeout=timeout)
        except subprocess.TimeoutExpired:
            if command.startswith("claude -p "):
                self._native_invocations.append({
                    "turn": self._turn, "returncode": None, "events": [],
                    "usage_known": False, "provider_usage": [], "timeout": True,
                })
            raise
        if command.startswith("claude -p "):
            # Keep failed invocation usage too; upstream retries can otherwise lose billed calls.
            events = _parse_events(result.stdout)
            results = [event for event in events if event.get("type") == "result"]
            fields = ("input_tokens", "output_tokens", "cache_read_input_tokens",
                      "cache_creation_input_tokens")
            measured = [dict(
                {field: event.get("usage", {}).get(field) for field in fields},
                cost_usd=event.get("total_cost_usd"),
            ) for event in results if isinstance(event.get("usage"), dict)]
            self._native_invocations.append({
                "turn": self._turn, "returncode": result.returncode, "events": events,
                "provider_usage": measured,
                "usage_known": bool(results) and len(measured) == len(results)
                               and all(all(item[field] is not None for field in fields)
                                       for item in measured),
            })
        return result

    def _record_turn_usage(self, events):
        pending = self._native_invocations[self._usage_cursor:]
        self._usage_cursor = len(self._native_invocations)
        all_events = [event for invocation in pending for event in invocation["events"]]
        # Upstream emits public UsageEvents and separates both cache buckets. An invocation
        # without a result remains unknown in our audit even though upstream normalizes to zero.
        return super()._record_turn_usage(all_events if pending else events)

    def _run_claude(self, prompt: str, resume_mode: str):
        try:
            return super()._run_claude(prompt, resume_mode)
        except Exception:
            self._record_turn_usage([])
            raise

    def respond(self, query):
        if not query.instance_id or query.instance_index is None:
            raise ValueError("stable native Query instance identity required")
        self._turn += 1
        self._context = {
            "turn": self._turn, "prompt": query.prompt, "lineage": self._lineage,
            "session": f"clbench-{self._turn}", "instance_id": query.instance_id,
            "instance_index": query.instance_index,
        }
        assets = Path(self._tmp_dir) / ".twice-runtime"
        (assets / "context.json").write_text(json.dumps(self._context))
        started = time.perf_counter()
        try:
            response = super().respond(query)
            if self._read_native_memory_snapshot():
                raise RuntimeError("native auto-memory present; matched isolation failed")
            if self._arm != "stateless":
                audits = [json.loads(line) for line in (assets / "hooks.jsonl").read_text().splitlines()]
                events = {item["event"] for item in audits if item["turn"] == self._turn}
                if not {"UserPromptSubmit", "Stop"} <= events:
                    raise RuntimeError("native hooks did not fire; refuse silent empty-learner run")
            response.metadata = dict(response.metadata or {}, twice_adapter={
                "track": self._track, "arm": self._arm, "core": self._core,
                "environment_lineage": self._lineage,
                "structured_action_goal_coverage": False,
                "native_auto_memory": "disabled; checked for nonempty files",
            })
            return response
        finally:
            self._adapter_timings.append({"operation": "respond", "turn": self._turn,
                                         "seconds": time.perf_counter() - started})

    def observe(self, observation, next_query=None) -> None:
        started = time.perf_counter()
        try:
            # Only normal current observation content. Never pass next_query or metadata
            # to the learner; those may contain future prompts/privileged evaluator state.
            if self._arm != "stateless" and self._context is not None:
                payload = json.dumps({"content": observation.content,
                                      "instance_complete": observation_marks_instance_complete(observation)})
                command = f"printf %s {shlex.quote(payload)} | node {CONTAINER_ASSETS}/hook_bridge.mjs Observation"
                result = self._docker_exec(command)
                if result.returncode:
                    raise RuntimeError("canonical observation ingestion failed")
            super().observe(observation, next_query=None)
            if observation_marks_instance_complete(observation) and self._track == "derived-fresh":
                self._clear_episode_files()
                if self._arm in {"stateless", "twice-reset"}:
                    self._clear_store()
        finally:
            self._adapter_timings.append({"operation": "observe", "turn": self._turn,
                                         "seconds": time.perf_counter() - started})

    def _clear_episode_files(self) -> None:
        # Fresh filesystem and conversation; the runtime assets and declared store persist.
        assets = Path(self._tmp_dir) / ".twice-runtime"
        self._hook_history.extend(self._read_hook_audit())
        for name in ("hooks.jsonl", "context.json"):
            (assets / name).unlink(missing_ok=True)
        for path in Path(self._tmp_dir).iterdir():
            if path.name in {".twice-state", ".twice-runtime"}:
                continue
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            else:
                path.unlink()
        self._clear_conversation_state()
        self._initialize_workspace()

    def _clear_store(self) -> None:
        shutil.rmtree(self.store, ignore_errors=True)
        self.store.mkdir()

    def reset(self) -> None:
        # Official stateless schedule calls reset. Clear ALL declared learning and file state.
        self._clear_store()
        self._clear_episode_files()
        super().reset()
        self._context = None

    def export_snapshot(self, destination: str) -> dict[str, Any]:
        """Consistent archival backup only; evaluation/restore deliberately unsupported."""
        target = Path(destination).expanduser().resolve()
        if target.exists():
            raise ValueError("snapshot destination must be new")
        target.mkdir(parents=True)
        db = self.store / "twice.db"
        if db.exists():
            with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as source:
                with closing(sqlite3.connect(target / "twice.db")) as output:
                    source.backup(output)
        metadata = {"environment_lineage": self._lineage, "core": self._core,
                    "twice_dist_sha256": self._dist_hash, "evaluation_supported": False}
        (target / "snapshot.json").write_text(json.dumps(metadata, sort_keys=True))
        return dict(metadata, sha256=tree_hash(target))

    def get_run_artifacts(self):
        result = super().get_run_artifacts()
        result["twice_adapter"] = {
            "arm": self._arm, "core": self._core, "track": self._track,
            "environment_lineage": self._lineage, "twice_dist_sha256": self._dist_hash,
            "timings": list(self._adapter_timings),
            "cli_invocations": [{key: value for key, value in item.items() if key != "events"}
                                for item in self._native_invocations],
            "usage_complete": bool(self._native_invocations) and all(
                item["usage_known"] for item in self._native_invocations),
            "model_requests": None, "shell_subcommands": None,
            "task_action_goal_coverage": "unsupported", "frozen_evaluation_supported": False,
            "learning_model_calls": 0,
            "accounting_scope": "CLI result usage plus measured respond/observe and hook wall time; provider calls without a result remain unknown",
        }
        result["twice_adapter"]["hook_audit"] = self._hook_history + self._read_hook_audit()
        return result

    def _read_hook_audit(self):
        audit = Path(self._tmp_dir) / ".twice-runtime/hooks.jsonl"
        return [json.loads(line) for line in audit.read_text().splitlines()] if audit.exists() else []
