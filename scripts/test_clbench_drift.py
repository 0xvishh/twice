"""Offline derived-drift selector, partition, archive and frozen-run regressions."""
import copy
from contextlib import closing
import importlib.machinery
import importlib.util
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from scripts import clbench_drift as drift
from scripts.test_clbench_vertex import FakeTransport


def synthetic_questions(start, count):
    return [{"question_id": i, "sql": f"SELECT field_{i} FROM table_{i} WHERE n=17"}
            for i in range(start, start+count)]


class PartitionTests(unittest.TestCase):
    def test_seeded_disjoint_learning_panels_and_untouched_reserve(self):
        pre, post = synthetic_questions(1, 30), synthetic_questions(101, 20)
        protected = {str(i) for i in range(1, 16)}
        result = drift.choose_partitions(pre, post, protected, 48017)
        self.assertEqual(result, drift.choose_partitions(pre, post, protected, 48017))
        self.assertEqual({k: len(v) for k, v in result.items()},
                         {"A_learn": 6, "B_learn": 10, "old_retention": 3,
                          "pre_transfer": 3, "post_transfer": 3, "pre_reserve": 3,
                          "post_reserve": 7})
        ids = [q["id"] for partition in result.values() for q in partition]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertFalse(set(ids) & protected)
        training = {q["split_group"] for name, part in result.items()
                    if name.endswith("learn") for q in part}
        panels = [q["split_group"] for name in ("old_retention", "pre_transfer", "post_transfer")
                  for q in result[name]]
        self.assertFalse(set(panels) & training)
        self.assertEqual(len(panels), len(set(panels)))

    def test_return_stage_allocates_before_calls_and_excludes_panel_groups(self):
        result = drift.choose_partitions(synthetic_questions(16, 15),
                                         synthetic_questions(101, 20), set(), 48017, True)
        self.assertEqual(len(result["A_return_learn"]), 2)
        self.assertEqual(len(result["pre_reserve"]), 1)
        training = {q["split_group"] for name, part in result.items()
                    if name.endswith("learn") for q in part}
        self.assertFalse(training & {q["split_group"] for q in result["old_retention"]})

    def test_insufficient_group_diversity_fails_without_reroll(self):
        identical = [{"question_id": i, "sql": "SELECT name FROM items WHERE value=3"}
                     for i in range(1, 31)]
        with self.assertRaisesRegex(ValueError, "solution-group"):
            drift.choose_partitions(identical, synthetic_questions(101, 20), set(), 48017)

    def test_native_id_collision_fails(self):
        with self.assertRaisesRegex(ValueError, "collision"):
            drift.choose_partitions(synthetic_questions(1, 30), synthetic_questions(20, 20), set(), 48017)

    def test_both_failed_and_replacement_manifests_and_reserves_protect_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            files = []
            for index, doc in enumerate((
                {"streams": [{"learn": [{"id": "3"}], "panels": {"same_environment": [{"id": "4"}]}}]},
                {"streams": [{"learn": [{"id": "5"}], "panels": {"same_environment": [{"id": "6"}]}}]},
                {"kind": "twice-derived-drift-v1", "partitions": {"pre_reserve": [{"id": "7"}]}})):
                file = Path(directory)/f"{index}.json"
                file.write_text(json.dumps(doc))
                files.append(file)
            ids, hashes = drift.protected_ids(files)
            self.assertEqual(ids, {"1", "2", "3", "4", "5", "6", "7"})
            self.assertEqual(len(hashes), 3)
            files[0].write_text('{"status":"failed"}')
            with self.assertRaisesRegex(ValueError, "unsupported"):
                drift.protected_ids(files)

    def test_full_declared_trial_set_omits_reserves_and_includes_true_controls(self):
        partitions = drift.choose_partitions(synthetic_questions(16, 15), synthetic_questions(101, 20), set(), 48017)
        plan = {"arms": sorted(drift.ARMS), "partitions": partitions,
                "controls": {"transition_reset": sorted(drift.PERSISTENT)},
                "stages": [{"id": "A", "learn": "A_learn", "checkpoints": [0, 1, 2, 5, 6],
                            "panels": ["old_retention", "pre_transfer"]},
                           {"id": "B", "learn": "B_learn", "checkpoints": [0, 1, 2, 5, 10],
                            "panels": ["old_retention", "post_transfer"]}]}
        trials = drift.expected_trials(plan)
        self.assertEqual(len(trials), 792)
        self.assertEqual(len({x["trial"] for x in trials}), 792)
        reserve = {q["id"] for k in ("pre_reserve", "post_reserve") for q in partitions[k]}
        self.assertFalse(reserve & {x["instance"] for x in trials})
        self.assertEqual(sum(x["branch"] == "memory_removed" for x in trials), 60)
        self.assertTrue(all(x["stage"] == "B" for x in trials if x["branch"] == "transition_reset"))


