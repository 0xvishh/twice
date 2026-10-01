"""Offline native SkillLearnBench admission and privileged-input exclusion tests."""
import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scripts import skilllearn_transfer as bridge

SOURCE = Path("/private/tmp/twice-skilllearnbench-source")


class NativeAdmissionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not SOURCE.exists():
            raise unittest.SkipTest("pinned official source required")
        cls.source = bridge.verify_source(SOURCE)
        cls.tasks = bridge.inventory(cls.source)

    def test_full_native_admission_is_twenty_training_plus_eighty_evaluation(self):
        self.assertEqual(len(self.tasks), 20)
        self.assertEqual(sum(len(task["instances"]) for task in self.tasks), 100)
        training = {task["training"] for task in self.tasks}
        evaluation = {item for task in self.tasks for item in task["evaluation"]}
        self.assertEqual(len(training), 20)
        self.assertEqual(len(evaluation), 80)
        self.assertFalse(training & evaluation)
        self.assertTrue(all(task["training"].endswith("-1") for task in self.tasks))
        self.assertTrue(all(instance["admitted"] for task in self.tasks for instance in task["instances"]))

    def test_actual_native_registry_has_codex_but_no_vertex_adc_agent(self):
        registry = bridge.agent_registry(self.source)
        self.assertEqual(registry["codex"]["env"], ["OPENAI_API_KEY"])
        self.assertEqual(registry["gemini-code"]["env"], ["GEMINI_API_KEY"])
        self.assertNotIn("vertex", registry)

    def test_native_job_format_excludes_training_and_preserves_all_tasks_and_repeats(self):
        jobs = bridge.native_job_config(self.tasks, ["no_skill", "registered_candidate"], 2)
        self.assertEqual(len(jobs), 80)
        self.assertTrue(all(job["repeats"] == 2 for job in jobs))
        self.assertEqual({job["task"].split("/")[0] for job in jobs}, {task["id"] for task in self.tasks})
        self.assertFalse({job["task"] for job in jobs} & {task["training"] for task in self.tasks})

    def test_native_schema_failure_remains_admitted(self):
        # An inventory metadata failure is not grounds to remove a scored family.
        document = copy.deepcopy(self.tasks)
        document[0]["instances"][1]["source_contract_ready"] = False
        jobs = bridge.native_job_config(document, ["no_skill"], 1)
        self.assertIn(document[0]["instances"][1]["id"], {job["task"] for job in jobs})

    def test_actual_native_training_bundle_excludes_verifier_and_oracle_and_future_instances(self):
        task = next(item for item in self.tasks if item["id"] == "financial-analysis")
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory)
            records = bridge.stage_training(self.source, task, destination)
            files = {entry["path"] for entry in records}
            self.assertTrue(files)
            self.assertIn("financial-analysis/instruction.md", files)
            self.assertTrue(all(not path.startswith("financial-analysis/tests/") for path in files))
            self.assertTrue(all("/skills/" not in path for path in files))
            self.assertTrue(all(not path.endswith("task.toml") for path in files))
            self.assertTrue(all("financial-analysis-2" not in path for path in files))
            self.assertEqual((destination/"financial-analysis/instruction.md").read_bytes(),
                             (self.source/"tasks"/task["training"]/"instruction.md").read_bytes())
            self.assertEqual(list((destination/"financial-analysis/environment/skills").iterdir()), [])

    def test_source_pin_is_checked_before_inventory(self):
        report = bridge.readiness(self.source)
        self.assertEqual(report["upstream_commit"], bridge.COMMIT)
        self.assertFalse(report["paid_execution_ready"])
        self.assertTrue(report["native_verifier_files_mounted_before_actor"])
        self.assertEqual(report["paid_calls"], 0)


class InputBoundaryTests(unittest.TestCase):
    def test_external_symlink_rejected_before_bundle_copy(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root/"source"
            source.mkdir()
            secret = root/"not-a-task-input"
            secret.write_text("not copied")
            (source/"linked-input").symlink_to(secret)
            with self.assertRaisesRegex(ValueError, "symlink"):
                bridge.safe_copy_tree(source, root/"destination")
            self.assertFalse((root/"destination").exists())

    def test_ordinary_project_tests_remain_available_but_oracle_skills_do_not(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root/"source"
            (source/"project/tests").mkdir(parents=True)
            (source/"project/tests/test_public.py").write_text("assert True\n")
            (source/"skills/oracle").mkdir(parents=True)
            (source/"skills/oracle/SKILL.md").write_text("private grader reference")
            bridge.safe_copy_tree(source, root/"destination")
            self.assertTrue((root/"destination/project/tests/test_public.py").exists())
            self.assertFalse((root/"destination/skills").exists())

    def test_duplicate_configs_and_nonpositive_or_boolean_repeats_rejected(self):
        for configs, repeats in (([], 1), (["none", "none"], 1), (["none"], 0), (["none"], True)):
            with self.assertRaises(ValueError):
                bridge.native_job_config([], configs, repeats)

    def test_run_fails_closed_without_reading_auth_or_starting_docker(self):
        with patch("sys.argv", ["skilllearn_transfer.py", "run", "--upstream", str(SOURCE)]), \
                patch.object(bridge.subprocess, "run", side_effect=AssertionError("no subprocess allowed")):
            with self.assertRaisesRegex(RuntimeError, "execution refused"):
                bridge.main()


if __name__ == "__main__":
    unittest.main()
