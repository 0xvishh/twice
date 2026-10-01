"""Real pinned SDK/Qdrant integration with mock providers: zero paid/network calls.

Run only in the isolated, prewarmed setup environment. Native Mem0 algorithm and
storage run normally; provider responses and credentials access are replaced.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from clbench_mem0 import (BM25_REVISION, NativeMem0Memory, RequestMeter, clone_checkpoint, configure_native_hybrid,
                         configure_vertex_embedding_batch, configure_frozen_qdrant_math,
                         logical_fingerprint, native_config)

HAS_SDK = importlib.util.find_spec("mem0") is not None


class FixtureEmbedding:
    def __init__(self, client):
        self.client = client

    def embed(self, text, memory_action=None):
        # Nontrivial provider-like floats exercise native live/persisted precision.
        seed = hashlib.sha256(text.encode()).digest()
        return [((seed[i % len(seed)] + i % 11) / 263.123456789) for i in range(768)]

    def embed_batch(self, texts, memory_action=None):
        return [self.embed(t) for t in texts]


@unittest.skipUnless(HAS_SDK, "requires approved isolated pinned SDK setup")
class NativeContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.network_guard = patch("socket.socket.connect", side_effect=AssertionError("offline test forbids network"))
        cls.network_guard.start()
        cls.private = tempfile.TemporaryDirectory(prefix="twice-native-mem0-offline-")
        os.environ.update(MEM0_DIR=str(Path(cls.private.name) / "sdk_state"),
                          MEM0_TELEMETRY="false", GOOGLE_GENAI_USE_VERTEXAI="true",
                          GOOGLE_CLOUD_PROJECT="offline-fixture-project",
                          GOOGLE_CLOUD_LOCATION="global")
        for key in ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENAI_USE_ENTERPRISE"):
            os.environ.pop(key, None)
        from mem0 import Memory
        cls.Memory = Memory

    @classmethod
    def tearDownClass(cls):
        cls.private.cleanup()
        cls.network_guard.stop()

    def make_arm(self, root, mode="fact", frozen=False):
        config = native_config(root, project="offline-fixture-project", location="global",
                               model="gemini-3.8-flash", embedding_model="gemini-embedding-001")
        memory = self.Memory.from_config(config)
        # No inference/provider call needed to construct local native storage.
        real_embedder = memory.embedding_model
        memory.embedding_model = FixtureEmbedding(real_embedder.client)
        _ = memory.entity_store
        configure_native_hybrid(memory, Path(os.environ["FASTEMBED_CACHE_PATH"]).parent)
        return NativeMem0Memory(memory, root, RequestMeter(), agent_id="agent-a",
                                run_id="stream-a", mode=mode, frozen=frozen)

    def test_frozen_cosine_uses_native_scores_without_vector_mutation(self):
        import numpy as np
        import qdrant_client.local.distances as distances
        vectors = np.array([[0.123456789, 0.987654321], [0.314159265, 0.271828182]])
        query = np.array([0.25, 0.75])
        original = distances.cosine_similarity
        expected = original(query.copy(), vectors.copy())
        configure_frozen_qdrant_math()
        before = vectors.copy()
        np.testing.assert_array_equal(distances.cosine_similarity(query, vectors), expected)
        np.testing.assert_array_equal(vectors, before)

    def test_native_namespace_search_and_scoped_deletion(self):
        root = Path(self.private.name) / "namespace"
        root.mkdir()
        arm = self.make_arm(root)
        try:
            memory = arm.memory
            a = memory.add("SENTINEL_ALPHA", agent_id="agent-a", run_id="stream-a", infer=False)
            b = memory.add("SENTINEL_BETA", agent_id="agent-b", run_id="stream-b", infer=False)
            a_id, b_id = a["results"][0]["id"], b["results"][0]["id"]
            result = arm.retrieve("SENTINEL_ALPHA")["native_result"]["results"]
            self.assertIn(a_id, [r["id"] for r in result])
            self.assertNotIn(b_id, [r["id"] for r in result])
            memory.delete_all(agent_id="agent-a", run_id="stream-a")
            self.assertEqual(memory.get_all(filters={"agent_id": "agent-a", "run_id": "stream-a"})["results"], [])
            self.assertEqual([r["id"] for r in memory.get_all(filters={"agent_id": "agent-b", "run_id": "stream-b"})["results"]], [b_id])
            self.assertEqual(arm.meter.audit()["http_attempts"], 0)
        finally:
            arm.close()

    def test_native_closed_clone_and_frozen_search(self):
        root = Path(self.private.name) / "training"
        root.mkdir()
        arm = self.make_arm(root)
        arm.memory.add("FROZEN_SENTINEL", agent_id="agent-a", run_id="stream-a", infer=False)
        checkpoint = Path(self.private.name) / "checkpoint"
        manifest = arm.checkpoint(checkpoint)
        probe = Path(self.private.name) / "probe"
        clone_checkpoint(checkpoint, probe)
        frozen = self.make_arm(probe, frozen=True)
        try:
            self.assertEqual(frozen.fingerprint(), manifest["fingerprint"])
            before = frozen.fingerprint()
            self.assertIn("FROZEN_SENTINEL", frozen.retrieve("FROZEN_SENTINEL")["context"])
            self.assertEqual(frozen.fingerprint(), before)
            with self.assertRaises(RuntimeError):
                frozen.observe_episode([])
            with self.assertRaises(RuntimeError):
                frozen.memory.add("forbidden", agent_id="agent-a", run_id="stream-a", infer=False)
            with self.assertRaises(RuntimeError):
                frozen.memory.delete_all(agent_id="agent-a", run_id="stream-a")
            self.assertEqual(frozen.fingerprint(), before)
        finally:
            frozen.close()

    def test_native_fact_parser_error_is_detectable(self):
        import logging
        from clbench_mem0_worker import NativeErrorCollector
        root = Path(self.private.name) / "native-parser"
        root.mkdir()
        arm = self.make_arm(root)
        arm.memory.llm.generate_response = lambda **kw: "not-valid-json"
        collector = NativeErrorCollector()
        logging.getLogger().addHandler(collector)
        try:
            result = arm.memory.add("ordinary fixture feedback", agent_id="agent-a", run_id="stream-a")
            self.assertEqual(result["results"], [])  # native SDK silently returns empty
            self.assertTrue(collector.errors)       # our worker must fail this operation
        finally:
            logging.getLogger().removeHandler(collector)
            arm.close()

    def test_real_google_wire_roles_and_request_usage(self):
        from mem0.llms.gemini import GeminiLLM
        import httpx
        captured = []

        def fixture(request):
            captured.append(json.loads(request.content))
            return httpx.Response(200, json={
                "candidates": [{"content": {"role": "model", "parts": [{"text": "fixture summary"}]}}],
                "modelVersion": "offline-model-version",
                "usageMetadata": {"promptTokenCount": 20, "candidatesTokenCount": 3,
                                  "thoughtsTokenCount": 4, "cachedContentTokenCount": 5,
                                  "totalTokenCount": 27}})

        llm = GeminiLLM({"vertexai": True, "project": "offline-fixture-project",
                         "location": "global", "model": "gemini-3.8-flash"})
        api = llm.client._api_client
        api._httpx_client.close()
        api._httpx_client = httpx.Client(transport=httpx.MockTransport(fixture))
        api._access_token = lambda: "nonsecret-offline-fixture"
        meter = RequestMeter()
        llm.client = meter.instrument(llm.client, "extraction")
        try:
            llm.generate_response([{"role": "user", "content": "fixture prompt"},
                                   {"role": "assistant", "content": "fixture action"},
                                   {"role": "user", "content": "fixture feedback"}])
            # This checks actual serialized native SDK request shape, not source guesses.
            self.assertEqual([c["role"] for c in captured[0]["contents"]],
                             ["user", "assistant", "user"])
            usage = meter.audit()
            self.assertEqual(usage["http_attempts"], 1)
            self.assertEqual(usage["sdk_calls"][0]["output_tokens"], 7)
            self.assertEqual(usage["sdk_calls"][0]["model_version"], "offline-model-version")
        finally:
            llm.client.close()

        # Only after proving the native invalid role, test the declared transport fix.
        llm = GeminiLLM({"vertexai": True, "project": "offline-fixture-project",
                         "location": "global", "model": "gemini-3.8-flash"})
        api = llm.client._api_client
        api._httpx_client.close()
        api._httpx_client = httpx.Client(transport=httpx.MockTransport(fixture))
        api._access_token = lambda: "nonsecret-offline-fixture"
        llm.client = RequestMeter().instrument(llm.client, "extraction", translate_assistant_role=True)
        try:
            llm.generate_response([{"role": "user", "content": "fixture prompt"},
                                   {"role": "assistant", "content": "fixture action"},
                                   {"role": "user", "content": "fixture feedback"}])
            self.assertEqual([c["role"] for c in captured[-1]["contents"]], ["user", "model", "user"])
            self.assertEqual([c["parts"][0]["text"] for c in captured[-1]["contents"]],
                             ["fixture prompt", "fixture action", "fixture feedback"])
        finally:
            llm.client.close()

    def test_full_native_hybrid_and_nlp_are_prewarmed(self):
        from fastembed import SparseTextEmbedding
        from mem0.utils.spacy_models import get_nlp_full, get_nlp_lemma
        bm25 = SparseTextEmbedding(model_name="Qdrant/bm25", cache_dir=os.environ["FASTEMBED_CACHE_PATH"],
                                   specific_model_path=str(Path(os.environ["FASTEMBED_CACHE_PATH"]) /
                                       "models--Qdrant--bm25/snapshots" / BM25_REVISION), local_files_only=True)
        self.assertTrue(list(bm25.embed(["offline namespace fixture"])))
        self.assertIsNotNone(get_nlp_full())
        self.assertIsNotNone(get_nlp_lemma())

    def test_real_google_embedding_wire_batch_and_usage(self):
        from mem0.embeddings.gemini import GoogleGenAIEmbedding
        from mem0.configs.embeddings.base import BaseEmbedderConfig
        import httpx
        captured = []

        def fixture(request):
            body = json.loads(request.content)
            captured.append(body)
            instances = body["instances"]
            return httpx.Response(200, json={"predictions": [{"embeddings": {
                "values": [0.0] * 768, "statistics": {"token_count": 8.0, "truncated": False}}}
                for _ in instances], "metadata": {"billable_character_count": sum(len(i["content"]) for i in instances)}})

        embedder = GoogleGenAIEmbedding(BaseEmbedderConfig(model="gemini-embedding-001", embedding_dims=768))
        api = embedder.client._api_client
        api._httpx_client.close()
        api._httpx_client = httpx.Client(transport=httpx.MockTransport(fixture))
        api._access_token = lambda: "nonsecret-offline-fixture"
        meter = RequestMeter()
        embedder.client = meter.instrument(embedder.client, "embedding")
        try:
            texts = ["fixture alpha", "fixture beta"]
            native = embedder.embed_batch(texts)
            self.assertEqual(len(captured[-1]["instances"]), 2)  # actual unsupported predict shape
            self.assertEqual(meter.audit()["sdk_calls"][0]["input_tokens"], 16)
            self.assertEqual(meter.audit()["sdk_calls"][0]["billable_character_count"], 25)
            configure_vertex_embedding_batch(embedder)
            adapted = embedder.embed_batch(texts)
            self.assertEqual(adapted, native)
            self.assertEqual([len(c["instances"]) for c in captured[-2:]], [1, 1])
            self.assertEqual([c["instances"][0]["content"] for c in captured[-2:]], texts)
            self.assertEqual(meter.audit()["http_attempts"], 3)
        finally:
            embedder.client.close()


if __name__ == "__main__":
    unittest.main()
