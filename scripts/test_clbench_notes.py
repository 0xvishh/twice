"""Synthetic notepad contracts only. No model, network or benchmark performance."""
import json
from pathlib import Path
import tempfile
import types
import unittest

from pydantic import BaseModel
from clbench_notes import NotesContractError, make_notes_system_class


class TestAction(BaseModel):
    action: str
    content: str


class Transport:
    def __init__(self):
        self.calls = []
        self.notes = "Observed data, uncertain outcome."

    def generate(self, body):
        self.calls.append(body)
        writer = "ordinary_trajectory" in body["contents"][0]["parts"][0]["text"]
        text = json.dumps({"notes": self.notes}) if writer else json.dumps({"action": "QUERY", "content": "SELECT 1"})
        return {"candidates": [{"content": {"parts": [{"text": text}]}}],
                "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10,
                                  "thoughtsTokenCount": 20, "totalTokenCount": 130}}


class NotesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.transport = Transport()
        System = make_notes_system_class("/private/tmp/twice-clbench-source")
        self.system = System(project="test-project", model="test-model",
            environment_lineage="test-world", output_dir=self.tmp.name,
            transport=self.transport, max_output_tokens=8192,
            pricing={"input_per_million": 1, "output_per_million": 2, "source": "TEST ONLY"})
        self.system.reset()
        self.query = types.SimpleNamespace(instance_id="train1", instance_index=0,
            prompt="Current public task", response_schema=TestAction,
            metadata={"PRIVATE_FUTURE_GOLD": 1234})

    def train(self):
        self.system.respond(self.query)
        observation = types.SimpleNamespace(content="Submission recorded.", instance_complete=True,
            metadata={"PRIVATE_POPULATION_SCORE": 0.99})
        self.system.observe(observation, next_query=types.SimpleNamespace(prompt="PRIVATE_FUTURE_TASK"))

    def test_unknown_outcome_notes_use_only_ordinary_tape_and_separate_usage(self):
        self.train()
        self.assertEqual(self.system.read_notes()["episodes"], 1)
        self.assertEqual(len(self.system.usage_records), 1)
        self.assertEqual(len(self.system.learning_usage_records), 1)
        self.assertGreater(self.system.learning_seconds, 0)
        self.assertEqual(self.system.learning_usage_records[0]["output_tokens"], 30)
        serialized = json.dumps(self.transport.calls)
        self.assertNotIn("PRIVATE_", serialized)
        self.assertIn("Submission recorded.", serialized)

    def test_frozen_probe_keeps_exact_state_and_makes_zero_writer_calls(self):
        self.train()
        checkpoint = self.system.snapshot()
        self.system.restore(checkpoint, frozen=True)
        before = self.system.fingerprint()
        learning_count = len(self.system.learning_usage_records)
        response = self.system.respond(self.query)
        self.assertTrue(response.metadata["context_injected"])
        self.system.observe(types.SimpleNamespace(content="INCORRECT", instance_complete=True, metadata={}))
        self.assertEqual(self.system.fingerprint(), before)
        self.assertEqual(len(self.system.learning_usage_records), learning_count)
        with self.assertRaises(NotesContractError):
            self.system.bridge.call("observe", observation={"content": "x", "instance_complete": True})
        with self.assertRaises(NotesContractError):
            self.system.bridge.call("reset")
        self.assertEqual(self.system.fingerprint(), before)

    def test_pending_episode_and_mismatched_writer_budget_cannot_checkpoint(self):
        self.system.respond(self.query)
        self.system.observe(types.SimpleNamespace(content="More data", instance_complete=False, metadata={}))
        with self.assertRaises(NotesContractError):
            self.system.snapshot()
        self.system.reset()
        state = self.system.snapshot()
        state["notepad"]["writer_max_output_tokens"] = 2048
        with self.assertRaises(NotesContractError):
            self.system.restore(state)

    def test_context_cap_is_persisted(self):
        self.transport.notes = "x" * 7000
        self.train()
        self.assertEqual(len(self.system.read_notes()["notes"]), 6000)
        self.assertTrue((Path(self.system.store) / "notes.json").is_file())

    def test_invalid_writer_schema_retains_billable_usage_and_old_notes(self):
        self.transport.notes = None
        with self.assertRaises(NotesContractError):
            self.train()
        self.assertEqual(len(self.system.learning_usage_records), 1)
        self.assertEqual(self.system.learning_usage_records[0]["output_tokens"], 30)
        self.assertEqual(self.system.read_notes()["episodes"], 0)
        self.assertEqual(self.system.read_notes()["notes"], "")

    def test_malformed_episode_checkpoint_refused_before_restore_or_writer(self):
        import base64
        state = self.system.snapshot()
        before = self.system.fingerprint()
        for value in (-1, True, "one"):
            with self.subTest(value=value):
                notes = self.system.read_notes()
                notes["episodes"] = value
                state["files"]["notes.json"] = base64.b64encode(json.dumps(notes).encode()).decode()
                with self.assertRaises(NotesContractError):
                    self.system.restore(state)
                self.assertEqual(self.system.fingerprint(), before)
                self.assertFalse(self.transport.calls)

    def test_malformed_completion_and_later_action_mutation_cannot_reach_writer(self):
        action = {"tool": "inspect"}
        for complete in ("false", 1, None):
            with self.assertRaises(NotesContractError):
                self.system.bridge.call("observe", instance_id="train1", prompt="current",
                    action=action, observation={"content": "observed", "instance_complete": complete})
        self.assertFalse(self.system.pending)
        self.assertFalse(self.transport.calls)
        self.system.bridge.call("observe", instance_id="train1", prompt="current",
            action=action, observation={"content": "observed", "instance_complete": False})
        action["tool"] = "PRIVATE_LATER_MUTATION"
        self.system.bridge.call("observe", instance_id="train1", prompt="current",
            action={"tool": "finish"}, observation={"content": "recorded", "instance_complete": True})
        self.assertNotIn("PRIVATE_LATER_MUTATION", json.dumps(self.transport.calls))


if __name__ == "__main__":
    unittest.main()
