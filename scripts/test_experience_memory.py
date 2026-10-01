"""Synthetic protocol checks; no model or benchmark calls."""
from __future__ import annotations

import json
import unittest

from experience_memory import ExperienceMemory, MemoryContractError, canonical_json


def card(refs=("turn-a",), **changes):
    value = {
        "id": "candidate", "applicability": "database query aggregate totals",
        "procedure": [{"action_ref": ref, "instruction": "Inspect g1_items and divide cents by 100."}
                      for ref in refs],
        "failure_modes": ["Check null handling before aggregation."],
        "evidence_turns": list(refs),
    }
    value.update(changes)
    return value


def proposer(cards):
    return lambda payload: {"cards": cards, "usage": {"input_tokens": 23, "output_tokens": 7,
                                                     "cost_usd": None}}


class ExperienceMemoryTests(unittest.TestCase):
    def test_later_answer_equal_to_prior_procedure_constant_does_not_break_checkpoint(self):
        memory = self.make_memory(instance_values=("Acme",))
        memory.end_instance(proposer([card()]))
        memory.begin_instance("training-b")
        memory.record_turn("turn-b", "Count database rows", {"action": "ANSWER", "content": "100"},
                           "Correct answer: 100", outcome="success", instance_complete=True,
                           instance_values=("100",))
        memory.end_instance(proposer([]))
        state = memory.snapshot()
        restored = ExperienceMemory.restore(state, frozen=True)
        self.assertEqual(restored.fingerprint(), memory.fingerprint())
        self.assertIn("100", restored.context("database aggregate totals"))

    def make_memory(self, outcome="success", instance_values=()):
        memory = ExperienceMemory("database-family")
        memory.begin_instance("training-a")
        memory.record_turn("turn-a", "Query aggregate totals for account Acme.",
                           {"query": "SELECT sum(cents)/100 FROM g1_items WHERE account='Acme'"},
                           "Correct: observed task accepted the query.", outcome=outcome,
                           instance_complete=True, instance_values=instance_values)
        return memory

    def test_observed_schema_and_unit_constants_allowed(self):
        memory = self.make_memory(instance_values=("Acme",))
        report = memory.end_instance(proposer([card()]))
        self.assertEqual(report.accepted_card_ids, ["candidate"])
        self.assertEqual(report.usage["input_tokens"], 23)
        self.assertEqual(report.proposer_calls, 1)
        self.assertIsNone(report.model_calls)
        context = memory.context("database aggregate totals")
        self.assertIn("g1_items", context)
        self.assertIn("100", context)
        self.assertIn("observational candidate", context)
        self.assertNotIn("Acme", context)

    def test_unknown_completion_never_success_or_extraction(self):
        memory = self.make_memory(outcome="unknown")
        calls = []
        report = memory.end_instance(lambda payload: calls.append(payload))
        self.assertEqual(calls, [])
        self.assertEqual(report.model_calls, 0)
        self.assertEqual(memory.cards, ())
        self.assertEqual(memory.snapshot()["turns"][0]["outcome"], "unknown")

    def test_failure_experience_can_propose_observational_candidate(self):
        memory = self.make_memory(outcome="failure")
        report = memory.end_instance(proposer([card()]))
        self.assertEqual(report.accepted_card_ids, ["candidate"])
        self.assertEqual(memory.cards[0].label, "observational-candidate")

    def test_missing_or_future_source_rejected(self):
        memory = self.make_memory()
        report = memory.end_instance(proposer([card(refs=("future-turn",))]))
        self.assertEqual(report.accepted_card_ids, [])
        self.assertIn("missing evidence", report.rejected[0]["reason"])

    def test_action_order_preserved_and_reference_must_be_evidence(self):
        memory = ExperienceMemory("database-family")
        memory.begin_instance("training-a")
        memory.record_turn("turn-a", "inspect schema", {"action": "inspect"}, "schema visible",
                           instance_values=())
        memory.record_turn("turn-b", "aggregate values", {"action": "aggregate"}, "correct",
                           outcome="success", instance_complete=True, instance_values=())
        report = memory.end_instance(proposer([card(refs=("turn-b", "turn-a"))]))
        self.assertIn("strict observed order", report.rejected[0]["reason"])

    def test_host_instance_literal_rejected_and_unknown_classification_closed(self):
        memory = self.make_memory(instance_values=("Acme",))
        report = memory.end_instance(proposer([card(applicability="database query for Acme")]))
        self.assertIn("instance-specific", report.rejected[0]["reason"])
        unclassified = self.make_memory(instance_values=None)
        report = unclassified.end_instance(proposer([card()]))
        self.assertIn("not classified", report.rejected[0]["reason"])

    def test_instance_values_must_be_observed_ordinary_literals(self):
        with self.assertRaisesRegex(MemoryContractError, "absent from ordinary"):
            self.make_memory(instance_values=("future heldout answer",))

    def test_proposer_receives_only_training_history_and_cannot_mutate_it(self):
        memory = self.make_memory()
        captured = []
        def callback(payload):
            captured.append(json.loads(canonical_json(payload)))
            payload["training_turns"][0]["prompt"] = "mutated"
            return {"cards": [card()], "usage": None}
        memory.end_instance(callback)
        self.assertNotIn("next_query", captured[0])
        self.assertNotIn("evaluation", captured[0])
        self.assertEqual(captured[0]["training_turns"][0]["instance_id"], "training-a")
        self.assertNotEqual(memory.snapshot()["turns"][0]["prompt"], "mutated")

    def test_frozen_retrieval_preserves_fingerprint_and_rejects_all_mutation(self):
        memory = self.make_memory()
        memory.end_instance(proposer([card()]))
        frozen = ExperienceMemory.restore(memory.snapshot(), frozen=True)
        fingerprint = frozen.fingerprint()
        frozen.context("unseen database query aggregate")
        self.assertEqual(frozen.fingerprint(), fingerprint)
        for action in (
            lambda: frozen.begin_instance("heldout"),
            lambda: frozen.record_turn("heldout", "future", {}, "feedback"),
            lambda: frozen.end_instance(proposer([])),
            lambda: frozen.refute("candidate", "turn-a", "Correct"),
        ):
            with self.assertRaisesRegex(MemoryContractError, "frozen"):
                action()

    def test_snapshot_roundtrip_resume_and_source_traceability(self):
        memory = self.make_memory()
        memory.end_instance(proposer([card()]))
        snapshot = json.loads(canonical_json(memory.snapshot()))
        resumed = ExperienceMemory.restore(snapshot, frozen=False)
        self.assertEqual(resumed.fingerprint(), memory.fingerprint())
        self.assertEqual(resumed.cards[0].evidence_turns, ("turn-a",))
        self.assertEqual(resumed.cards[0].procedure[0].action_ref, "turn-a")
        resumed.begin_instance("training-b")
        resumed.record_turn("turn-b", "new query", {}, "Rule now rejects this aggregation.",
                            outcome="failure", instance_complete=True, instance_values=())
        resumed.end_instance()
        resumed.refute("candidate", "turn-b", "Rule now rejects this aggregation.")
        self.assertEqual(resumed.context("database aggregate query"), "")
        again = ExperienceMemory.restore(json.loads(canonical_json(resumed.snapshot())))
        self.assertEqual(again.fingerprint(), resumed.fingerprint())

    def test_hidden_grader_cannot_supply_training_outcome(self):
        memory = ExperienceMemory("database-family")
        memory.begin_instance("train-a")
        with self.assertRaisesRegex(MemoryContractError, "hidden/evaluation"):
            memory.record_turn("turn-a", "prompt", {}, "hidden judge", outcome="success",
                               outcome_source="hidden-judge")

    def test_refute_requires_later_ordinary_failure_and_actual_quote(self):
        memory = self.make_memory()
        memory.end_instance(proposer([card()]))
        with self.assertRaisesRegex(MemoryContractError, "ordinary-feedback failure"):
            memory.refute("candidate", "turn-a", "Correct")
        memory.begin_instance("train-b")
        memory.record_turn("turn-b", "new query", {}, "schema changed", outcome="failure",
                           instance_complete=True, instance_values=())
        memory.end_instance()
        with self.assertRaisesRegex(MemoryContractError, "actual ordinary feedback"):
            memory.refute("candidate", "turn-b", "invented hidden judge finding")

    def test_snapshot_rejects_open_instance_and_context_caps_full_cards(self):
        memory = self.make_memory()
        with self.assertRaisesRegex(MemoryContractError, "completed instance"):
            memory.snapshot()
        memory.end_instance(proposer([card()]))
        state = memory.snapshot()
        state["context_chars"] = 128
        frozen = ExperienceMemory.restore(state)
        self.assertEqual(frozen.context("database query aggregate totals"), "")


if __name__ == "__main__":
    unittest.main()
