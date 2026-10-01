"""Synthetic API/lifecycle tests. Never invokes Docker, providers or native CLI."""
from __future__ import annotations

from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent


class MockClaude:
    def __init__(self, **kwargs):
        self.parent_config = kwargs
        self._tmp_dir = self.workspace
        self._conversation_id = None
        self._cumulative_tokens = {}
        self._initialize_workspace()

    @property
    def memory_dir(self):
        return Path(self._tmp_dir) / ".claude/projects/-workspace/memory"

    def _initialize_workspace(self):
        self.memory_dir.mkdir(parents=True, exist_ok=True)

    def _docker_exec(self, command, *, timeout=None):
        self.last_command = command
        stdout = getattr(self, "next_stdout", "")
        return types.SimpleNamespace(returncode=0, stdout=stdout, stderr="")

    def _record_turn_usage(self, events):
        self.recorded_events = events
        return {"input_tokens": sum(event.get("usage", {}).get("input_tokens", 0) for event in events)}

    def _run_claude(self, prompt, resume_mode):
        return []

    def _read_native_memory_snapshot(self):
        return {}

    def _clear_conversation_state(self):
        self._conversation_id = None

    def observe(self, observation, next_query=None):
        self.parent_next_query = next_query

    def reset(self):
        self._clear_conversation_state()

    def get_run_artifacts(self):
        return {}


def load_adapter():
    """Load the installed package shape against an exact synthetic upstream API."""
    modules = {}
    for name in ("src", "src.systems", "src.systems.claude", "src.systems.twice_claude"):
        module = types.ModuleType(name)
        module.__path__ = []
        modules[name] = module
    interface = types.ModuleType("src.interface")
    interface.observation_marks_instance_complete = lambda observation: observation.instance_complete
    registry = types.ModuleType("src.registry")
    registry.register_system = lambda name: lambda cls: cls
    upstream = types.ModuleType("src.systems.claude.system")
    upstream.ClaudeCodeSystem = MockClaude
    upstream._parse_events = lambda stdout: [json.loads(line) for line in stdout.splitlines() if line]
    modules.update({interface.__name__: interface, registry.__name__: registry,
                    upstream.__name__: upstream})
    for name in ("doctor", "system"):
        fullname = "src.systems.twice_claude." + name
        spec = importlib.util.spec_from_file_location(fullname, HERE / f"{name}.py")
        module = importlib.util.module_from_spec(spec)
        modules[fullname] = module
        with patch.dict(sys.modules, modules):
            spec.loader.exec_module(module)
    return modules["src.systems.twice_claude.system"], modules["src.systems.twice_claude.doctor"]


