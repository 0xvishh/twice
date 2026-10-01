"""TEST ONLY native actor accounting/observation contracts; no provider calls."""
import base64
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from clbench_mem0 import make_mem0_system_class, native_config
from clbench_mem0_system import SDKWorker

SOURCE = "/private/tmp/twice-clbench-source"
SDK_PYTHON = "/private/tmp/twice-memory-sdk-venv/bin/python"
SDK_CACHE = "/private/tmp/twice-memory-sdk-cache"


class FakeWorker:
    calls = []

    def __init__(self, python, config, stderr_path, timeout):
        self.config = config
        self.file = Path(config["root"]) / "TEST_ONLY_state.json"
        if not self.file.exists():
            self.file.write_text("0")
        self.stopped = False
        self.process = self
        self.init_reply = self.reply("init", {"fingerprint": self.digest()})

    def digest(self):
        return hashlib.sha256(self.file.read_bytes()).hexdigest()

    def poll(self):
        return 0 if self.stopped else None

    def stop(self):
        self.stopped = True

    def reply(self, operation, result, events=None):
        return {"operation": operation, "result": result, "usage_events": events or [],
                "seconds": .001, "error_type": None, "request_audit": {"TEST_ONLY": True}}

    def call(self, operation, **fields):
        self.calls.append((operation, fields))
        phase = "acting" if operation == "retrieve" else "learning"
        event = {"call_type": "embedding" if operation == "retrieve" else "completion",
                 "model": "TEST_ONLY_MODEL", "input_tokens": 10, "output_tokens": 0,
                 "cost_usd": .001, "metadata": {"phase": phase, "model_requests": 1}}
        if operation == "retrieve":
            return self.reply(operation, {"context": "TEST ONLY memory", "native_result": {"results": []}}, [event])
        if operation == "observe_episode":
            if self.config["frozen"]:
                raise AssertionError("frozen learning attempted")
            self.file.write_text(str(int(self.file.read_text()) + 1))
            return self.reply(operation, {"native_result": {"results": []}}, [event])
        if operation == "snapshot":
            return self.reply(operation, {"fingerprint": self.digest(), "closed": True,
                "files": {self.file.name: base64.b64encode(self.file.read_bytes()).decode()}})
        if operation == "fingerprint":
            return self.reply(operation, {"fingerprint": self.digest()})
        if operation == "close":
            return self.reply(operation, {"closed": True})
        raise AssertionError(operation)


class FakeActorTransport:
    def generate(self, body):
        return {"candidates": [{"content": {"parts": [{"text": '{"answer":"TEST_ONLY_ACTION"}'}]}}],
                "usageMetadata": {"promptTokenCount": 20, "candidatesTokenCount": 3,
                                  "thoughtsTokenCount": 4, "totalTokenCount": 27}}


