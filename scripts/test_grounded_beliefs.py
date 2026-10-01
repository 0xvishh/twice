import copy
import unittest

from grounded_beliefs import BeliefContractError, GroundedBeliefs


def update(identity="schema", *, kind="world_model", turn="t1", quote="tool reports catalog v1", field="observation", operation="upsert"):
    return {"operation": operation, "id": identity, "kind": kind,
            "applicability": "catalog metadata exploration",
            "text": "The observed catalog currently exposes version v1; recheck after a change.",
            "evidence": [{"turn_id": turn, "field": field, "quote": quote}],
            "steps": []}


class BeliefsTest(unittest.TestCase):
    def episode(self, memory, identity="one", turn="t1", observation="tool reports catalog v1"):
        memory.begin(identity)
        memory.observe(turn, "Inspect catalog metadata", {"tool": "inspect"}, observation, complete=True)

    def test_unknown_outcome_observation_learns_hypothesis_without_success(self):
        m = GroundedBeliefs("catalog")
        self.episode(m)
        payload = m.payload()
        self.assertNotIn("reward", str(payload))
        self.assertNotIn("outcome", str(payload))
        self.assertEqual(payload["current_turns"][0]["action_source_text"], '{"tool":"inspect"}')
        report = m.finish({"updates": [update()]})
        self.assertEqual(len(report["accepted"]), 1)
        self.assertEqual(m.entries["schema"]["label"], "source-linked-hypothesis")
        result = m.retrieve("catalog metadata")
        self.assertEqual(result["delivered_ids"], ["schema"])
        self.assertIn("does not verify", result["context"])

    def test_fabricated_future_and_privileged_sources_rejected(self):
        for changes in ({"quote": "population score is perfect"}, {"turn": "future"},
                        {"field": "hidden_reward"}, {"quote": ""}):
            with self.subTest(changes=changes):
                m = GroundedBeliefs("catalog")
                self.episode(m)
                report = m.finish({"updates": [update(**changes)]})
                self.assertEqual(len(report["rejected"]), 1)
                self.assertFalse(m.entries)

    def test_unknown_feedback_updates_and_retires_preserving_history(self):
        m = GroundedBeliefs("catalog")
        self.episode(m)
        m.finish({"updates": [update()]})
        self.episode(m, "two", "t2", "tool reports catalog v2")
        second = update(turn="t2", quote="tool reports catalog v2")
        second["text"] = "Observed catalog now reports v2. Prior v1 information may be stale."
        m.finish({"updates": [second]})
        self.assertEqual(m.entries["schema"]["supersedes_revision"], 0)
        self.assertIn("v1", m.revisions[0]["text"])
        self.episode(m, "three", "t3", "catalog metadata unreliable")
        retired = update(turn="t3", quote="catalog metadata unreliable", operation="retire")
        report = m.finish({"updates": [retired]})
        self.assertEqual(len(report["accepted"]), 1)
        self.assertEqual(m.retrieve("catalog")["context"], "")
        self.assertEqual(len(m.revisions), 3)

    def test_update_requires_current_evidence_and_no_automatic_eviction(self):
        m = GroundedBeliefs("catalog", max_entries=1)
        self.episode(m)
        m.finish({"updates": [update()]})
        self.episode(m, "two", "t2")
        report = m.finish({"updates": [update(), update("other", turn="t2")]})
        self.assertEqual(len(report["rejected"]), 2)
        self.assertEqual(list(m.entries), ["schema"])

    def test_procedure_order_and_executed_step_references(self):
        m = GroundedBeliefs("catalog")
        m.begin("one")
        m.observe("t1", "Inspect catalog", {"tool": "inspect"}, "tool reports catalog v1")
        m.observe("t2", "Use catalog", {"tool": "query"}, "query returned data", complete=True)
        p = update(kind="procedure")
        p["evidence"].append({"turn_id": "t2", "field": "observation", "quote": "query returned data"})
        p["steps"] = [{"action_ref": "t2", "instruction": "Query after inspecting"},
                      {"action_ref": "t1", "instruction": "Inspect the catalog"}]
        report = m.finish({"updates": [p]})
        self.assertEqual(len(report["rejected"]), 1)
        self.assertFalse(m.entries)

    def test_proposer_can_quote_exact_visible_action_source(self):
        m = GroundedBeliefs("catalog")
        self.episode(m)
        source = m.payload()["current_turns"][0]["action_source_text"]
        p = update(kind="procedure", field="action", quote=source)
        p["steps"] = [{"action_ref": "t1", "instruction": "Inspect before querying"}]
        report = m.finish({"updates": [p]})
        self.assertEqual(len(report["accepted"]), 1)

    def test_exact_frozen_checkpoint_and_negative_chronology_controls(self):
        m = GroundedBeliefs("catalog")
        self.episode(m)
        m.finish({"updates": [update()]})
        checkpoint = m.snapshot()
        clone = GroundedBeliefs("catalog")
        clone.restore(checkpoint)
        before = clone.fingerprint()
        clone.retrieve("catalog")
        self.assertEqual(clone.fingerprint(), before)
        with self.assertRaises(BeliefContractError):
            clone.begin("two")
        forged = copy.deepcopy(checkpoint)
        forged["entries"]["schema"]["label"] = "verified-success"
        with self.assertRaises(BeliefContractError):
            GroundedBeliefs("catalog").restore(forged)
        forged = copy.deepcopy(checkpoint)
        forged["revisions"][0]["created_through_ordinal"] = 10
        with self.assertRaises(BeliefContractError):
            GroundedBeliefs("catalog").restore(forged)
        with self.assertRaises(BeliefContractError):
            GroundedBeliefs("different-catalog").restore(checkpoint)

    def test_context_is_bounded_and_irrelevant_queries_receive_no_advice(self):
        m = GroundedBeliefs("catalog", context_chars=256)
        self.episode(m)
        m.finish({"updates": [update()]})
        self.assertLessEqual(len(m.retrieve("catalog")["context"]), 256)
        self.assertEqual(m.retrieve("unrelated weather")["context"], "")

    def test_non_json_actions_and_partial_episode_checkpoints_refused(self):
        m = GroundedBeliefs("catalog")
        m.begin("one")
        with self.assertRaises(ValueError):
            m.observe("invalid", "prompt", {"score": float("nan")}, "observation")
        m.observe("t1", "prompt", {}, "ordinary observation")
        with self.assertRaises(BeliefContractError):
            m.payload()
        with self.assertRaises(BeliefContractError):
            m.snapshot()


if __name__ == "__main__":
    unittest.main()