SYSTEM, DOCTOR = load_adapter()


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.dist = self.root / "dist"
        for name in DOCTOR.REQUIRED_DIST:
            path = self.dist / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("// synthetic module\n")
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        MockClaude.workspace = str(self.workspace)

    def system(self, **kwargs):
        return SYSTEM.TwiceClaudeSystem(
            model="synthetic-explicit-model", twice_dist=str(self.dist),
            environment_lineage="family-A", **kwargs,
        )

    def test_rejects_unsupported_before_parent_or_provider(self):
        for model, lineage, arm, track, phase in (
            ("", "A", "twice", "official", "online"),
            ("Fable", "A", "twice", "official", "online"),
            ("model", "/workspace", "twice", "official", "online"),
            ("model", "A", "stateless", "official", "online"),
            ("model", "A", "twice", "official", "frozen_eval"),
        ):
            with self.subTest(phase=phase, arm=arm, model=model):
                with self.assertRaises(ValueError):
                    SYSTEM.validate_config(model, lineage, arm, track, phase)

    def test_official_inherits_conversation_policy_and_disables_native_memory(self):
        system = self.system()
        self.assertTrue(system.parent_config["single_conversation"])
        self.assertEqual(system.parent_config["memory_instruction"], "")
        settings = json.loads((self.workspace / ".claude/settings.json").read_text())
        self.assertFalse(settings["autoMemoryEnabled"])
        self.assertIn("Stop", settings["hooks"])
        self.assertIn("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", system.last_command)

    def test_stateless_has_no_hooks_and_reset_erases_all_declared_state(self):
        system = self.system(arm="stateless", track="derived-fresh")
        self.assertFalse(system.parent_config["single_conversation"])
        settings = json.loads((self.workspace / ".claude/settings.json").read_text())
        self.assertNotIn("hooks", settings)
        (system.store / "lesson").write_text("stale")
        (self.workspace / "hidden-file").write_text("stale")
        system._conversation_id = "previous"
        system.reset()
        self.assertFalse((system.store / "lesson").exists())
        self.assertFalse((self.workspace / "hidden-file").exists())
        self.assertIsNone(system._conversation_id)

    def test_observe_never_ingests_future_query_or_privileged_metadata(self):
        system = self.system()
        system._context = {"turn": 1}
        observation = types.SimpleNamespace(
            content="normal feedback", instance_complete=False,
            metadata={"hidden_test": "do not ingest"},
        )
        system.observe(observation, next_query=types.SimpleNamespace(prompt="future secret"))
        self.assertIn("normal feedback", system.last_command)
        self.assertNotIn("hidden_test", system.last_command)
        self.assertNotIn("future secret", system.last_command)
        self.assertIsNone(system.parent_next_query)
        self.assertEqual(system._adapter_timings[-1]["operation"], "observe")

    def test_failed_and_successful_invocations_accounted_once(self):
        system = self.system()
        system.next_stdout = json.dumps({"type": "result", "usage": {"input_tokens": 3}})
        system._docker_exec("claude -p --model explicit")
        system.next_stdout = json.dumps({"type": "result", "usage": {"input_tokens": 5}})
        system._docker_exec("claude -p --model explicit")
        self.assertEqual(system._record_turn_usage([])["input_tokens"], 8)
        self.assertEqual(system._record_turn_usage([])["input_tokens"], 0)
        system.next_stdout = ""
        system._docker_exec("claude -p --model explicit")
        self.assertFalse(system.get_run_artifacts()["twice_adapter"]["usage_complete"])

    def test_archive_snapshot_consistent_and_no_overwrite(self):
        system = self.system()
        with closing(sqlite3.connect(system.store / "twice.db")) as db:
            db.execute("create table sample(value text)")
            db.execute("insert into sample values ('synthetic')")
            db.commit()
        target = self.root / "snapshot"
        report = system.export_snapshot(str(target))
        self.assertEqual(report["sha256"], DOCTOR.tree_hash(target))
        self.assertFalse(report["evaluation_supported"])
        with closing(sqlite3.connect(target / "twice.db")) as db:
            self.assertEqual(db.execute("select value from sample").fetchone()[0], "synthetic")
        with self.assertRaises(ValueError):
            system.export_snapshot(str(target))

    def test_tree_hash_rejects_symlink(self):
        (self.dist / "link").symlink_to(self.dist / "hook.js")
        with self.assertRaises(ValueError):
            DOCTOR.tree_hash(self.dist)

    @unittest.skipUnless(shutil.which("node"), "Node runtime unavailable")
    def test_observation_bridge_accepted_by_real_canonical_ledger(self):
        # Real event-schema acceptance, not a simulated model or an invented procedure.
        # Use source entrypoints in the temporary dist facade; no build or network needed.
        runtime = self.root / "bridge"
        source = HERE.parents[1] / "src"
        (runtime / "dist/ledger").mkdir(parents=True)
        (runtime / "package.json").write_text('{"type":"module"}')
        for name, relative, exports in (
            ("hook.js", "hook.ts", "runHook"),
            ("events.js", "events.ts", "FEAT_VER"),
            ("ledger/index.js", "ledger/index.ts", "openLedger"),
        ):
            (runtime / "dist" / name).write_text(
                f"export {{ {exports} }} from {json.dumps((source / relative).as_uri())};\n"
            )
        shutil.copy2(HERE / "hook_bridge.mjs", runtime / "hook_bridge.mjs")
        (runtime / "context.json").write_text(json.dumps({
            "turn": 1, "session": "clbench-1", "lineage": "family-A", "prompt": "current",
        }))
        result = subprocess.run(
            ["node", str(runtime / "hook_bridge.mjs"), "Observation"],
            input=json.dumps({"content": "normal feedback", "instance_complete": True}),
            env=dict(os.environ, TWICE_HOME=str(self.root / "real-ledger")),
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        with closing(sqlite3.connect(self.root / "real-ledger/twice.db")) as db:
            row = db.execute("select kind, provenance, payload from events").fetchone()
        self.assertEqual(row[:2], ("env_snapshot", "observed-outcome"))
        self.assertEqual(json.loads(row[2])["content"], "normal feedback")


if __name__ == "__main__":
    unittest.main()