@unittest.skipUnless(Path(SOURCE).exists(), "native source checkout required")
class SystemContractTests(unittest.TestCase):
    def test_aux_accounting_ordinary_tape_and_frozen_clone(self):
        from pydantic import BaseModel
        System = make_mem0_system_class(SOURCE)
        from src.interface import Query, Observation

        class Action(BaseModel):
            answer: str

        with tempfile.TemporaryDirectory() as tmp, patch("clbench_mem0_system.SDKWorker", FakeWorker):
            kwargs = dict(arm="mem0_procedural", sdk_python=SDK_PYTHON, sdk_cache=SDK_CACHE,
                          project="offline-test", model="gemini-3.8-flash", environment_lineage="TEST_ONLY",
                          output_dir=tmp, transport=FakeActorTransport())
            system = System(**kwargs)
            query = Query("ordinary prompt", Action, instance_id="1", instance_index=1,
                          metadata={"hidden": "must not be copied"})
            system.respond(query)
            system.observe(Observation("ordinary error feedback", instance_complete=True,
                                       metadata={"hidden": "must not be copied"}), next_query=query)
            self.assertEqual(len(system.usage_records), 1)  # actual actor actions only
            self.assertEqual(len(system.acting_aux_usage_records), 1)
            self.assertEqual(len(system.learning_usage_records), 1)
            self.assertEqual(len(system._usage_events), 3)
            tape = [fields["turns"] for op, fields in FakeWorker.calls if op == "observe_episode"][-1]
            self.assertEqual(tape, [{"prompt": "ordinary prompt", "action": {"answer": "TEST_ONLY_ACTION"},
                                     "observation": "ordinary error feedback"}])
            snapshot = system.snapshot()
            before = system.fingerprint()
            restored = System(**kwargs)
            restored.restore(snapshot, frozen=True)
            self.assertEqual(restored.fingerprint(), before)
            old_adds = sum(op == "observe_episode" for op, _ in FakeWorker.calls)
            restored.respond(query)
            restored.observe(Observation("evaluation feedback", instance_complete=True))
            self.assertEqual(sum(op == "observe_episode" for op, _ in FakeWorker.calls), old_adds)
            self.assertEqual(restored.fingerprint(), before)
            self.assertEqual(restored.learning_usage_records, [])
            with self.assertRaises(RuntimeError):
                restored.reset()
            system.close()
            restored.close()

    @unittest.skipUnless(Path(SDK_PYTHON).is_file(), "approved isolated SDK environment required")
    def test_real_system_venv_worker_checkpoint_and_frozen_restore_offline(self):
        # Exercise the actual System->SDKWorker path, including venv symlinks.
        # sitecustomize loads in each real child and denies socket connections.
        System = make_mem0_system_class(SOURCE)
        with tempfile.TemporaryDirectory() as tmp:
            private = Path(tmp)
            guard = private / "network_guard"
            guard.mkdir()
            (guard / "sitecustomize.py").write_text(
                "import os, socket\nfrom pathlib import Path\n"
                "Path(os.environ['MEM0_TEST_GUARD_DIR'], str(os.getpid()) + '.loaded').write_text('network denied')\n"
                "def deny(*args, **kwargs):\n    raise AssertionError('offline wrapper fixture denies provider network')\n"
                "socket.socket.connect = deny\nsocket.socket.connect_ex = deny\nsocket.create_connection = deny\n")
            environment = {"PYTHONPATH": str(guard) + os.pathsep + os.environ.get("PYTHONPATH", ""),
                           "MEM0_TEST_GUARD_DIR": str(guard)}
            with patch.dict(os.environ, environment):
                for arm in ("mem0_fact", "mem0_procedural"):
                    with self.subTest(arm=arm):
                        kwargs = dict(arm=arm, sdk_python=SDK_PYTHON, sdk_cache=SDK_CACHE,
                                      project="offline-fixture-project", model="gemini-3.8-flash",
                                      environment_lineage="TEST_ONLY_ACTUAL_WRAPPER",
                                      output_dir=private / arm, transport=FakeActorTransport())
                        system, restored = None, None
                        try:
                            system = System(**kwargs)
                            self.assertEqual(system.sdk_python, Path(SDK_PYTHON).absolute())
                            if Path(SDK_PYTHON).is_symlink():
                                self.assertNotEqual(system.sdk_python, Path(SDK_PYTHON).resolve())
                            before = system.fingerprint()  # actual persistent worker init
                            pid = system.worker.process.pid
                            self.assertTrue((guard / (str(pid) + ".loaded")).is_file())
                            self.assertEqual(system.fingerprint(), before)
                            self.assertEqual(system.worker.process.pid, pid)
                            snapshot = system.snapshot()  # closes actual native store
                            self.assertIsNone(system.worker)
                            self.assertIn("history.db", snapshot["memory"]["files"])
                            self.assertIn("qdrant/meta.json", snapshot["memory"]["files"])
                            restored = System(**kwargs)
                            restored.restore(snapshot, frozen=True)  # actual private native clone
                            self.assertTrue(restored.frozen)
                            self.assertTrue((guard / (str(restored.worker.process.pid) + ".loaded")).is_file())
                            self.assertEqual(restored.fingerprint(), before)
                            self.assertEqual(restored.snapshot()["memory"]["fingerprint"],
                                             snapshot["memory"]["fingerprint"])
                            for instance in (system, restored):
                                self.assertEqual(instance.usage_records, [])
                                self.assertEqual(instance.acting_aux_usage_records, [])
                                self.assertEqual(instance.learning_usage_records, [])
                                for audit in instance.memory_operation_audits:
                                    self.assertIsNone(audit["error_type"])
                                    self.assertEqual(audit["request_audit"]["sdk_calls"], [])
                                    self.assertEqual(audit["request_audit"]["transport_attempts"], [])
                            with self.assertRaises(RuntimeError):
                                restored.reset()
                        finally:
                            for instance in (system, restored):
                                if instance is not None:
                                    instance.close()

    @unittest.skipUnless(Path(SDK_PYTHON).is_file(), "approved isolated SDK environment required")
    def test_actual_persistent_worker_empty_snapshot_protocol(self):
        # Only init/fingerprint/snapshot: never search/add, hence no provider call.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "native"
            root.mkdir()
            config = {"root": str(root), "cache": SDK_CACHE, "quotes": {},
                      "native_config": native_config(root, project="offline-fixture-project", location="global",
                                                     model="gemini-3.8-flash", embedding_model="gemini-embedding-001"),
                      "agent_id": "fixture-agent", "run_id": "fixture-stream", "mode": "fact",
                      "frozen": False, "timeout": 60}
            worker = SDKWorker(SDK_PYTHON, config, Path(tmp)/"stderr.log", 60)
            try:
                self.assertIsNone(worker.init_reply["error_type"])
                self.assertEqual(worker.init_reply["usage_events"], [])
                fingerprint = worker.call("fingerprint")
                snapshot = worker.call("snapshot")
                self.assertEqual(snapshot["result"]["fingerprint"], fingerprint["result"]["fingerprint"])
                self.assertEqual(snapshot["usage_events"], [])
                self.assertTrue(snapshot["result"]["files"])
            finally:
                worker.stop()


if __name__ == "__main__":
    unittest.main()
