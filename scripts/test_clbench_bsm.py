"""Unpaid native selector/scorer, unknown-feedback and frozen-checkpoint regressions."""
import copy
from dataclasses import asdict
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from scripts import clbench_bsm as bsm

SOURCE = Path("/private/tmp/twice-clbench-source")


class Transport:
    def __init__(self):
        self.requests = []

    def generate(self, body):
        self.requests.append(copy.deepcopy(body))
        try:
            data = json.loads(body["contents"][0]["parts"][0]["text"])
        except ValueError:
            data = None
        if data is not None and "ordinary_trajectory" in data:
            reply = {"notes":"Spectrum reports were acknowledged; correctness remains unknown."}
        elif data is not None and "current_turns" in data:
            turn = data["current_turns"][-1]
            reply = {"updates":[{"operation":"upsert","id":"spectrum",
                "kind":"caution","applicability":"spectrum report",
                "text":"The report was recorded; this does not establish correctness.","steps":[],
                "evidence":[{"turn_id":turn["id"],"field":"observation", "quote":"recorded"}]}]}
        else:
            reply = {"transmitters":[]}
        return {"candidates":[{"content":{"parts":[{"text":json.dumps(reply)}]}}],
                "usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":10,
                                 "thoughtsTokenCount":20,"totalTokenCount":130}}


