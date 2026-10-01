"""Synthetic native-contract tests; no network or performance claims."""
import copy
import json
import tempfile
import types
import unittest

from pydantic import BaseModel
from clbench_beliefs import make_beliefs_system_class
from clbench_vertex import ProviderRequestError
from grounded_beliefs import BeliefContractError


class Action(BaseModel):
    tool: str


class Transport:
    def __init__(self):
        self.calls, self.failure, self.bad_source = [], False, False

    def generate(self, body):
        self.calls.append(copy.deepcopy(body))
        writer = "current_turns" in body["contents"][0]["parts"][0]["text"]
        if writer and self.failure:
            raise RuntimeError("synthetic provider failure")
        proposal = {"updates": [{"operation": "upsert", "id": "catalog",
            "kind": "world_model", "applicability": "catalog metadata",
            "text": "Catalog reports v1; recheck before relying on it.", "steps": [],
            "evidence": [{"turn_id": "turn-1", "field": "observation",
                          "quote": "invented" if self.bad_source else "catalog reports v1"}]}]}
        text = json.dumps(proposal if writer else {"tool": "inspect"})
        return {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": text}]}}],
            "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10,
                              "thoughtsTokenCount": 20, "totalTokenCount": 130}}


class BeliefActorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.transport = Transport()
        self.System = make_beliefs_system_class("/private/tmp/twice-clbench-source")
        self.actor = self.System(project="test-project", model="test-model",
            environment_lineage="test-world", output_dir=self.tmp.name,
            transport=self.transport, max_output_tokens=8192,
            pricing={"input_per_million": 1, "output_per_million": 2, "source": "TEST ONLY"})
        self.actor.reset()
        self.query = types.SimpleNamespace(instance_id="train", instance_index=0,
            prompt="Inspect catalog metadata", response_schema=Action,
            metadata={"PRIVATE_GOLD": "never send"})

    def train(self):
        self.actor.respond(self.query)
        self.actor.observe(types.SimpleNamespace(content="catalog reports v1",
            instance_complete=True, metadata={"PRIVATE_SCORE": 1}),
            next_query=types.SimpleNamespace(prompt="PRIVATE_FUTURE_QUERY"))

    def test_unknown_outcome_proposals_are_source_linked_and_separately_billed(self):
        self.train()
        self.assertEqual(len(self.actor.beliefs.entries), 1)
        self.assertEqual(len(self.actor.usage_records), 1)
        self.assertEqual(len(self.actor.learning_usage_records), 1)
        self.assertEqual(self.actor.learning_usage_records[0]["output_tokens"], 30)
        self.assertGreater(self.actor.learning_seconds, 0)
        self.assertNotIn("PRIVATE_", json.dumps(self.transport.calls))
        self.assertEqual(self.actor.beliefs.entries["catalog"]["label"], "source-linked-hypothesis")

    def test_rejected_fabricated_interpretation_preserves_empty_state_and_usage(self):
        self.transport.bad_source = True
        self.train()
        self.assertFalse(self.actor.beliefs.entries)
        self.assertEqual(len(self.actor.learning_usage_records), 1)
        self.assertEqual(len(self.actor.beliefs.instances), 1)

    def test_actual_frozen_restore_retrieves_without_learning_or_mutation(self):
        self.train()
        checkpoint = self.actor.snapshot()
        clone = self.System(project="test-project", model="test-model", environment_lineage="test-world",
            output_dir=self.tmp.name, transport=self.transport, max_output_tokens=8192)
        clone.restore(checkpoint, frozen=True)
        before = clone.fingerprint()
        response = clone.respond(self.query)
        self.assertTrue(response.metadata["context_injected"])
        self.assertEqual(response.metadata["arm"], "beliefs")
        clone.observe(types.SimpleNamespace(content="catalog changed", instance_complete=True, metadata={}))
        self.assertEqual(clone.fingerprint(), before)
        self.assertFalse(clone.learning_usage_records)
        with self.assertRaises(BeliefContractError):
            clone.bridge.call("observe", observation={"content": "x", "instance_complete": True})
        with self.assertRaises(BeliefContractError):
            clone.bridge.call("reset")
        self.assertEqual(clone.fingerprint(), before)

    def test_failed_proposal_retains_unknown_bill_and_refuses_checkpoint(self):
        self.transport.failure = True
        with self.assertRaises(ProviderRequestError):
            self.train()
        self.assertEqual(len(self.actor.learning_usage_records), 1)
        self.assertIsNone(self.actor.learning_usage_records[0]["cost_usd"])
        self.assertIsNone(self.actor.learning_usage_records[0]["input_tokens"])
        self.assertGreater(self.actor.learning_seconds, 0)
        with self.assertRaises(BeliefContractError):
            self.actor.snapshot()

    def test_partial_and_mismatched_budget_checkpoints_rejected(self):
        self.actor.respond(self.query)
        self.actor.observe(types.SimpleNamespace(content="catalog reports v1", instance_complete=False, metadata={}))
        with self.assertRaises(BeliefContractError):
            self.actor.snapshot()
        self.actor.reset()
        checkpoint = self.actor.snapshot()
        checkpoint["beliefs_config"]["writer_max_output_tokens"] = 2048
        with self.assertRaises(BeliefContractError):
            self.actor.restore(checkpoint)


if __name__ == "__main__":
    unittest.main()
