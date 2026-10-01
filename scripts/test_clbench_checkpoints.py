"""Planning/accounting checks; synthetic data is not benchmark evidence."""
import argparse
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import clbench_checkpoints as pilot
from continual_bench import expected_keys, validate_manifest


class PlanningTests(unittest.TestCase):
    def test_deterministic_disjoint_splits_before_any_generation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = root / "data/database_exploration"
            data.mkdir(parents=True)
            (data / "products.db").write_bytes(b"SYNTHETIC TEST ONLY")
            questions = [{"question_id": i+1, "question": f"test{i}",
                          "sql": f"SELECT COUNT(*) FROM synthetic_table_{i}", "answer": 1}
                         for i in range(30)]
            # Near-duplicate solution in candidate panel is excluded before scores.
            questions[12]["sql"] = questions[2]["sql"]
            (data / "questions.json").write_text(json.dumps(questions))
            args = argparse.Namespace(project="test-project", model="test-model",
                                      bridge_command=None, panel_size=3, arms="none,icl")
            outputs = [root / "a", root / "b"]
            with patch.object(pilot, "DB_SHA256", pilot.file_hash(data / "products.db")):
                for output in outputs:
                    output.mkdir()
                    pilot.create_plan(args, root, output)
            plans = [json.loads((output / "manifest.json").read_text()) for output in outputs]
            self.assertEqual(plans[0], plans[1])
            validate_manifest(plans[0])
            stream = plans[0]["streams"][0]
            self.assertEqual([x["index"] for x in stream["learn"]], list(range(2, 12)))
            self.assertEqual([x["index"] for x in stream["panels"]["same_environment"]], [13, 14, 15])
            self.assertEqual(len(expected_keys(plans[0])), 50)
            self.assertEqual(pilot.file_hash(outputs[0] / "protocol.md"), plans[0]["protocol_sha256"])
            for name, sha in plans[0]["source_hashes"].items():
                self.assertEqual(pilot.file_hash(outputs[0] / "source-frozen" / name), sha)

    def test_invalid_arms_fail_before_dataset_or_provider_access(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for arms in ("none,none", "none,fake_mem0", "none,mem0_fact"):
                args = argparse.Namespace(arms=arms, mem0_config=None)
                with self.assertRaises(ValueError):
                    pilot.create_plan(args, root / "nonexistent-source", root)

    def test_missing_usage_remains_unknown(self):
        result = pilot.usage_summary([{"input_tokens": 10}], 1, 2)
        self.assertEqual(result["input_tokens"], 10)
        self.assertIsNone(result["output_tokens"])
        self.assertIsNone(result["cost_usd"])
        self.assertEqual(result["model_calls"], 1)

    def test_zero_extraction_is_explicit_zero(self):
        result = pilot.usage_summary([], 0, 0)
        self.assertTrue(all(value == 0 for value in result.values()))


if __name__ == "__main__":
    unittest.main()
