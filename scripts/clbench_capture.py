"""Private, exact actor-input capture for future native experiments.

Wraps an existing system without changing its learned state, actor body, response,
usage meter or provider retry policy. It records transport invocations, not HTTP
sends. No model calls occur on import or wrapping. Never retrofit a frozen run.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path
import time
import types


class CaptureContractError(ValueError):
    pass


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def private_write(path, value):
    raw = canonical(value)
    with Path(path).open("xb") as out:
        os.chmod(path, 0o600)
        out.write(raw)
    return hashlib.sha256(raw).hexdigest()


class InputCapture:
    def __init__(self, system, directory, transport_factory=None):
        self.system = system
        self.directory = Path(directory).expanduser().resolve()
        if (self.directory.exists()
                or any((p / ".git").exists() for p in (self.directory, *self.directory.parents))
                or self.directory.is_relative_to(system.store)):
            raise CaptureContractError("fresh private capture directory outside checkout/learned store required")
        self.directory.mkdir(parents=True, mode=0o700)
        os.chmod(self.directory, 0o700)
        self.delegate = system.transport
        self.transport_factory = transport_factory
        self.active = None
        self.retrievals = []
        self.last_actor_record = None
        self.counter = 0
        self.completed_responses = []
        self.failure_records = []
        self.last_native_query = None

    def begin(self, query):
        if self.active is not None:
            raise CaptureContractError("concurrent/reentrant actor response forbidden")
        if (not isinstance(query.prompt, str) or not isinstance(query.instance_id, str)
                or type(query.instance_index) is not int):
            raise CaptureContractError("ordinary native prompt/identity required")
        self.active = {"instance_id": query.instance_id, "instance_index": query.instance_index,
                       "native_prompt": query.prompt,
                       "frozen_history": copy.deepcopy(self.system.frozen_messages)}
        self.last_native_query = {"prompt": query.prompt, "instance_id": query.instance_id,
            "instance_index": query.instance_index,
            "response_schema": copy.deepcopy(query.response_schema.model_json_schema())}
        self.retrievals, self.last_actor_record = [], None

    def belief_origins(self):
        """Copy explicit source links only; never infer relevance or successful reuse."""
        memory = getattr(self.system, "beliefs", None)
        if memory is None:
            return []
        ids = [i for result in self.retrievals for i in (result.get("audit") or {}).get("delivered_ids", [])]
        lookup, ordinals = {}, {}
        for turn in memory.turns:
            instance = turn["instance_id"]
            ordinal = ordinals.get(instance, 0)
            ordinals[instance] = ordinal + 1
            lookup[turn["id"]] = (turn, ordinal)
        result = []
        for identity in ids:
            entry = memory.entries[identity]
            evidence = []
            for ref in entry["evidence"]:
                turn, ordinal = lookup[ref["turn_id"]]
                evidence.append({"native_instance_id": turn["instance_id"],
                    "instance_span_index": ordinal, "source_turn_id": turn["id"],
                    "field": ref["field"], "quote": ref["quote"],
                    "ordinary_source_sha256": digest({k: turn[k] for k in ("prompt", "action", "observation")})})
            result.append({"id": identity, "revision": entry["revision"], "evidence": evidence,
                           "claim_status": "source-linked hypothesis; provenance does not establish truth or reuse"})
        return result

    def request_record(self, body):
        if (not isinstance(body, dict)
                or set(body) != {"systemInstruction", "contents", "generationConfig"}):
            raise CaptureContractError("capture accepts model JSON only, never auth/header/config fields")
        copied = json.loads(canonical(body))
        record = {"version": 1, "request_body": copied, "request_body_sha256": digest(copied),
                  "kind": "learning_or_auxiliary", "provider_http_count": None,
                  "scope": "exact body passed to transport.generate; underlying HTTP sends/retries need separate meter"}
        collection = ("usage_records" if self.active is not None else
                      "learning_usage_records" if hasattr(self.system, "learning_usage_records") else None)
        record["usage_binding"] = {"collection": collection,
            "index_before": len(getattr(self.system, collection)) if collection else None}
        if self.active is None:
            return record
        contents = copied["contents"]
        if not isinstance(contents, list) or not contents:
            raise CaptureContractError("actor contents missing")
        final = contents[-1]
        if (set(final) != {"role", "parts"} or final["role"] != "user"
                or not isinstance(final["parts"], list) or len(final["parts"]) != 1
                or set(final["parts"][0]) != {"text"}):
            raise CaptureContractError("actor current prompt must be one ordinary user text part")
        text, prompt = final["parts"][0]["text"], self.active["native_prompt"]
        prefix, suffix = "Available experience:\n", "\n\n" + prompt
        if text == prompt:
            context = ""
        elif isinstance(text, str) and text.startswith(prefix) and text.endswith(suffix):
            context = text[len(prefix):-len(suffix)]
            if not context:
                raise CaptureContractError("empty injected prefix is not native actor construction")
        else:
            raise CaptureContractError("actual actor prompt does not exactly contain declared native prompt")
        history = self.active["frozen_history"]
        if contents[:len(history)] != history:
            raise CaptureContractError("frozen training conversation differs from actual actor input")
        if self.retrievals:
            delivered = [x.get("context", "") for x in self.retrievals]
            if delivered != [context]:
                raise CaptureContractError("captured retrieval differs from actual delivered context")
        record.update(kind="acting", native_instance_id=self.active["instance_id"],
            native_instance_index=self.active["instance_index"], native_prompt_sha256=digest(prompt),
            direct_context=context, conversation_prefix=contents[:-1],
            frozen_training_history=history, retrieval_results=copy.deepcopy(self.retrievals),
            ordinary_interventions=([{"kind": "advice", "content": context,
                                      "position": "before_action"}] if context else []),
            captured_learning_origins=self.belief_origins(),
            origin_scope="Only explicit belief source links captured; other learner/history semantic origins unavailable")
        return record

    def generate(self, body):
        record = self.request_record(body)
        self.counter += 1
        name = f"request-{self.counter:06d}.json"
        byte_hash = private_write(self.directory / name, record)
        reference = {"request_file": name, "request_file_sha256": byte_hash,
                     "request_body_sha256": record["request_body_sha256"],
                     "usage_binding": copy.deepcopy(record["usage_binding"])}
        if record["kind"] == "acting":
            self.last_actor_record = (record, reference)
        started = time.perf_counter()
        generation_invoked = False
        try:
            if self.delegate is None:
                if self.transport_factory is None:
                    if __package__:
                        from .clbench_vertex import VertexTransport
                    else:
                        from clbench_vertex import VertexTransport
                    self.delegate = VertexTransport(*self.system.transport_config)
                else:
                    self.delegate = self.transport_factory(*self.system.transport_config)
            # Forward the original object, preserving the registered actor request.
            generation_invoked = True
            response = self.delegate.generate(body)
        except Exception as exc:
            failure = {
                **reference, "exception_type": type(exc).__name__,
                "delegate_generation_invoked": generation_invoked,
                "transport_seconds": time.perf_counter() - started,
                "billable_usage": None, "raw_exception_message_retained": False}
            self.failure_records.append(copy.deepcopy(failure))
            private_write(self.directory / f"failure-{self.counter:06d}.json", failure)
            raise
        completed = {**reference, "kind": record["kind"], "response": copy.deepcopy(response),
                     "capture_persisted": False}
        self.completed_responses.append(completed)
        # A persistence failure must not erase an already returned provider payload.
        # Reconcile this with the caller's unknown placeholder, not an extra call.
        try:
            private_write(self.directory / f"response-{self.counter:06d}.json", {
                **reference, "transport_seconds": time.perf_counter() - started,
                "response": response, "response_sha256": digest(response)})
        except Exception as exc:
            raise CaptureContractError("provider responded but private response capture failed; usage retained in completed_responses") from exc
        completed["capture_persisted"] = True
        return response


def reconcile_capture_usage(system):
    """Terminal accounting copies only; never mutate learned state or add a call.

    A provider payload returned before capture persistence failed can replace its
    exact unknown placeholder. Missing usage rows can be reconstructed from that
    invocation. Attempt-ledger totals remain authoritative for transport retries.
    """
    collections = {name: copy.deepcopy(getattr(system, name, [])) for name in
        ("usage_records", "acting_aux_usage_records", "learning_usage_records")}
    supplements = []
    capture = getattr(system, "actor_input_capture", None)
    if capture is None:
        return {"collections": collections, "capture_failure_supplements": []}
    if __package__:
        from .clbench_vertex import normalize_usage
    else:
        from clbench_vertex import normalize_usage
    for completed in capture.completed_responses:
        binding = completed["usage_binding"]
        name, index = binding["collection"], binding["index_before"]
        if name not in collections or type(index) is not int:
            continue
        events = collections[name]
        if index > len(events):
            raise CaptureContractError("capture usage binding skips native usage records")
        existing = events[index] if index < len(events) else None
        if existing is not None:
            if completed["capture_persisted"]:
                continue
            if (existing.get("input_tokens") is not None or existing.get("output_tokens") is not None
                    or existing.get("cost_usd") is not None
                    or (existing.get("metadata") or {}).get("exception_type") != "CaptureContractError"):
                raise CaptureContractError("capture payload does not bind an unknown capture-failure event")
        try:
            event = normalize_usage(completed["response"], system.model, system.pricing)
        except Exception as exc:
            response = completed["response"]
            raw_usage = response.get("usageMetadata") if isinstance(response, dict) else None
            raw_usage = raw_usage if isinstance(raw_usage, dict) else {}
            supplements.append({"request_file": completed["request_file"], "usage_binding": binding,
                "normalization_error_type": type(exc).__name__,
                "raw_usage_counts": {k: v for k, v in raw_usage.items()
                    if k in {"promptTokenCount", "candidatesTokenCount", "thoughtsTokenCount", "cachedContentTokenCount", "totalTokenCount"}
                    and type(v) is int and v >= 0}})
            continue
        event["metadata"].update(phase="acting" if name == "usage_records" else "learning",
            capture_failure_reconciled=True, request_file=completed["request_file"],
            replaces_unknown_placeholder=existing is not None,
            reconstructed_native_usage_row=existing is None, additive_generation_count=0)
        if existing is None:
            events.append(event)
        else:
            events[index] = event
        supplements.append({"request_file": completed["request_file"], "usage_binding": binding,
                            "replaced_placeholder": existing is not None, "known_payload_retained": True})
    return {"collections": collections, "capture_failure_supplements": supplements,
        "capture_failures": copy.deepcopy(capture.failure_records),
        "last_native_query": copy.deepcopy(capture.last_native_query),
        "counting_rule": "reconciled native rows are alternatives, not additional calls; retry attempt ledger is authoritative"}


def wrap_system(system, *, capture_dir, transport_factory=None):
    """Instrument a fresh native system; callers register this source before use.

    Exact context is supplied through response metadata for trace finalization.
    An explicit empty intervention list attests no *direct* advice prefix; ICL
    history is captured separately and must not be mistaken for no memory.
    """
    if getattr(system, "actor_input_capture", None) is not None:
        raise CaptureContractError("system already captured")
    capture = InputCapture(system, capture_dir, transport_factory)
    respond, bridge = system.respond, system._bridge

    def captured_bridge(owner, operation, **fields):
        result = bridge(operation, **fields)
        if capture.active is not None and operation == "retrieve":
            capture.retrievals.append(json.loads(canonical(result)))
        return result

    def captured_respond(owner, query):
        capture.begin(query)
        try:
            response = respond(query)
            if capture.last_actor_record is None:
                raise CaptureContractError("native response without captured acting transport invocation")
            record, reference = capture.last_actor_record
            response.metadata = dict(response.metadata or {},
                actor_input_capture=reference,
                ordinary_interventions=copy.deepcopy(record["ordinary_interventions"]),
                captured_learning_origins=copy.deepcopy(record["captured_learning_origins"]),
                frozen_history_message_count=len(record["frozen_training_history"]))
            return response
        finally:
            capture.active = None

    system.transport = capture
    system._bridge = types.MethodType(captured_bridge, system)
    system.respond = types.MethodType(captured_respond, system)
    system.actor_input_capture = capture
    return system
