"""Actual pinned actor base plus injected transport; no paid calls."""
from __future__ import annotations

import copy
from importlib.machinery import ModuleSpec
import json
from pathlib import Path
import tempfile
import sys
import unittest

from scripts.clbench_experience import (
    PROPOSAL_SCHEMA, database_feedback, make_experience_system_class, provider_proposal_schema,
)
from scripts import test_clbench_vertex as vertex_tests

Action, FakeTransport = vertex_tests.Action, vertex_tests.FakeTransport


def candidate(instruction="Query g1_items and aggregate cents divided by 100."):
    return {"cards": [{
        "id": "aggregate", "applicability": "database aggregate cents totals",
        "procedure": [{"action_ref": "turn-1", "instruction": instruction}],
        "failure_modes": ["Inspect null semantics before aggregating."],
        "evidence_turns": ["turn-1"],
    }]}


class SequenceTransport(FakeTransport):
    def __init__(self, proposal=None):
        super().__init__('{"action":"ANSWER","content":"17"}')
        self.proposal = json.dumps(candidate()) if proposal is None else proposal
        self.finish_reason = "STOP"

    def generate(self, body):
        if "Propose at most eight" in json.dumps(body.get("systemInstruction")):
            self.requests.append(copy.deepcopy(body))
            if isinstance(self.proposal, Exception):
                raise self.proposal
            return {
                "candidates": [{"finishReason": self.finish_reason, "content": {"parts": [{"text": self.proposal}]}}],
                "usageMetadata": {"promptTokenCount": 71, "candidatesTokenCount": 19,
                                  "thoughtsTokenCount": 3, "totalTokenCount": 93},
            }
        return super().generate(body)


class ExperienceActorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Use the actual-base test helper and make its optional dependency stub reusable
        # when this and the actor's own tests run in the same discovery process.
        stub = sys.modules.get("litellm")
        if stub is not None and stub.__spec__ is None:
            stub.__spec__ = ModuleSpec("litellm", loader=None)
        vertex_tests.ActorTests.setUpClass()
        stub = sys.modules.get("litellm")
        if stub is not None and stub.__spec__ is None:
            stub.__spec__ = ModuleSpec("litellm", loader=None)
        cls.System = make_experience_system_class(Path("/private/tmp/twice-clbench-source"))
        cls.Query, cls.Observation = vertex_tests.ActorTests.Query, vertex_tests.ActorTests.Observation

    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.transport = SequenceTransport()

    def system(self, **config):
        return self.System(project="test-project", model="test-model",
                           environment_lineage="database-A", output_dir=self.scratch.name,
                           transport=self.transport, max_output_tokens=2048,
                           proposer_max_output_tokens=config.pop("proposer_max_output_tokens", 2048), **config)

    def query(self, prompt="database aggregate totals", index=0):
        return self.Query(prompt, Action, instance_id=f"instance-{index}", instance_index=index,
                          metadata={"hidden": "HIDDEN_QUERY_GOLD"})

    def learn(self, system, feedback="Question 1: CORRECT!\nYour answer: 17\nExploratory queries used: 0"):
        response = system.respond(self.query())
        self.assertEqual(response.metadata["arm"], "experience")
        system.observe(self.Observation(feedback, instance_complete=True,
                                        metadata={"hidden": "HIDDEN_OBSERVATION_GOLD"}),
                       next_query=self.query("FUTURE_PROMPT", 1))

    def test_one_extraction_and_separate_usage_with_all_inclusive_native_events(self):
        system = self.system()
        self.learn(system)
        self.assertEqual(len(self.transport.requests), 2)
        self.assertEqual(len(system.usage_records), 1)
        self.assertEqual(len(system.learning_usage_records), 1)
        self.assertEqual(system.learning_usage_records[0]["call_type"], "learning")
        self.assertEqual(system.learning_usage_records[0]["output_tokens"], 22)
        self.assertEqual(len(system.consume_usage_events()), 2)
        self.assertGreater(system.learning_seconds, 0)
        self.assertEqual(system.memory.cards[0].label, "observational-candidate")
        actor_config = self.transport.requests[0]["generationConfig"]
        proposer_config = self.transport.requests[1]["generationConfig"]
        self.assertEqual(proposer_config["responseJsonSchema"], provider_proposal_schema())
        for key in ("maxOutputTokens", "temperature", "responseMimeType"):
            self.assertEqual(actor_config[key], proposer_config[key])
        body = json.dumps(self.transport.requests[1])
        for forbidden in ("HIDDEN_QUERY_GOLD", "HIDDEN_OBSERVATION_GOLD", "FUTURE_PROMPT"):
            self.assertNotIn(forbidden, body)

    def test_complete_without_explicit_marker_does_not_extract(self):
        system = self.system()
        self.learn(system, "Task complete")
        self.assertEqual(len(self.transport.requests), 1)
        self.assertEqual(system.learning_usage_records, [])
        self.assertEqual(system.memory.snapshot()["turns"][0]["outcome"], "unknown")

    def test_failure_ordinary_answer_feedback_values_guarded(self):
        system = self.system()
        self.transport.proposal = json.dumps(candidate("The task answer is 31."))
        self.learn(system, "Question 1: INCORRECT.\nYour answer: 17\nCorrect answer: 31\nExploratory queries used: 0")
        self.assertEqual(system.memory.cards, ())
        self.assertEqual(len(system.learning_usage_records), 1)
        self.assertIn("instance-specific", system.proposal_reports[0]["rejected"][0]["reason"])
        values = system.memory.snapshot()["turns"][0]["instance_values"]
        self.assertEqual(set(values), {"17", "31"})

    def test_malformed_proposal_no_rerun_and_usage_retained(self):
        system = self.system()
        self.transport.proposal = "not JSON"
        self.transport.finish_reason = "MAX_TOKENS"
        self.learn(system)
        self.assertEqual(len(self.transport.requests), 2)
        self.assertEqual(system.memory.cards, ())
        self.assertEqual(system.proposal_reports[0]["diagnostic"], "invalid_proposal_json")
        self.assertEqual(len(system.learning_usage_records), 1)

        details = system.proposal_reports[0]["response_diagnostic"]
        self.assertEqual(details["finish_reason"], "MAX_TOKENS")
        self.assertEqual(details["candidate_text_chars"], len("not JSON"))
        self.assertEqual(details["parse_type"], "JSONDecodeError")
        self.assertEqual(details["parse_error"]["position"], 0)
        audit = [json.loads(line) for line in system.audit_file.read_text().splitlines()]
        diagnostic = next(r for r in audit if r["type"] == "private_proposal_diagnostic")
        self.assertEqual(diagnostic["candidate_text"], "not JSON")

    def test_independent_proposer_budget_is_snapshotted_and_matched_on_restore(self):
        system = self.system(proposer_max_output_tokens=8192)
        self.learn(system)
        self.assertEqual(self.transport.requests[0]["generationConfig"]["maxOutputTokens"], 2048)
        self.assertEqual(self.transport.requests[1]["generationConfig"]["maxOutputTokens"], 8192)
        actor_config = copy.deepcopy(self.transport.requests[0]["generationConfig"])
        proposer_config = copy.deepcopy(self.transport.requests[1]["generationConfig"])
        actor_config.pop("maxOutputTokens")
        proposer_config.pop("maxOutputTokens")
        actor_config.pop("responseJsonSchema")
        proposer_config.pop("responseJsonSchema")
        self.assertEqual(actor_config, proposer_config)
        self.assertEqual(system.snapshot()["proposer_max_output_tokens"], 8192)
        clone = self.system(proposer_max_output_tokens=4096)
        before = clone.fingerprint()
        with self.assertRaises(ValueError):
            clone.restore(system.snapshot())
        self.assertEqual(clone.fingerprint(), before)
        default = self.System(project="test-project", model="test-model", environment_lineage="database-A",
                              output_dir=self.scratch.name, transport=self.transport)
        self.assertEqual(default.proposer_max_output_tokens, 8192)
        for limit in (True, 0, -1, "8192"):
            with self.subTest(limit=limit), self.assertRaises(ValueError):
                self.system(proposer_max_output_tokens=limit)

    def test_projected_provider_schema_does_not_relax_host_validation(self):
        invalid = []
        extra = candidate()
        extra["cards"][0]["hidden_answer"] = "17"
        invalid.append(extra)
        extra_step = candidate()
        extra_step["cards"][0]["procedure"][0]["untrusted"] = "anything"
        invalid.append(extra_step)
        invalid.append({"cards": candidate()["cards"] * 9})
        for field in ("procedure", "evidence_turns"):
            empty = candidate()
            empty["cards"][0][field] = []
            invalid.append(empty)
        too_many_steps = candidate()
        too_many_steps["cards"][0]["procedure"] *= 13
        invalid.append(too_many_steps)
        for proposal in invalid:
            with self.subTest(proposal=proposal):
                self.transport = SequenceTransport(json.dumps(proposal))
                system = self.system()
                self.learn(system)
                self.assertEqual(system.memory.cards, ())
                self.assertEqual(system.proposal_reports[0]["diagnostic"], "invalid_proposal_schema")
                self.assertEqual(len(self.transport.requests), 2)
                self.assertEqual(len(system.learning_usage_records), 1)

    def test_provider_schema_projection_is_recursive_and_nonmutating(self):
        before = copy.deepcopy(PROPOSAL_SCHEMA)
        projected = provider_proposal_schema()

        def check(value):
            if isinstance(value, dict):
                self.assertTrue(set(value).isdisjoint({"additionalProperties", "maxItems", "minItems"}))
                for item in value.values():
                    check(item)
            elif isinstance(value, list):
                for item in value:
                    check(item)

        check(projected)
        self.assertEqual(projected["required"], ["cards"])
        card = projected["properties"]["cards"]["items"]
        self.assertEqual(card["properties"]["procedure"]["items"]["required"],
                         ["action_ref", "instruction"])
        projected["required"].append("tampered")
        self.assertEqual(PROPOSAL_SCHEMA, before)
        self.assertEqual(provider_proposal_schema()["required"], ["cards"])

    def test_provider_failure_halts_and_retains_unknown_attempt_accounting(self):
        system = self.system()
        self.transport.proposal = RuntimeError("synthetic provider failure")
        with self.assertRaisesRegex(RuntimeError, "synthetic provider failure"):
            self.learn(system)
        self.assertEqual(len(system.learning_events), 1)
        self.assertEqual(system.learning_events[0]["status"], "provider_failure")
        self.assertEqual(len(system.learning_usage_records), 1)
        self.assertIsNone(system.learning_usage_records[0]["input_tokens"])
        self.assertEqual(len(system.consume_usage_events()), 2)
        self.assertGreater(system.learning_seconds, 0)
        self.assertEqual(system.memory.cards, ())

    def test_frozen_roundtrip_has_no_observation_extraction_or_scratch_state(self):
        system = self.system()
        self.learn(system)
        state = json.loads(json.dumps(system.snapshot()))
        clone = self.system()
        clone.restore(state, frozen=True)
        before = clone.fingerprint()
        self.assertEqual(before, system.fingerprint())
        clone.respond(self.query("database aggregate totals heldout", 1))
        clone.observe(self.Observation("Question 2: INCORRECT.\nCorrect answer: 999", instance_complete=True))
        self.assertEqual(clone.fingerprint(), before)
        self.assertEqual(clone.learning_events, [])
        self.assertNotIn("999", json.dumps(clone.snapshot()))
        self.assertNotIn("heldout", json.dumps(clone.snapshot()))
        self.assertEqual(clone.get_run_artifacts()["arm"], "experience")
        self.assertEqual(clone.messages, [])

    def test_resume_uses_unique_source_ids_and_reset_erases_cards(self):
        system = self.system()
        self.learn(system)
        clone = self.system()
        clone.restore(system.snapshot(), frozen=False)
        self.transport.proposal = json.dumps({"cards": []})
        clone.respond(self.query(index=1))
        clone.observe(self.Observation("Question 2: CORRECT!\nYour answer: 17", instance_complete=True))
        refs = [turn["id"] for turn in clone.memory.snapshot()["turns"]]
        self.assertEqual(refs, ["turn-1", "turn-2"])
        clone.reset()
        self.assertEqual(clone.memory.cards, ())
        self.assertEqual(clone.memory.snapshot()["turns"], [])

    def test_checkpoint_config_mismatch_rejected_before_mutation(self):
        system = self.system()
        state = system.snapshot()
        state["model"] = "other-model"
        before = system.fingerprint()
        with self.assertRaises(ValueError):
            system.restore(state)
        self.assertEqual(before, system.fingerprint())


class OrdinaryFeedbackTests(unittest.TestCase):
    def test_only_pinned_ordinary_markers_and_answer_values(self):
        self.assertEqual(database_feedback("completed", {"action": "QUERY", "content": "SELECT 100"}),
                         ("unknown", ()))
        self.assertEqual(database_feedback("Question 2: TIMED OUT — treated as incorrect.\nThe correct answer was: 44", {}),
                         ("failure", ("44",)))


if __name__ == "__main__":
    unittest.main()
