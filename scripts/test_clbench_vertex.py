"""Offline actor-contract tests. No credentials, network, or billable calls."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from pydantic import BaseModel

from scripts import clbench_vertex as actor


class Action(BaseModel):
    action: str
    content: str


class FakeTransport:
    def __init__(self, text='{"action":"QUERY","content":"SELECT 1"}'):
        self.text = text
        self.requests = []

    def generate(self, body):
        self.requests.append(copy.deepcopy(body))
        return {"candidates": [{"content": {"parts": [{"text": self.text}]}}],
                "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10,
                                  "thoughtsTokenCount": 20, "totalTokenCount": 130}}


class FakeBridge:
    def __init__(self):
        self.calls = []

    def call(self, op, **fields):
        self.calls.append((op, copy.deepcopy(fields)))
        return {"context": "Prior procedure", "audit": {"test": True}, "usage_events": []}


class UsageTests(unittest.TestCase):
    def test_out_of_tier_prompt_retains_usage_without_inventing_cost(self):
        usage = actor.normalize_usage({"usageMetadata": {"promptTokenCount": 200001,
                 "candidatesTokenCount": 10}}, "test", {"input_per_million": .75,
                 "output_per_million": 3.75, "max_prompt_tokens": 200000, "source": "test"})
        self.assertEqual(usage["input_tokens"], 200001)
        self.assertIsNone(usage["cost_usd"])
        self.assertEqual(usage["pricing_error"], "prompt exceeds declared pricing tier; cost unknown")

    def test_provider_diagnostics_retain_codes_without_arbitrary_backend_text(self):
        response = types.SimpleNamespace(status_code=429, json=lambda: {"error": {
            "status": "RESOURCE_EXHAUSTED", "message": "PRIVATE backend text",
            "details": [{"@type": "type.googleapis.com/google.rpc.ErrorInfo",
                         "reason": "RATE_LIMIT_EXCEEDED", "metadata": {"private": "SECRET"}},
                        {"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "2.5s"},
                        {"@type": "untrusted", "reason": "SECRET"}]}})
        diagnostic = actor.provider_error_diagnostics(response)
        self.assertEqual(diagnostic, {"http_status": 429, "provider_status": "RESOURCE_EXHAUSTED",
                                      "provider_reason": "RATE_LIMIT_EXCEEDED", "retry_delay_s": 2.5})
        self.assertNotIn("SECRET", json.dumps(diagnostic))

    def test_reasoning_and_cached_usage_are_not_billed_twice(self):
        usage = actor.normalize_usage({"usageMetadata": {
            "promptTokenCount": 100, "cachedContentTokenCount": 40,
            "candidatesTokenCount": 10, "thoughtsTokenCount": 20,
            "totalTokenCount": 130}}, "test-model", {
                "input_per_million": 2, "cached_input_per_million": .5,
                "output_per_million": 4, "source": "explicit test quote"})
        self.assertEqual(usage["output_tokens"], 30)
        self.assertEqual(usage["metadata"]["uncached_input_tokens"], 60)
        self.assertAlmostEqual(usage["cost_usd"], .00026)
        self.assertTrue(usage["metadata"]["cost_is_estimate"])

    def test_missing_base_usage_is_unknown(self):
        usage = actor.normalize_usage({}, "test-model")
        self.assertIsNone(usage["input_tokens"])
        self.assertIsNone(usage["output_tokens"])
        self.assertIsNone(usage["cost_usd"])

    def test_cached_cost_requires_cached_quote(self):
        usage = actor.normalize_usage({"usageMetadata": {
            "promptTokenCount": 100, "cachedContentTokenCount": 40,
            "candidatesTokenCount": 10}}, "test", {
                "input_per_million": 2, "output_per_million": 4, "source": "test"})
        self.assertIsNone(usage["cost_usd"])
        self.assertEqual(usage["pricing_error"], "cached-input pricing missing")

    def test_invalid_usage_rejected(self):
        with self.assertRaises(ValueError):
            actor.normalize_usage({"usageMetadata": {"promptTokenCount": True}}, "test")


class ActorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # The native UsageEvent imports LiteLLM even though this actor never uses
        # LiteLLM. Stub only that optional dependency for offline contract tests.
        if importlib.util.find_spec("litellm") is None:
            sys.modules["litellm"] = types.ModuleType("litellm")
        source = Path("/private/tmp/twice-clbench-source")
        if not source.exists():
            raise unittest.SkipTest("pinned native source is required for contract tests")
        cls.System = actor.make_system_class(source)
        from src.interface import Query, Observation
        cls.Query, cls.Observation = Query, Observation

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.transport = FakeTransport()
        self.bridge = FakeBridge()

    def system(self, arm="none", **kwargs):
        return self.System(project="explicit-project", model="explicit-model",
                           environment_lineage="environment-A", arm=arm,
                           output_dir=self.temp.name, transport=self.transport, **kwargs)

    def query(self, prompt="task", index=0):
        return self.Query(prompt, Action, instance_id=f"instance-{index}",
                          instance_index=index, metadata={"hidden": "SECRET_QUERY"})

    def test_none_keeps_within_instance_feedback_and_clears_boundary(self):
        system = self.system()
        system.respond(self.query())
        system.observe(self.Observation("ordinary SQL error", instance_complete=False,
                                        metadata={"hidden": "SECRET_OBSERVATION"}),
                       next_query=self.query("SECRET_FUTURE"))
        system.respond(self.query("retry"))
        body = json.dumps(self.transport.requests[-1])
        self.assertIn("ordinary SQL error", body)
        for secret in ("SECRET_QUERY", "SECRET_OBSERVATION", "SECRET_FUTURE"):
            self.assertNotIn(secret, body)
        system.observe(self.Observation("incorrect", instance_complete=True))
        system.respond(self.query("new task", 1))
        self.assertEqual(len(self.transport.requests[-1]["contents"]), 1)

    def test_icl_retains_past_experience_across_instances(self):
        system = self.system("icl")
        system.respond(self.query("first task"))
        system.observe(self.Observation("incorrect answer", instance_complete=True))
        system.respond(self.query("second task", 1))
        body = json.dumps(self.transport.requests[-1])
        self.assertIn("first task", body)
        self.assertIn("incorrect answer", body)

    def test_v2_observes_completion_without_inventing_success(self):
        system = self.system("v2", bridge=self.bridge)
        system.reset()
        system.respond(self.query())
        system.observe(self.Observation("INCORRECT.", instance_complete=True,
                                        metadata={"score": 0, "hidden": "SECRET"}),
                       self.query("SECRET_FUTURE", 1))
        op, data = self.bridge.calls[-1]
        self.assertEqual(op, "observe")
        self.assertEqual(data["observation"], {"content": "INCORRECT.", "instance_complete": True})
        self.assertNotIn("success", json.dumps(data))
        self.assertNotIn("SECRET", json.dumps(data))

    def test_reset_arm_erases_after_completed_instance(self):
        system = self.system("reset", bridge=self.bridge)
        system.respond(self.query())
        system.observe(self.Observation("done", instance_complete=True))
        self.assertEqual(self.bridge.calls[-1][0], "reset")

    def test_invalid_action_retains_billed_usage(self):
        self.transport.text = '{"wrong":1}'
        system = self.system()
        with self.assertRaisesRegex(RuntimeError, "schema validation"):
            system.respond(self.query())
        self.assertEqual(len(system.consume_usage_events()), 1)
        self.assertEqual(system.usage_records[0]["output_tokens"], 30)

    def test_failed_request_is_counted_with_unknown_usage(self):
        system = self.system()
        with patch.object(self.transport, "generate", side_effect=TimeoutError("private request detail")):
            with self.assertRaises(actor.ProviderRequestError) as caught:
                system.respond(self.query())
        self.assertNotIn("private request detail", str(caught.exception))
        self.assertEqual(len(system.usage_records), 1)
        event, = system.consume_usage_events()
        self.assertIsNone(event.input_tokens)
        self.assertIsNone(event.cost_usd)
        self.assertEqual(system.usage_records[0]["metadata"]["exception_type"], "TimeoutError")
        self.assertIsNone(system.last_turn)

    def test_frozen_icl_checkpoint_has_ephemeral_probe_feedback(self):
        system = self.system("icl")
        system.respond(self.query("training"))
        system.observe(self.Observation("training feedback", instance_complete=True))
        checkpoint = system.snapshot()
        clone = self.system("icl")
        clone.restore(checkpoint, frozen=True)
        fingerprint = clone.fingerprint()
        clone.respond(self.query("probe"))
        clone.observe(self.Observation("probe feedback", instance_complete=False))
        clone.respond(self.query("probe retry"))
        self.assertIn("probe feedback", json.dumps(self.transport.requests[-1]))
        self.assertEqual(clone.fingerprint(), fingerprint)
        clone.observe(self.Observation("done", instance_complete=True))
        clone.respond(self.query("second probe", 1))
        self.assertNotIn("probe feedback", json.dumps(self.transport.requests[-1]))
        self.assertIn("training feedback", json.dumps(self.transport.requests[-1]))
        with self.assertRaises(RuntimeError):
            clone.reset()

    def test_frozen_v2_never_observes_or_resets_learning(self):
        system = self.system("v2", bridge=self.bridge)
        (system.store / "twice.db").write_bytes(b"test snapshot")
        clone = self.system("v2", bridge=self.bridge)
        clone.restore(system.snapshot(), frozen=True)
        fingerprint = clone.fingerprint()
        clone.respond(self.query())
        clone.observe(self.Observation("feedback", instance_complete=True))
        self.assertEqual([op for op, _ in self.bridge.calls], ["retrieve"])
        self.assertTrue(self.bridge.calls[0][1]["frozen"])
        self.assertEqual(clone.fingerprint(), fingerprint)

    def test_checkpoint_path_traversal_rejected(self):
        system = self.system()
        checkpoint = system.snapshot()
        checkpoint["files"] = {"../escape": "YQ=="}
        with self.assertRaises(ValueError):
            system.restore(checkpoint)


class RealBridgeTests(unittest.TestCase):
    def test_native_events_and_frozen_read_only_retrieval(self):
        node = Path("/Users/vishruthsk/.nvm/versions/node/v22.22.0/bin/node")
        core = Path("/Users/vishruthsk/.codex/worktrees/learning-evaluation/twice-oss")
        if not node.exists() or not (core / "src/core/deliver.ts").exists():
            self.skipTest("Node22 and actual Twice v2 source are required")
        bridge_script = Path(__file__).resolve().parent / "clbench_bridge.mjs"
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory)
            bridge = actor.JsonBridge([str(node), str(bridge_script), "--twice", str(core)],
                                      store, "bridge-contract-test")
            bridge.call("reset")
            result = bridge.call("retrieve", prompt="task", instance_id="1",
                                 instance_index=0, frozen=True)
            self.assertEqual(result["context"], "")
            bridge.call("observe", prompt="task", action={"action": "QUERY", "content": "SELECT 1"},
                        instance_id="1", instance_index=0,
                        observation={"content": "[(1,)]", "instance_complete": False})
            bridge.call("observe", prompt="task", action={"action": "ANSWER", "content": "1"},
                        instance_id="1", instance_index=0,
                        observation={"content": "INCORRECT.", "instance_complete": True})
            before = {p.name: p.read_bytes() for p in store.iterdir() if p.is_file()}
            result = bridge.call("retrieve", prompt="probe", instance_id="2",
                                 instance_index=1, frozen=True)
            after = {p.name: p.read_bytes() for p in store.iterdir() if p.is_file()}
            self.assertEqual(before, after)
            self.assertEqual(result["audit"]["events"], 6)
            self.assertFalse(result["audit"]["task_success_learning"])
            with self.assertRaises(RuntimeError):
                bridge.call("observe", frozen=True, prompt="probe", action={"action": "QUERY"},
                            observation={"content": "done", "instance_complete": True})


if __name__ == "__main__":
    unittest.main()
