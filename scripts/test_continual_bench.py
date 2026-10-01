"""Methodological regression tests. Data here is synthetic; not a product result."""

import copy
from pathlib import Path
import tempfile
import unittest

from continual_bench import (InvalidExperiment, METRICS, analyze, digest, expected_keys,
                            savings, validate_manifest, validate_records, write_report)


def fixture():
    m = {"version": 1, "track": "derived", "title": "TEST DATA ONLY", "model": "mock",
         "harness_revision": "test", "dataset_revision": "test", "inference_scope": "synthetic unit fixture",
         "protocol_sha256": digest("protocol"), "actor_config_sha256": digest("actor"),
         "budget_usd": 5, "checkpoints": [0, 1], "repeats": 1, "baseline": "none",
         "arms": [{"id": a, "implementation": "test fake", "persistent": a != "none", "config_sha256": digest(a)} for a in ("none", "twice")],
         "streams": [{"id": str(i), "cluster": str(i), "environment": str(i), "family": "test", "order": 0,
                      "learn": [{"id": f"train{i}", "content_sha256": digest(f"train{i}"), "split_group": f"train{i}"}],
                      "panels": {"same_family": [{"id": f"test{i}", "content_sha256": digest(f"test{i}"), "split_group": f"test{i}"}]}} for i in range(2)]}
    m["manifest_sha256"] = digest(m)
    records = []
    for key in sorted(expected_keys(m)):
        arm, stream, phase, k, panel, instance, repeat = key
        usage = {metric: 0 for metric in METRICS}
        usage.update(cost_usd=.1, tool_calls=2 if arm == "none" else 1, input_tokens=100)
        records.append({"arm": arm, "stream": stream, "cluster": stream, "phase": phase, "exposures": k,
                        "panel": panel, "instance": instance, "repeat": repeat,
                        "manifest_sha256": m["manifest_sha256"], "actor_config_sha256": m["actor_config_sha256"],
                        "arm_config_sha256": digest(arm), "dataset_revision": "test", "status": "ok",
                        "reward": 1., "success": True, "measurement": "observed", "acting": usage,
                        "learning": {metric: 0 for metric in METRICS},
                        "state_before_sha256": digest([arm, stream, k]), "state_after_sha256": digest([arm, stream, k])})
    return m, records


class MethodTests(unittest.TestCase):
    def test_report_tokens_do_not_double_count_cache_or_depend_on_unknown_cache_write(self):
        m, rs = fixture()
        for r in rs:
            r["acting"].update(input_tokens=100, output_tokens=20, cache_read_tokens=40, cache_write_tokens=None)
        with tempfile.TemporaryDirectory() as tmp:
            write_report(analyze(m, rs, 100), Path(tmp))
            table = (Path(tmp) / "report.md").read_text()
            self.assertIn("| 120 |", table)
            self.assertNotIn("| 160 |", table)

    def test_learning_overhead_can_reverse_evaluation_only_savings(self):
        m, rs = fixture()
        for r in rs:
            if r["arm"] == "twice" and r["phase"] == "eval":
                r["acting"]["cost_usd"] = .05
            if r["arm"] == "twice" and r["phase"] == "learn":
                r["learning"]["cost_usd"] = .5
        result = analyze(m, rs, 100)
        evaluation = next(x for x in result["paired_effects"] if x["exposures"] == 1)
        workload = next(x for x in result["paired_all_in_effects"] if x["exposures"] == 1)
        self.assertEqual(evaluation["effects"]["cost_usd_savings_pct"]["estimate"], 50)
        self.assertLess(workload["effects"]["matched_workload_cost_savings_pct"]["estimate"], 0)
        self.assertAlmostEqual(workload["effects"]["matched_workload_net_cost_savings_usd"]["estimate"], -.9)

    def test_explicit_uncapped_authorization(self):
        m, rs = fixture()
        m["budget_usd"] = None
        m["manifest_sha256"] = digest({k: v for k, v in m.items() if k != "manifest_sha256"})
        for r in rs:
            r["manifest_sha256"] = m["manifest_sha256"]
        self.assertTrue(validate_records(m, rs)["cost_complete"])

    def test_complete_and_paired(self):
        m, rs = fixture()
        result = analyze(m, rs, 100)
        e = result["paired_effects"][0]["effects"]
        self.assertEqual(e["reward_gain"]["estimate"], 0)
        self.assertEqual(e["tool_calls_savings_pct"]["estimate"], 50)
        self.assertEqual(e["tool_calls_savings_pct"]["ci95"], [50, 50])

    def test_training_episode_does_not_become_evaluation(self):
        m, rs = fixture()
        m["streams"][0]["panels"]["same_family"][0]["content_sha256"] = m["streams"][0]["learn"][0]["content_sha256"]
        with self.assertRaisesRegex(InvalidExperiment, "leakage"):
            validate_manifest(m, frozen=False)

    def test_same_solution_group_is_leakage(self):
        m, _ = fixture()
        m["streams"][1]["panels"]["same_family"][0]["split_group"] = "train0"
        with self.assertRaisesRegex(InvalidExperiment, "leakage"):
            validate_manifest(m, frozen=False)

    def test_snapshot_mutation_rejected(self):
        m, rs = fixture()
        next(r for r in rs if r["phase"] == "eval")["state_after_sha256"] = digest("changed")
        with self.assertRaisesRegex(InvalidExperiment, "state changed"):
            validate_records(m, rs)

    def test_missing_arm_rejected(self):
        m, rs = fixture()
        with self.assertRaisesRegex(InvalidExperiment, "incomplete"):
            analyze(m, [r for r in rs if r["arm"] == "twice"], 100)

    def test_failures_cost_included(self):
        m, rs = fixture()
        r = next(r for r in rs if r["phase"] == "eval" and r["arm"] == "twice" and r["exposures"] == 0)
        r.update(status="task_failed", success=False, reward=0)
        result = analyze(m, rs, 100)
        row = next(x for x in result["summary"] if x["arm"] == "twice" and x["exposures"] == 0)
        self.assertEqual(row["cost_per_success"], .2)
        self.assertEqual(row["success"], .5)

    def test_missing_cost_not_zero(self):
        m, rs = fixture()
        rs[0]["acting"]["cost_usd"] = None
        result = analyze(m, rs, 100)
        self.assertFalse(result["audit"]["cost_complete"])
        self.assertTrue(any("Missing cost" in w for w in result["warnings"]))

    def test_orders_same_environment_not_independent_clusters(self):
        m, _ = fixture()
        m["streams"][1]["environment"] = "0"
        with self.assertRaisesRegex(InvalidExperiment, "same environment"):
            validate_manifest(m, frozen=False)

    def test_provider_error_cannot_turn_into_failed_task(self):
        m, rs = fixture()
        rs[0]["status"] = "infra_error"
        with self.assertRaisesRegex(InvalidExperiment, "infrastructure"):
            validate_records(m, rs)
        self.assertEqual(validate_records(m, rs, complete=False)["trials"], len(rs))

    def test_modified_manifest_rejected(self):
        m, rs = fixture()
        m["model"] = "different"
        with self.assertRaisesRegex(InvalidExperiment, "changed"):
            validate_records(m, rs)

    def test_zero_denominator_undefined(self):
        self.assertIsNone(savings(0, 0))

    def test_evaluation_learning_rejected(self):
        m, rs = fixture()
        next(r for r in rs if r["phase"] == "eval")["learning"]["tool_calls"] = 1
        with self.assertRaisesRegex(InvalidExperiment, "no learning"):
            validate_records(m, rs)


if __name__ == "__main__":
    unittest.main()
