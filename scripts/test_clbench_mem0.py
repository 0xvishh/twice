"""Offline contract tests. No Mem0 installation, ADC, network or paid calls."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as N

from clbench_mem0 import (AccountingError, NativeMem0Memory, RequestMeter,
                         clone_checkpoint, native_config, ordinary_messages, response_usage)


class Models:
    def __init__(self, api, missing=False, error=False):
        self.api, self.missing, self.error = api, missing, error

    def generate_content(self, **kwargs):
        self.api._retry(self.api._httpx_client.send, N())
        if self.error:
            raise ValueError("simulated provider refusal")
        return N(usage_metadata=None if self.missing else N(
            prompt_token_count=20, candidates_token_count=3, thoughts_token_count=4,
            cached_content_token_count=5, total_token_count=27), model_version="test")


def client(missing=False, error=False):
    api = N(_use_google_auth_sync=lambda: False,
            _httpx_client=N(send=lambda *a, **k: N(status_code=200)),
            _retry=lambda fn, *a, **k: fn(*a, **k))
    return N(_api_client=api, models=Models(api, missing, error), close=lambda: None)


class ContractTests(unittest.TestCase):
    def test_completion_bills_reasoning_and_splits_cache(self):
        result = response_usage(client().models.generate_content(), "generate_content", "m",
                                {"input_per_million": 1, "output_per_million": 2,
                                 "cached_input_per_million": .1, "source": "test"})
        self.assertEqual(result["output_tokens"], 7)
        self.assertEqual(result["reasoning_tokens"], 4)
        self.assertAlmostEqual(result["cost_usd"], 29.5 / 1e6)

    def test_unknown_primary_usage_stays_null(self):
        result = response_usage(N(), "generate_content", "m")
        self.assertIsNone(result["input_tokens"])
        self.assertIsNone(result["output_tokens"])
        self.assertFalse(result["usage_complete"])

    def test_embedding_native_stats_and_no_content_logging(self):
        result = response_usage(N(embeddings=[N(values=[.5], statistics=N(token_count=8.0,
                                  truncated=False))]), "embed_content", "e")
        self.assertEqual(result["input_tokens"], 8)
        self.assertNotIn("values", str(result))

    def test_missing_embedding_usage_is_not_zero(self):
        result = response_usage(N(embeddings=[N(statistics=None)]), "embed_content", "e")
        self.assertIsNone(result["input_tokens"])
        self.assertFalse(result["usage_complete"])

    def test_meter_records_actual_send_and_raw_usage(self):
        meter = RequestMeter()
        wrapped = meter.instrument(client(), "extraction")
        wrapped.models.generate_content(model="m", contents="unlogged private text")
        audit = meter.audit()
        self.assertEqual(audit["model_requests"], 1)
        self.assertEqual(audit["http_attempts"], 1)
        self.assertEqual(audit["sdk_calls"][0]["output_tokens"], 7)
        self.assertNotIn("unlogged", str(audit))

    def test_failed_calls_not_discarded(self):
        meter = RequestMeter()
        wrapped = meter.instrument(client(error=True), "extraction")
        with self.assertRaises(ValueError):
            wrapped.models.generate_content(model="m")
        self.assertEqual(meter.audit()["model_requests"], 1)
        self.assertIsNone(meter.audit()["sdk_calls"][0]["cost_usd"])
        with self.assertRaises(AccountingError):
            meter.assert_healthy()

    def test_swallowed_unknown_usage_remains_fatal(self):
        meter = RequestMeter()
        wrapped = meter.instrument(client(missing=True), "extraction")
        try:
            wrapped.models.generate_content(model="m")
        except AccountingError:
            pass  # mimic a native SDK optional-path catch
        with self.assertRaises(AccountingError):
            meter.assert_healthy()
        self.assertIsNone(meter.audit()["sdk_calls"][0]["input_tokens"])

    def test_agent_role_preserved_and_hidden_fields_rejected(self):
        turn = {"prompt": "ordinary", "action": {"type": "QUERY", "content": "SELECT 1"},
                "observation": "ordinary feedback"}
        self.assertEqual(ordinary_messages([turn])[1]["role"], "assistant")
        with self.assertRaises(ValueError):
            ordinary_messages([{**turn, "next_query": "hidden"}])

    def test_native_fact_and_procedural_calls_are_distinct(self):
        for mode in ("fact", "procedural"):
            observed = []
            memory = N(add=lambda messages, **kw: observed.append((messages, kw)) or {"results": []})
            arm = NativeMem0Memory(memory, Path("/unused"), RequestMeter(), agent_id="a",
                                   run_id="lineage", mode=mode)
            result = arm.observe_episode([{"prompt": "p", "action": {}, "observation": "error"}])
            self.assertEqual(result, {"results": []})
            self.assertEqual(observed[0][1].get("memory_type"),
                             "procedural_memory" if mode == "procedural" else None)
            self.assertEqual(observed[0][1]["agent_id"], "a")

    def test_frozen_rejects_observe_and_qdrant_mutation(self):
        memory = N(vector_store=N(client=N(upsert=lambda: None)))
        arm = NativeMem0Memory(memory, Path("/unused"), RequestMeter(), agent_id="a",
                               run_id="r", mode="fact", frozen=True)
        with self.assertRaises(RuntimeError):
            arm.observe_episode([])
        with self.assertRaises(RuntimeError):
            memory.vector_store.client.upsert()

    def test_clone_copies_native_state_without_reingestion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "source"
            source.mkdir()
            (source / "native.db").write_bytes(b"native state")
            clone_checkpoint(source, root / "probe")
            self.assertEqual((root / "probe/native.db").read_bytes(), b"native state")
            with self.assertRaises(RuntimeError):
                clone_checkpoint(source, root / "probe")
            with self.assertRaises(ValueError):
                clone_checkpoint(source, source / "probe")

    def test_config_explicit_adc_providers_and_private_paths(self):
        config = native_config(Path("/private/test"), project="p", location="global",
                               model="m", embedding_model="e")
        self.assertTrue(config["llm"]["config"]["vertexai"])
        self.assertEqual(config["embedder"]["provider"], "gemini")
        self.assertEqual(config["history_db_path"], "/private/test/history.db")
        self.assertNotIn("api_key", str(config))


if __name__ == "__main__":
    unittest.main()
