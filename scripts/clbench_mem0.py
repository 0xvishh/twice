"""Real Mem0 OSS comparator; importing never calls a model.

The native wrapper uses an isolated persistent child process: MEM0_DIR and
Google provider selection are process globals, read by the SDK at import time.
All provider/storage imports are optional until open_memory() is called.
"""
from __future__ import annotations

import copy
import hashlib
import importlib.metadata
import json
import math
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import threading
import time
from typing import Any

MEM0_VERSION = "2.2.1"
MEM0_SOURCE = "94c3fe9f238f3dbf29c9ce98643bd71eb13077cd"
BM25_REVISION = "22b8d2af71a76161e18dd432d2cee0eefa66e412"
NATIVE_PACKAGE_PINS = {"mem0ai": MEM0_VERSION, "google-genai": "2.26.0", "google-auth": "2.56.0",
                       "qdrant-client": "1.19.1", "fastembed": "0.8.1", "spacy": "3.8.16",
                       "en-core-web-sm": "3.8.0"}


class AccountingError(RuntimeError):
    pass


def _get(value: Any, name: str, default=None):
    return value.get(name, default) if isinstance(value, dict) else getattr(value, name, default)


def _count(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0 or int(value) != value:
        raise AccountingError("invalid provider usage count")
    return int(value)


def response_usage(response: Any, operation: str, model: str,
                   quote: dict | None = None) -> dict:
    """Keep missing primary counts null. Never log content, vectors or headers."""
    if operation == "generate_content":
        raw = _get(response, "usage_metadata")
        fields = {k: _count(_get(raw, k)) for k in (
            "prompt_token_count", "candidates_token_count", "thoughts_token_count",
            "cached_content_token_count", "total_token_count")}
        inp = fields["prompt_token_count"]
        candidate = fields["candidates_token_count"]
        # Optional zero categories follow the Vertex GenerateContentResponse schema.
        reasoning = fields["thoughts_token_count"] or 0
        cached = fields["cached_content_token_count"] or 0
        out = None if candidate is None else candidate + reasoning
        if inp is not None and cached > inp:
            raise AccountingError("cached usage exceeds prompt usage")
        cost = None
        if quote and inp is not None and out is not None:
            if cached and quote.get("cached_input_per_million") is None:
                raise AccountingError("cache pricing absent for measured cached tokens")
            cost = ((inp - cached) * quote["input_per_million"]
                    + cached * (quote.get("cached_input_per_million") or 0)
                    + out * quote["output_per_million"]) / 1e6
        candidates = _get(response, "candidates") or []
        finishes = [getattr(_get(c, "finish_reason"), "value", _get(c, "finish_reason")) for c in candidates]
        text_chars = [sum(len(_get(p, "text") or "") for p in (_get(_get(c, "content"), "parts") or [])
                          if not _get(p, "thought", False)) for c in candidates]
        return dict(call_type="completion", model=model,
                    model_version=_get(response, "model_version"), input_tokens=inp,
                    output_tokens=out, reasoning_tokens=reasoning,
                    candidate_output_tokens=candidate, cached_input_tokens=cached,
                    cache_creation_input_tokens=None, total_tokens=fields["total_token_count"], raw_usage=fields,
                    cost_usd=cost, pricing_source=quote.get("source") if quote else None,
                    cost_is_estimate=cost is not None, finish_reasons=finishes, candidate_text_chars=text_chars,
                    usage_complete=inp is not None and out is not None)
    embeddings = _get(response, "embeddings") or []
    stats = [_get(e, "statistics") for e in embeddings]
    counts = [_count(_get(s, "token_count")) for s in stats]
    inp = sum(counts) if counts and all(c is not None for c in counts) else None
    chars = _count(_get(_get(response, "metadata"), "billable_character_count"))
    cost = None
    if quote:
        unit = quote.get("unit")
        measured = inp if unit == "tokens" else chars if unit == "characters" else None
        if measured is not None:
            cost = measured * quote["input_per_million"] / 1e6
    return dict(call_type="embedding", model=model, model_version=None,
                input_tokens=inp, output_tokens=0, reasoning_tokens=None,
                cached_input_tokens=None, cache_creation_input_tokens=None,
                billable_character_count=chars, total_tokens=None,
                raw_usage={"embedding_token_counts": counts, "billable_character_count": chars},
                truncated=[_get(s, "truncated") for s in stats],
                cost_usd=cost, pricing_source=quote.get("source") if quote else None,
                cost_is_estimate=cost is not None,
                usage_complete=inp is not None or chars is not None)


class RequestMeter:
    """Thread-safe raw Google SDK response meter plus actual httpx send attempts.

    These private transport interfaces require offline verification after the
    google-genai version is pinned. Unexpected auth transport fails before calls.
    SDK retries are disabled: an error ends the run, never becomes zero-cost data.
    """
    def __init__(self, quotes=None, strict=True):
        self.quotes = quotes or {}
        for role, quote in self.quotes.items():
            if role not in ("extraction", "embedding") or not quote.get("source"):
                raise ValueError("explicit extraction/embedding quote source required")
            if role == "embedding" and quote.get("unit") not in ("tokens", "characters"):
                raise ValueError("embedding quote must name its exact billed unit")
            keys = ("input_per_million", "output_per_million") if role == "extraction" else ("input_per_million",)
            if quote.get("cached_input_per_million") is not None:
                keys += ("cached_input_per_million",)
            for key in keys:
                value = quote.get(key)
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
                    raise ValueError("quote prices must be finite nonnegative numbers")
        self.strict = strict
        self.records: list[dict] = []
        self.attempts: list[dict] = []
        self.failures: list[str] = []
        self.lock = threading.Lock()
        self.local = threading.local()

    def instrument(self, client, role: str, *, translate_assistant_role=False):
        api = client._api_client
        if api._use_google_auth_sync():
            raise AccountingError("authorized-session transport requires separate send instrumentation")
        if not getattr(api, "_httpx_client", None):
            raise AccountingError("expected synchronous httpx transport absent")
        original_send = api._httpx_client.send

        def send(*args, **kwargs):
            attempt = {"role": role, "sdk_call": getattr(self.local, "call_id", None),
                       "status": None, "error_type": None}
            started = time.monotonic()
            try:
                result = original_send(*args, **kwargs)
                attempt["status"] = result.status_code
                return result
            except Exception as exc:
                attempt["error_type"] = type(exc).__name__
                raise
            finally:
                attempt["latency_ms"] = (time.monotonic() - started) * 1000
                with self.lock:
                    self.attempts.append(attempt)

        api._httpx_client.send = send
        api._retry = lambda fn, *args, **kwargs: fn(*args, **kwargs)
        original_models = client.models
        meter = self

        class ModelsProxy:
            def __getattr__(self, name):
                target = getattr(original_models, name)
                if name not in ("generate_content", "embed_content"):
                    return target

                def measured(*args, **kwargs):
                    if translate_assistant_role and name == "generate_content":
                        kwargs = dict(kwargs)
                        contents = copy.deepcopy(kwargs.get("contents"))
                        for content in contents if isinstance(contents, list) else [contents]:
                            if isinstance(content, dict) and content.get("role") == "assistant":
                                content["role"] = "model"
                            elif _get(content, "role") == "assistant":
                                content.role = "model"
                        kwargs["contents"] = contents
                    record = {"role": role, "operation": name, "model": kwargs.get("model"),
                              "usage_complete": False, "cost_usd": None, "error_type": None,
                              "input_tokens": None, "output_tokens": None,
                              "reasoning_tokens": None, "cached_input_tokens": None,
                              "model_version": None, "http_attempts": None,
                              "assistant_to_model_transport_shim": translate_assistant_role}
                    with meter.lock:
                        call_id = len(meter.records)
                        meter.records.append(record)
                    meter.local.call_id = call_id
                    started = time.monotonic()
                    try:
                        response = target(*args, **kwargs)
                        record.update(response_usage(response, name, kwargs.get("model"),
                                                     meter.quotes.get(role)))
                        with meter.lock:
                            actual_attempts = sum(a["sdk_call"] == call_id for a in meter.attempts)
                        record["http_attempts"] = actual_attempts
                        if meter.strict and actual_attempts != 1:
                            raise AccountingError("SDK call lacked exactly one measured request; response usage cannot cover hidden calls")
                        if meter.strict and not record["usage_complete"]:
                            raise AccountingError("provider primary usage missing")
                        return response
                    except Exception as exc:
                        record["error_type"] = type(exc).__name__
                        with meter.lock:
                            meter.failures.append(type(exc).__name__)
                        raise
                    finally:
                        record["latency_ms"] = (time.monotonic() - started) * 1000
                        meter.local.call_id = None
                return measured

        # Client.models is read-only; proxy the client, not the property.
        class ClientProxy:
            models = ModelsProxy()

            def __getattr__(self, name):
                return getattr(client, name)

        return ClientProxy()

    def assert_healthy(self):
        if self.failures:
            raise AccountingError("provider failure/unknown usage observed, including SDK-swallowed errors")

    def audit(self):
        with self.lock:
            return copy.deepcopy(dict(sdk_calls=self.records, transport_attempts=self.attempts,
                                      sdk_invocations=len(self.records), model_requests=len(self.attempts),
                                      http_attempts=len(self.attempts)))


def native_config(root: Path, *, project: str, location: str, model: str,
                  embedding_model: str, dims: int = 768) -> dict:
    if not all((project, location, model, embedding_model)):
        raise ValueError("explicit project, location, extraction model and embedding model required")
    return {
        "llm": {"provider": "gemini", "config": {
            "vertexai": True, "project": project, "location": location,
            "model": model, "temperature": 0, "max_tokens": 8192}},
        "embedder": {"provider": "gemini", "config": {
            "model": embedding_model, "embedding_dims": dims}},
        "vector_store": {"provider": "qdrant", "config": {
            "path": str(root / "qdrant"), "collection_name": "native_memory",
            "embedding_model_dims": dims, "on_disk": True}},
        "history_db_path": str(root / "history.db"),
    }


def open_memory(root: Path, config: dict, meter: RequestMeter, *, google_genai_version: str):
    """Explicit opt-in boundary. Installs nothing. Set environment before Mem0 import."""
    if importlib.metadata.version("mem0ai") != MEM0_VERSION:
        raise RuntimeError("Mem0 package version must match the source pin")
    if importlib.metadata.version("google-genai") != google_genai_version:
        raise RuntimeError("Google SDK package version must match the preregistered pin")
    for package, version in NATIVE_PACKAGE_PINS.items():
        if importlib.metadata.version(package) != version:
            raise RuntimeError("installed native SDK/hybrid artifact versions do not match lock")
    if "mem0" in sys.modules:
        raise RuntimeError("open_memory requires a fresh dedicated child process")
    for key in ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENAI_USE_ENTERPRISE"):
        if os.environ.get(key):
            raise RuntimeError(f"remove conflicting {key} in the dedicated child environment")
    llm = config["llm"]["config"]
    os.environ.update(MEM0_DIR=str(root / "sdk_state"), MEM0_TELEMETRY="false",
                      GOOGLE_GENAI_USE_VERTEXAI="true", GOOGLE_CLOUD_PROJECT=llm["project"],
                      GOOGLE_CLOUD_LOCATION=llm["location"])
    root.mkdir(parents=True, exist_ok=True)
    from mem0 import Memory  # optional dependency; never imported at module load
    memory = Memory.from_config(config)
    memory.llm.client = meter.instrument(memory.llm.client, "extraction", translate_assistant_role=True)
    memory.embedding_model.client = meter.instrument(memory.embedding_model.client, "embedding")
    configure_vertex_embedding_batch(memory.embedding_model)
    # Prevent search from creating its lazy entity collection after freezing.
    _ = memory.entity_store
    return memory


def configure_vertex_embedding_batch(embedder):
    """Adapt only request batching to gemini-embedding-001's single-text predict API.

    Keep real native embed() and its model/dimensions/text normalization; each
    request is independently metered. Do not pay for an invalid native multi-input
    batch and then silently fall back after the provider rejects it.
    """
    if embedder.config.model == "gemini-embedding-001":
        original_embed = embedder.embed

        def embed_batch(texts, memory_action="add"):
            return [original_embed(text, memory_action=memory_action) for text in texts]

        embedder.embed_batch = embed_batch


def configure_native_hybrid(memory, cache: Path):
    """Use the actual native encoder with its explicit, already pinned artifact path.

    FastEmbed0.8.1's descriptor expects absent mock.file/tamil.txt, which makes its
    default offline cache check fail for Qdrant's valid English snapshot. This
    standard specific_model_path option bypasses only that download/cache check;
    BM25 implementation, English stopwords and all parameters remain native.
    """
    import onnxruntime
    onnxruntime.disable_telemetry_events()
    from fastembed import SparseTextEmbedding
    from mem0.utils.spacy_models import get_nlp_full, get_nlp_lemma
    snapshot = Path(cache) / "fastembed/models--Qdrant--bm25/snapshots" / BM25_REVISION
    if not (snapshot / "english.txt").is_file() or not (snapshot / "config.json").is_file():
        raise RuntimeError("pinned native BM25 English artifacts unavailable")
    encoder = SparseTextEmbedding(model_name="Qdrant/bm25", specific_model_path=str(snapshot),
                                  cache_dir=str(Path(cache) / "fastembed"), local_files_only=True)
    memory.vector_store._bm25_encoder = encoder
    memory.entity_store._bm25_encoder = encoder
    if get_nlp_full() is None or get_nlp_lemma() is None:
        raise RuntimeError("full native NLP artifact unavailable")


def ordinary_messages(turns: list[dict]) -> list[dict]:
    """Only explicitly copied observations/action JSON supplied by the native actor.

    Caller must hand off its observable tape, not the runner's full task record.
    All roles use native user/assistant semantics; procedural Google role support
    remains a preflight blocker rather than an undeclared extractor patch.
    """
    messages = []
    for turn in turns:
        if set(turn) != {"prompt", "action", "observation"}:
            raise ValueError("ordinary turn must contain exactly prompt, action, observation")
        if not all(isinstance(turn[k], str) for k in ("prompt", "observation")):
            raise ValueError("prompt and ordinary observation must be text")
        action = turn["action"]
        if not isinstance(action, dict):
            raise ValueError("native action must be serialized JSON object")
        messages.extend([{"role": "user", "content": turn["prompt"]},
                         {"role": "assistant", "content": json.dumps(action, sort_keys=True)},
                         {"role": "user", "content": turn["observation"]}])
    return messages


def logical_fingerprint(memory, history_path: Path, *, persistent=True) -> str:
    """Exact persisted or live vectors/payloads plus history; no float tolerance.

    Local Qdrant live float32 normalization differs from the persisted PointStruct
    and load path. Checkpoints hash committed native points; frozen queries also
    hash live points before/after, preserving both mutation guards.
    """
    client = memory.vector_store.client
    collections = []
    for col in sorted(client.get_collections().collections, key=lambda c: c.name):
        if persistent:
            # Pinned local Qdrant private API: exact committed PointStruct values.
            local = client._client.collections[col.name]
            if local.storage is None:
                raise RuntimeError("checkpoint requires native persistent Qdrant storage")
            rows = [p.model_dump(mode="json") for p in local.storage.load()]
        else:
            rows, offset = [], None
            while True:
                points, offset = client.scroll(collection_name=col.name, offset=offset,
                                              limit=1000, with_payload=True, with_vectors=True)
                rows.extend(p.model_dump(mode="json") for p in points)
                if offset is None:
                    break
        collections.append({"name": col.name, "rows": sorted(rows, key=lambda p: str(p["id"]))})
    tables = []
    with sqlite3.connect(f"file:{history_path}?mode=ro", uri=True) as db:
        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
            quoted = '"' + name.replace('"', '""') + '"'
            rows = list(db.execute("SELECT * FROM " + quoted))
            tables.append({"name": name, "rows": sorted(rows, key=repr)})
    encoded = json.dumps({"collections": collections, "history": tables},
                         sort_keys=True, default=str).encode()
    return hashlib.sha256(encoded).hexdigest()


def configure_frozen_qdrant_math():
    """Preserve the native cosine kernel while preventing its in-place read write.

    Pinned Qdrant 1.19.1 normalizes the passed learned array in place. Frozen
    workers give that exact kernel an owned copy; scores and ranking are native.
    """
    import qdrant_client.local.distances as distances
    original = distances.cosine_similarity
    if getattr(original, "_twice_frozen_copy", False):
        return
    def read_only_cosine(query, vectors):
        return original(query, vectors.copy())
    read_only_cosine._twice_frozen_copy = True
    distances.cosine_similarity = read_only_cosine


class NativeMem0Memory:
    """Native SDK algorithm, two explicit modes; one namespace per learning stream."""
    def __init__(self, memory, root: Path, meter: RequestMeter, *, agent_id: str,
                 run_id: str, mode: str, frozen=False, top_k=8, context_chars=6000):
        if mode not in ("fact", "procedural") or not agent_id or not run_id:
            raise ValueError("fact/procedural mode and independent stream namespace required")
        self.memory, self.root, self.meter = memory, Path(root), meter
        self.agent_id, self.run_id, self.mode, self.frozen = agent_id, run_id, mode, frozen
        self.top_k, self.context_chars = top_k, context_chars
        self.closed = False
        if self.frozen:
            configure_frozen_qdrant_math()
        if frozen:
            def deny(*args, **kwargs):
                raise RuntimeError("frozen native memory refuses API writes")
            for name in ("add", "update", "delete", "delete_all", "reset",
                         "_create_memory", "_update_memory", "_delete_memory"):
                if hasattr(memory, name):
                    setattr(memory, name, deny)
            for name in ("save_messages", "add_history", "batch_add_history"):
                if hasattr(getattr(memory, "db", None), name):
                    setattr(memory.db, name, deny)
            # Qdrant initialization/lazy entity initialization must precede this.
            for name in ("upsert", "upload_points", "upload_collection", "delete",
                         "set_payload", "overwrite_payload", "delete_payload", "clear_payload",
                         "update_vectors", "delete_vectors", "batch_update_points",
                         "create_collection", "delete_collection", "update_collection"):
                if hasattr(memory.vector_store.client, name):
                    setattr(memory.vector_store.client, name, deny)

    def observe_episode(self, turns: list[dict]):
        if self.frozen or self.closed:
            raise RuntimeError("evaluation snapshot refuses observations and learning")
        kwargs = {"agent_id": self.agent_id, "run_id": self.run_id, "infer": True}
        if self.mode == "procedural":
            kwargs["memory_type"] = "procedural_memory"
        result = self.memory.add(ordinary_messages(turns), **kwargs)
        self.meter.assert_healthy()
        return result  # preserve native SDK output; do not fabricate success/added cards

    def retrieve(self, query: str):
        if self.closed:
            raise RuntimeError("closed store")
        before = self.fingerprint() if self.frozen else None
        runtime_before = logical_fingerprint(self.memory, self.root / "history.db", persistent=False) if self.frozen else None
        result = self.memory.search(query, top_k=self.top_k, threshold=0.1, rerank=False,
                                    filters={"agent_id": self.agent_id, "run_id": self.run_id})
        self.meter.assert_healthy()
        if self.frozen and (self.fingerprint() != before or
                            logical_fingerprint(self.memory, self.root / "history.db", persistent=False) != runtime_before):
            raise RuntimeError("native retrieval mutated learned state")
        context = "\n".join(str(row["memory"]) for row in result.get("results", []))
        return {"context": context[:self.context_chars], "native_result": result}

    def fingerprint(self):
        return logical_fingerprint(self.memory, self.root / "history.db")

    def close(self):
        if self.closed:
            return
        # Memory.close() closes SQLite only. Entity collection shares Qdrant client.
        clients = [self.memory.vector_store.client]
        telemetry = getattr(self.memory, "_telemetry_vector_store", None)
        if telemetry is not None:
            clients.append(telemetry.client)
        self.memory.close()
        for client in {id(c): c for c in clients}.values():
            client.close()
        for provider in (self.memory.llm, self.memory.embedding_model):
            provider.client.close()
        self.closed = True

    def checkpoint(self, destination: Path):
        destination = Path(destination)
        if self.frozen or self.closed or destination.exists():
            raise RuntimeError("checkpoint needs a live training store and new destination")
        if destination.resolve().is_relative_to(self.root.resolve()):
            raise ValueError("checkpoint destination must be outside the native store")
        self.meter.assert_healthy()
        digest = self.fingerprint()
        self.close()  # no workers remain after synchronous native add/search returns
        shutil.copytree(self.root, destination)
        return {"fingerprint": digest, "mode": self.mode, "agent_id": self.agent_id,
                "run_id": self.run_id, "mem0_version": MEM0_VERSION, "source": MEM0_SOURCE}


def clone_checkpoint(source: Path, destination: Path):
    """Copy closed native state; never reingest/reembed a text export as a snapshot."""
    source, destination = Path(source), Path(destination)
    if destination.exists():
        raise RuntimeError("probe clone destination must be new")
    if destination.resolve().is_relative_to(source.resolve()):
        raise ValueError("probe destination must be outside the checkpoint")
    shutil.copytree(source, destination)


def make_mem0_system_class(source):
    """Lazy native wrapper import keeps the standalone SDK worker dependency-light."""
    from clbench_mem0_system import make_mem0_system_class as factory
    return factory(source)