@unittest.skipUnless(SOURCE.exists(),"pinned native source required")
class NativeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Stub the optional metering import only; use real upstream task/interface.
        if importlib.util.find_spec("litellm") is None:
            sys.modules["litellm"] = types.ModuleType("litellm")
        cls.items, cls.corpus = bsm.identities(SOURCE)
        cls.parts = bsm.choose_partitions(cls.items,set())

    def test_fixed_disjoint_first_stage_indices_no_rerolls(self):
        self.assertEqual(len(self.items),90)
        self.assertEqual([sum(i["stage"]==s for i in self.items) for s in range(3)],[30,30,30])
        self.assertEqual({k:[x["index"] for x in p] for k,p in self.parts.items()},
            {"learn":list(range(1,11)),"frozen_panel":[11,12,13],"final_reserve":[14,15,16]})
        used = [x["id"] for part in self.parts.values() for x in part]
        self.assertEqual(len(used),len(set(used)))
        with self.assertRaisesRegex(ValueError,"no replacement"):
            bsm.choose_partitions(self.items,{self.items[2]["id"]})

    def test_all_stage_native_target_and_exact_canonical_selector(self):
        for index in (11,31,61):
            task, query = bsm.select_native_instance(SOURCE,self.items[index],self.corpus)
            self.assertEqual(query.instance_index,index)
            self.assertEqual(task._current_stage_index,index//30)
            self.assertEqual(len(task.instances),1)
            self.assertEqual(bsm.digest([asdict(x) for x in task._get_all_latent_channel_defs()]),
                             self.corpus["latent_union_sha256"])
            self.assertEqual(query.response_schema.__name__,"ScanReport")

    def test_selector_rejects_wrong_identity_or_corpus_hash(self):
        item = dict(self.items[11],stage=1)
        with self.assertRaisesRegex(ValueError,"mismatch"):
            bsm.select_native_instance(SOURCE,item,self.corpus)
        with self.assertRaisesRegex(ValueError,"corpus changed"):
            bsm.select_native_instance(SOURCE,self.items[11],dict(self.corpus,sha256="bad"))

    def test_native_blank_report_grade_unchanged_and_feedback_is_not_grade(self):
        from src.interface import Response
        from src.tasks.blind_spectrum_monitoring.task import ScanReport, _score_report
        task, query = bsm.select_native_instance(SOURCE,self.items[11],self.corpus)
        expected = _score_report(ScanReport(transmitters=[]), task._get_all_latent_channel_defs(),
                                 task.W,task.G,task.band_width)
        step = task.step(Response(action=ScanReport(transmitters=[])))
        result = task.evaluate()
        self.assertEqual(result.instance_outcomes[0].reward,expected["score"])
        self.assertEqual(result.instance_outcomes[0].success,expected["score"]>=.5)
        self.assertTrue(step.observation.instance_complete)
        self.assertTrue(step.done)
        self.assertIsNone(step.next_query)
        self.assertNotIn(str(expected["score"]),step.observation.content)
        self.assertNotIn("correct",step.observation.content.lower())

    def test_full_interleaving_and_real_memory_removed_endpoint_control(self):
        plan={"arms":sorted(bsm.ARMS),"seed":93531,"partitions":self.parts}
        expected=bsm.expected_trials(plan)
        self.assertEqual(len(expected),165)
        self.assertEqual(expected,bsm.expected_trials(plan))
        self.assertEqual(sum(x["branch"]=="memory_removed" for x in expected),15)
        self.assertTrue(all(x["exposures"]==10 and x["arm"]!="none" for x in expected
                            if x["branch"]=="memory_removed"))
        self.assertFalse({x["instance"]["id"] for x in expected}&
                         {x["id"] for x in self.parts["final_reserve"]})

    def test_native_training_notes_beliefs_and_frozen_clones(self):
        from clbench_notes import make_notes_system_class
        from clbench_beliefs import make_beliefs_system_class
        from src.interface import run_task
        factories={"none":bsm.actor.make_system_class,"icl":bsm.actor.make_system_class,
                   "notes":make_notes_system_class,"beliefs":make_beliefs_system_class}
        with tempfile.TemporaryDirectory() as root:
            for arm,factory in factories.items():
                with self.subTest(arm=arm):
                    transport=Transport()
                    config=dict(project="TEST_ONLY",model="TEST_ONLY",environment_lineage="TEST_ONLY_BSM",
                                output_dir=str(Path(root)/arm),transport=transport,max_output_tokens=8192)
                    if arm in {"none","icl"}:
                        config["arm"]=arm
                    cls=factory(SOURCE)
                    system=cls(**config)
                    system.reset()
                    task,query=bsm.select_native_instance(SOURCE,self.items[1],self.corpus)
                    query.metadata["PRIVATE_EVALUATOR_MARKER"]="DO_NOT_PASS"
                    run_task(task,system,reset_system=False,show_progress=False,phase="learn",initial_query=query)
                    if arm in {"notes","beliefs"}:
                        self.assertEqual(len(system.learning_usage_records),1)
                        self.assertEqual(system.learning_usage_records[0]["output_tokens"],30)
                        writer=transport.requests[-1]
                        self.assertNotIn("DO_NOT_PASS",json.dumps(writer))
                        self.assertNotIn("instance_outcome",json.dumps(writer))
                        if arm=="beliefs":
                            self.assertEqual(len(system.beliefs.entries),1)
                    state=system.snapshot()
                    clone=cls(**dict(config,output_dir=str(Path(root)/(arm+"-clone"))))
                    clone.restore(copy.deepcopy(state),frozen=True)
                    self.assertEqual(clone.snapshot(),state)
                    before,fp=bsm.counters(clone),clone.fingerprint()
                    task,query=bsm.select_native_instance(SOURCE,self.items[11],self.corpus)
                    run_task(task,clone,reset_system=False,show_progress=False,phase="eval",initial_query=query)
                    events,learning_s=bsm.trial_usage(clone,before,0)
                    bsm.assert_frozen(clone,fp,events,learning_s)
                    self.assertEqual(clone.snapshot(),state)
                    self.assertEqual(system.snapshot(),state)
                    if arm in {"notes","beliefs"}:
                        with self.assertRaises((RuntimeError,ValueError)):
                            clone.bridge.call("reset")
                        with self.assertRaises((RuntimeError,ValueError)):
                            clone.bridge.call("observe",observation={"content":"x","instance_complete":True})
                    bad=copy.deepcopy(state)
                    bad["environment_lineage"]="WRONG_WORLD"
                    with self.assertRaises((ValueError,RuntimeError)):
                        clone.restore(bad,frozen=True)

    def test_runner_entire_none_icl_curve_and_memory_removed_without_provider(self):
        # Pinning helpers have separate byte-negative tests. This integration test
        # isolates the actual runner lifecycle/native scorer using mocked generation.
        with tempfile.TemporaryDirectory() as root:
            output=Path(root)
            plan={"arms":["none","icl"],"seed":93531,"partitions":self.parts,
                  "corpus":self.corpus,"plan_sha256":"TEST_ONLY",
                  "failure_policy":"terminal test failure, no retry",
                  "inference_scope":"TEST ONLY mock generation, no performance result"}
            plan["expected_trials"]=bsm.expected_trials(plan)
            (output/"manifest.json").write_text(json.dumps(plan))
            transport=Transport()
            def factory(source,unused,arm,path):
                return bsm.actor.make_system_class(source)(project="TEST_ONLY",model="TEST_ONLY",
                    environment_lineage="TEST_ONLY_BSM",arm=arm,output_dir=path,transport=transport)
            with patch.object(bsm,"verify_plan"),patch.object(bsm,"verify_imported_code"),\
                 patch.object(bsm,"verify_runtime_artifacts"),patch("builtins.print"):
                bsm.run_plan(SOURCE,output,factory=factory)
                with self.assertRaisesRegex(ValueError,"already started"):
                    bsm.run_plan(SOURCE,output,factory=factory)
            records=[json.loads(line) for line in (output/"records.jsonl").read_text().splitlines()]
            self.assertEqual(len(records),53)
            self.assertEqual(len(transport.requests),53)
            self.assertEqual(sum(r["branch"]=="memory_removed" for r in records),3)
            self.assertTrue(all(r["state_before_sha256"]==r["state_after_sha256"]
                                and r["learning"]["model_calls"]==0 for r in records if r["phase"]=="eval"))
            self.assertEqual(json.loads((output/"completion.json").read_text())["completed_trials"],53)

    def test_runner_failure_preserves_unknown_usage_and_no_native_zero(self):
        class Failure:
            def generate(self,body):
                raise RuntimeError("TEST ONLY unavailable provider")
        with tempfile.TemporaryDirectory() as root:
            output=Path(root)
            plan={"arms":["none","icl"],"seed":93531,"partitions":self.parts,
                  "corpus":self.corpus,"plan_sha256":"TEST_ONLY","failure_policy":"halt"}
            plan["expected_trials"]=bsm.expected_trials(plan)
            (output/"manifest.json").write_text(json.dumps(plan))
            def factory(source,unused,arm,path):
                return bsm.actor.make_system_class(source)(project="TEST_ONLY",model="TEST_ONLY",
                    environment_lineage="TEST_ONLY_BSM",arm=arm,output_dir=path,transport=Failure())
            with patch.object(bsm,"verify_plan"),patch.object(bsm,"verify_imported_code"),\
                 patch.object(bsm,"verify_runtime_artifacts"):
                with self.assertRaises(bsm.actor.ProviderRequestError):
                    bsm.run_plan(SOURCE,output,factory=factory)
            failure=json.loads((output/"failure.json").read_text())
            self.assertEqual(failure["completed_trials"],0)
            self.assertIsNone(failure["native_reward"])
            self.assertIsNone(failure["usage"]["active_clone"]["acting"][0]["cost_usd"])
            self.assertFalse((output/"completion.json").exists())

    @unittest.skipUnless(Path('/private/tmp/twice-memory-sdk-venv/bin/python').is_file(),
                         "approved isolated native SDK runtime required")
    def test_actual_mem0_empty_checkpoint_exact_restore_with_network_denied(self):
        from clbench_mem0 import make_mem0_system_class
        cls=make_mem0_system_class(SOURCE)
        with tempfile.TemporaryDirectory() as root:
            private=Path(root)
            guard=private/"guard"
            guard.mkdir()
            (guard/"sitecustomize.py").write_text(
                "import os,socket\nfrom pathlib import Path\n"
                "Path(os.environ['BSM_TEST_GUARD_DIR'],str(os.getpid())+'.loaded').write_text('network denied')\n"
                "def deny(*args,**kwargs):\n raise AssertionError('TEST ONLY network denied')\n"
                "socket.socket.connect=deny\nsocket.socket.connect_ex=deny\nsocket.create_connection=deny\n")
            with patch.dict(os.environ,{"PYTHONPATH":str(guard)+os.pathsep+os.environ.get("PYTHONPATH",""),
                                        "BSM_TEST_GUARD_DIR":str(guard)}):
                for arm in ("mem0_fact","mem0_procedural"):
                    config=dict(arm=arm,sdk_python='/private/tmp/twice-memory-sdk-venv/bin/python',
                        sdk_cache='/private/tmp/twice-memory-sdk-cache',project='TEST_ONLY',
                        model='gemini-3.8-flash',environment_lineage='TEST_ONLY_BSM',output_dir=private/arm)
                    original=cls(**config)
                    clone=None
                    try:
                        original.reset()
                        state=original.snapshot()
                        clone=cls(**config)
                        clone.restore(state,frozen=True)
                        self.assertTrue((guard/(str(clone.worker.process.pid)+'.loaded')).is_file())
                        self.assertEqual(clone.snapshot(),state)
                        for system in (original,clone):
                            self.assertFalse(system.usage_records)
                            self.assertFalse(system.acting_aux_usage_records)
                            self.assertFalse(system.learning_usage_records)
                            self.assertTrue(all(not a["request_audit"]["sdk_calls"] and
                                                not a["request_audit"]["transport_attempts"]
                                                for a in system.memory_operation_audits))
                        with self.assertRaises(RuntimeError):
                            clone.reset()
                    finally:
                        original.close()
                        if clone is not None:
                            clone.close()


class GuardTests(unittest.TestCase):
    def test_protected_manifest_failure_and_unexecuted_reserve_admission(self):
        with tempfile.TemporaryDirectory() as d:
            path=Path(d)/"manifest.json"
            item={"id":"blind_spectrum_monitoring:test:scan:12"}
            path.write_text(json.dumps({"partitions":{"final_reserve":[item]},"status":"failed"}))
            protected, hashes=bsm.protected_instances([path])
            self.assertEqual(protected,{item["id"]})
            self.assertEqual(hashes[str(path.resolve())],bsm.file_hash(path))
            path.write_text(json.dumps({"status":"failed"}))
            with self.assertRaisesRegex(ValueError,"unsupported"):
                bsm.protected_instances([path])

    def test_state_mutation_and_learning_during_eval_fail_closed(self):
        system=types.SimpleNamespace(fingerprint=lambda:"changed")
        with self.assertRaises(ValueError):
            bsm.assert_frozen(system,"original",{"learning":[]},0)
        system.fingerprint=lambda:"original"
        for events,seconds in (([{"cost_usd":0}],0),([],0.001)):
            with self.assertRaises(ValueError):
                bsm.assert_frozen(system,"original",{"learning":events},seconds)

    def test_full_runtime_archive_mutation_detected(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            source=root/"code.py"
            source.write_text("a=1\n")
            entries=bsm.archive_paths(root/"archive",[("test",source)])
            plan={"source_archive":entries,"runtime_symlinks":{}}
            cache={}
            bsm.verify_runtime_artifacts(plan,root/"archive",cache)
            source.write_text("a=2\n")
            with self.assertRaisesRegex(ValueError,"artifact changed"):
                bsm.verify_runtime_artifacts(plan,root/"archive",cache)

    def test_unknown_usage_not_zero_cost(self):
        usage=bsm.usage_summary([{"input_tokens":None,"output_tokens":None,"cost_usd":None}],1,2)
        self.assertIsNone(usage["input_tokens"])
        self.assertIsNone(usage["cost_usd"])


if __name__ == "__main__":
    unittest.main()