class FrozenTests(unittest.TestCase):
    def test_behavior_proxies_use_ordinary_query_feedback_and_preserve_literal_case(self):
        trace = {"interactions": [
            {"response": {"action": {"action": "QUERY", "content": sql},
                          "metadata": {"context_injected": index == 0}},
             "observation": {"content": feedback}}
            for index, (sql, feedback) in enumerate((
                ("SELECT 'A';", "Header\nERROR: missing table"),
                ("SELECT 'A'", "normal result"),
                ("SELECT 'a'", "normal result")))]}
        trace["interactions"].append({"response": {"action": {"action": "ANSWER", "content": ""}},
                                     "observation": {"content": "ERROR: answer feedback"}})
        result = drift.behavior_diagnostics(trace)
        self.assertEqual(result["sql_error_query_actions"], 1)
        self.assertEqual(result["repeated_identical_query_actions"], 1)
        self.assertEqual(result["native_actions_with_context"], 1)

    def test_frozen_rejects_state_learning_usage_or_learning_time(self):
        system = types.SimpleNamespace(fingerprint=lambda: "same")
        drift.assert_frozen(system, "same", {"learning": []}, 0)
        for fingerprint, events, seconds in (("other", [], 0), ("same", [{"input_tokens": None}], 0),
                                            ("same", [], .01)):
            with self.assertRaisesRegex(ValueError, "learning"):
                drift.assert_frozen(system, fingerprint, {"learning": events}, seconds)

    def test_raw_partial_unknown_usage_is_retained(self):
        system = types.SimpleNamespace(usage_records=[], bridge_audits=[], learning_seconds=0,
                                       acting_aux_usage_records=[], learning_usage_records=[])
        start = drift.counters(system)
        system.usage_records.append({"input_tokens": 4, "cost_usd": .1})
        system.acting_aux_usage_records.append({"input_tokens": None, "cost_usd": None})
        system.learning_usage_records.append({"input_tokens": 2, "cost_usd": .2})
        system.learning_seconds = 3
        usage, seconds = drift.trial_usage(system, start, 9)
        self.assertEqual(seconds, 3)
        self.assertIsNone(drift.usage_summary(usage["acting"]+usage["retrieval"], 1, 6)["cost_usd"])
        self.assertEqual(usage["learning"], system.learning_usage_records)

    def test_private_archive_byte_identity_and_mutation_detection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root/"code.py"
            source.write_text("VERSION=1\n")
            records = drift.archive_paths(root, [("code", source)])
            self.assertEqual(drift.file_hash(source), drift.file_hash(root/records[0]["archive"]))
            source.write_text("VERSION=2\n")
            self.assertNotEqual(drift.file_hash(source), records[0]["sha256"])

    def test_cached_subprocess_artifacts_and_symlink_redirect_are_rechecked(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            code = root/"bridge.mjs"
            code.write_text("export const version=1\n")
            link = root/"linked.mjs"
            link.symlink_to(code)
            plan = {"source_archive": drift.archive_paths(root, [("node", link)]),
                    "runtime_symlinks": {str(link): str(code.resolve())}}
            cache = {}
            drift.verify_runtime_artifacts(plan, root, cache)
            drift.verify_runtime_artifacts(plan, root, cache)
            code.write_text("export const version=2\n")
            with self.assertRaisesRegex(ValueError, "artifact changed"):
                drift.verify_runtime_artifacts(plan, root, cache)
            code.write_text("export const version=1\n")
            other = root/"other.mjs"
            other.write_text(code.read_text())
            link.unlink()
            link.symlink_to(other)
            with self.assertRaisesRegex(ValueError, "symlink"):
                drift.verify_runtime_artifacts(plan, root, cache)

    def test_unknown_import_and_changed_import_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory)/"unrecorded.py"
            file.write_text("VERSION=1\n")
            module = types.SimpleNamespace(__file__=str(file))
            plan = {"source_archive": [{"path": str(file.resolve()), "sha256": drift.file_hash(file)}]}
            with patch.object(sys, "modules", {"unrecorded": module}):
                drift.verify_imported_code(plan)
                with self.assertRaisesRegex(ValueError, "absent"):
                    drift.verify_imported_code({"source_archive": []})
                file.write_text("VERSION=2\n")
                with self.assertRaisesRegex(ValueError, "absent"):
                    drift.verify_imported_code(plan)


class NativeSelectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Only stub the unrelated optional LiteLLM import; task/runner/grader are real.
        if "litellm" not in sys.modules and importlib.util.find_spec("litellm") is None:
            module = types.ModuleType("litellm")
            module.__spec__ = importlib.machinery.ModuleSpec("litellm", loader=None)
            sys.modules["litellm"] = module
        cls.source = Path("/private/tmp/twice-clbench-source")
        if not cls.source.exists():
            raise unittest.SkipTest("pinned official native fixture required")
        cls.System = drift.actor.make_system_class(cls.source)
        from src.interface import Response
        cls.Response = Response

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def fixture(self, stage, index=0):
        db_name, question_name = drift.ARTIFACTS[stage]
        data = self.source/"data/database_exploration"
        db, questions = data/db_name, data/question_name
        with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as connection:
            schema = drift.schema_hash(connection)
        artifact = {"db_path": str(db), "questions_path": str(questions),
                    "db_sha256": drift.file_hash(db), "questions_sha256": drift.file_hash(questions),
                    "schema_sha256": schema}
        q = json.loads(questions.read_text())[index]
        instance = {"id": str(q["question_id"]), "index": index, "database": stage,
                    "content_sha256": drift.digest(q), "split_group": drift.solution_group(q)}
        return artifact, instance

    def test_post_instance_really_executes_on_drifted_database(self):
        pre, _ = self.fixture("pre")
        post, instance = self.fixture("post")
        task, query = drift.select_native_instance(self.source, post, instance, self.root/"post", notice=True)
        self.addCleanup(task._conn.close)
        self.assertNotEqual(pre["schema_sha256"], drift.schema_hash(task._conn))
        self.assertEqual(post["schema_sha256"], drift.schema_hash(task._conn))
        self.assertEqual(query.instance_id, instance["id"])
        self.assertTrue(query.prompt.startswith(drift.NOTICE))
        result = task.step(self.Response(action=query.response_schema(action="QUERY", content="SELECT 1")))
        self.assertFalse(result.observation.instance_complete)
        self.assertEqual(post["schema_sha256"], drift.schema_hash(task._conn))
        self.assertEqual(drift.file_hash(post["db_path"]), post["db_sha256"])

    def test_schema_mismatch_rejected_before_action(self):
        artifact, instance = self.fixture("post")
        artifact["schema_sha256"] = self.fixture("pre")[0]["schema_sha256"]
        with self.assertRaisesRegex(ValueError, "ID/schema"):
            drift.select_native_instance(self.source, artifact, instance, self.root/"mismatch")

    def test_question_content_and_artifact_mutation_rejected(self):
        artifact, instance = self.fixture("pre")
        instance["content_sha256"] = "changed"
        with self.assertRaisesRegex(ValueError, "frozen instance"):
            drift.select_native_instance(self.source, artifact, instance, self.root/"question")
        artifact["db_sha256"] = "changed"
        with self.assertRaisesRegex(ValueError, "artifact bytes"):
            drift.select_native_instance(self.source, artifact, instance, self.root/"artifact")

    def test_native_budget_is_fifteen_queries_plus_separate_answer(self):
        artifact, instance = self.fixture("pre")
        task, query = drift.select_native_instance(self.source, artifact, instance, self.root/"budget")
        self.addCleanup(task._conn.close)
        for _ in range(15):
            result = task.step(self.Response(action=query.response_schema(action="QUERY", content="SELECT 1")))
            self.assertFalse(result.observation.instance_complete)
        result = task.step(self.Response(action=query.response_schema(action="ANSWER", content="")))
        self.assertTrue(result.observation.instance_complete)
        self.assertEqual(task._question_history[-1]["num_queries"], 15)
        task2, query2 = drift.select_native_instance(self.source, artifact, instance, self.root/"exceeded")
        self.addCleanup(task2._conn.close)
        for _ in range(16):
            result2 = task2.step(self.Response(action=query2.response_schema(action="QUERY", content="SELECT 1")))
        self.assertTrue(result2.observation.instance_complete)
        self.assertFalse(result2.instance_outcome.success)

    def test_native_offline_a_to_b_run_uses_frozen_clones_and_honest_failures(self):
        pre, learn_a = self.fixture("pre", 0)
        _, panel_a = self.fixture("pre", 1)
        post, learn_b = self.fixture("post", 0)
        _, panel_b = self.fixture("post", 1)
        plan = {"plan_sha256": "offline-contract-fixture", "seed": 48017,
                "source_archive": [],
                "arms": ["none", "icl"], "controls": {"transition_reset": ["icl"]},
                "artifacts": {"pre": pre, "post": post},
                "partitions": {"A_learn": [learn_a], "B_learn": [learn_b],
                               "old_retention": [panel_a], "post_transfer": [panel_b]},
                "stages": [{"id": "A", "learn": "A_learn", "checkpoints": [0, 1],
                            "panels": ["old_retention"], "prior_experiences": 0},
                           {"id": "B", "learn": "B_learn", "checkpoints": [0, 1],
                            "panels": ["old_retention", "post_transfer"], "prior_experiences": 1}],
                "inference_scope": "offline native contract only"}
        plan["expected_trials"] = drift.expected_trials(plan)
        (self.root/"manifest.json").write_text(json.dumps(plan))
        transports, systems = [], []
        def factory(source, plan, arm, output):
            transport = FakeTransport('{"action":"ANSWER","content":""}')
            transports.append(transport)
            system = self.System(project="offline-explicit", model="offline-explicit",
                                 environment_lineage="offline-catalog", arm=arm,
                                 output_dir=output, transport=transport)
            systems.append(system)
            return system
        # Source/protection verification is tested separately; native execution is real.
        with patch.object(drift, "verify_plan"), patch.object(drift, "verify_imported_code"):
            drift.run_plan(self.source, self.root, factory=factory)
        records = [json.loads(line) for line in (self.root/"records.jsonl").read_text().splitlines()]
        self.assertEqual(len(records), len(plan["expected_trials"]))
        self.assertTrue(all(record["status"] == "task_failed" for record in records))
        self.assertTrue(all(record["executed_native_actions"] == {"total": 1, "QUERY": 0, "ANSWER": 1}
                            for record in records))
        self.assertTrue(all(record["state_before_sha256"] == record["state_after_sha256"]
                            for record in records if record["phase"] == "eval"))
        self.assertTrue(all(record["learning"]["cost_usd"] == 0 for record in records))
        self.assertEqual(sum(len(t.requests) for t in transports), len(records))
        self.assertTrue((self.root/"completion.json").exists())
        self.assertTrue((self.root/"all-usage.json").exists())
        self.assertTrue(all(not s.frozen or len(s.frozen_messages) <= 6 for s in systems))
        with patch.object(drift, "verify_plan"):
            with self.assertRaisesRegex(ValueError, "already started"):
                drift.run_plan(self.source, self.root, factory=factory)

    def test_provider_failure_halts_and_preserves_unknown_billing_without_grade(self):
        artifact, instance = self.fixture("pre")
        plan = {"plan_sha256": "offline-failure-fixture", "seed": 48017,
                "source_archive": [], "arms": ["none", "icl"],
                "controls": {"transition_reset": ["icl"]}, "artifacts": {"pre": artifact},
                "partitions": {"A_learn": [instance]},
                "stages": [{"id": "A", "learn": "A_learn", "checkpoints": [],
                            "panels": [], "prior_experiences": 0}],
                "inference_scope": "offline failure contract only"}
        plan["expected_trials"] = drift.expected_trials(plan)
        (self.root/"manifest.json").write_text(json.dumps(plan))
        calls = []
        class BrokenTransport:
            def generate(self, body):
                calls.append(True)
                raise TimeoutError("offline timeout")
        def factory(source, plan, arm, output):
            return self.System(project="offline-explicit", model="offline-explicit",
                               environment_lineage="offline-catalog", arm=arm,
                               output_dir=output, transport=BrokenTransport())
        with patch.object(drift, "verify_plan"), patch.object(drift, "verify_imported_code"):
            with self.assertRaises(drift.actor.ProviderRequestError):
                drift.run_plan(self.source, self.root, factory=factory)
        self.assertEqual(len(calls), 1)
        failure = json.loads((self.root/"failure.json").read_text())
        self.assertIsNone(failure["native_reward"])
        self.assertFalse(failure["retry"])
        self.assertEqual(failure["executed_native_actions"]["total"], 0)
        usage = failure["raw_usage"]["acting"]
        self.assertEqual(len(usage), 1)
        self.assertIsNone(usage[0]["cost_usd"])
        self.assertIsNone(usage[0]["input_tokens"])
        self.assertFalse((self.root/"completion.json").exists())
        all_usage = json.loads((self.root/"all-usage.json").read_text())
        self.assertEqual(sum(len(item["acting"]) for item in all_usage.values()), 1)


if __name__ == "__main__":
    unittest.main()
