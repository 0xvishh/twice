"""Genuine pinned Mem0 providers with an explicit per-send retry ledger.

New-cohort adapter only. Native memory algorithms and old modules stay intact.
Imports do not create providers. Production permits synchronous HTTPX only;
the native SDK/HTTPX shape is verified before instrumentation, not guessed.
"""
from __future__ import annotations

import copy
import importlib.metadata
import json
import os
from pathlib import Path
import threading
import time
import uuid
from types import SimpleNamespace as N

try:
    from .clbench_mem0 import AccountingError, RequestMeter, response_usage
    from .clbench_transport import BoundedADC, BoundedTransport, RetryPolicy, TransportFailure, load_local_adc
except ImportError:
    from clbench_mem0 import AccountingError, RequestMeter, response_usage
    from clbench_transport import BoundedADC, BoundedTransport, RetryPolicy, TransportFailure, load_local_adc


def wire_usage(payload, operation, model, quote):
    """Normalize actual wire usage; use the existing native stats/quote rules."""
    if operation == "generate_content":
        raw = payload.get("usageMetadata") or {}
        if not isinstance(raw, dict):
            raise AccountingError("provider usage metadata must be an object")
        mapping = {"prompt_token_count": "promptTokenCount", "candidates_token_count": "candidatesTokenCount",
                   "thoughts_token_count": "thoughtsTokenCount", "cached_content_token_count": "cachedContentTokenCount",
                   "total_token_count": "totalTokenCount"}
        candidates = payload.get("candidates")
        ordinary_candidates = []
        for row in candidates if isinstance(candidates, list) else []:
            content = row.get("content") or {}
            parts = [N(text=p.get("text"), thought=p.get("thought", False)) for p in content.get("parts", [])]
            ordinary_candidates.append(N(content=N(parts=parts), finish_reason=row.get("finishReason")))
        response = N(usage_metadata=N(**{k: raw.get(v) for k, v in mapping.items()}),
            model_version=payload.get("modelVersion"), candidates=ordinary_candidates)
    else:
        predictions = payload.get("predictions") or []
        if not isinstance(predictions, list):
            raise AccountingError("embedding predictions must be a list")
        embeddings = []
        for row in predictions:
            embedding = row.get("embeddings") if isinstance(row, dict) else None
            stats = embedding.get("statistics") if isinstance(embedding, dict) else None
            stats = stats if isinstance(stats, dict) else {}
            embeddings.append(N(statistics=N(token_count=stats.get("token_count"), truncated=stats.get("truncated"))))
        response = N(embeddings=embeddings, metadata=payload.get("metadata"))
    result = response_usage(response, operation, model, quote)
    if operation == "generate_content":
        try:
            from .clbench_vertex import normalize_usage
        except ImportError:
            from clbench_vertex import normalize_usage
        # Same measured generation/pricing normalization as actor/writers,
        # including pricing-tier admission; native SDK stats remain diagnostics.
        result.update(normalize_usage(payload, model, quote))
    result["billed_output_tokens"] = result.get("output_tokens")
    inp, cached = result.get("input_tokens"), result.get("cached_input_tokens")
    result["uncached_input_tokens"] = inp-cached if inp is not None and cached is not None else None
    if operation == "generate_content" and "candidates" not in payload:
        result["candidate_text_chars"] = result["finish_reasons"] = None
    return result


class _FixedAuth:
    def __init__(self, token, receipt):
        self.token, self.receipt = token, receipt

    def acquire(self):
        return self.token, self.receipt


class _HTTPXSendAdapter:
    """Keep native wire bytes/headers; retries bypass SDK automatic retries."""
    def __init__(self, original_request, original_send):
        self.original, self.send_once = original_request, original_send
        self.final_response = None

    def prepare_request(self, request):
        import httpx
        extensions = copy.deepcopy(self.original.extensions)
        # Same timeout policy as REST, explicitly overriding the SDK send timeout.
        return httpx.Request(self.original.method, self.original.url,
            headers=self.original.headers, content=request.data, extensions=extensions)

    def send(self, request, *, timeout, allow_redirects):
        if allow_redirects:
            raise AccountingError("SDK redirects forbidden")
        request.extensions["timeout"] = dict(connect=timeout, read=timeout, write=timeout, pool=timeout)
        self.final_response = self.send_once(request, stream=False, follow_redirects=False)
        return self.final_response


class ResilientRequestMeter(RequestMeter):
    """SDK summaries are non-additive; per-attempt rows are authoritative.

    A recovered transient with unknown usage may continue the native algorithm,
    but total spend remains unknown. Terminal/swallowed SDK/provider failures
    and missing final successful primary usage remain sticky fatal errors.
    """
    def __init__(self, quotes, *, policy, receipt_path=None, offline=False,
                 clock=time.monotonic, sleep=time.sleep, adc_quota_project_id=None):
        super().__init__(quotes, strict=True)
        if not isinstance(policy, RetryPolicy):
            raise ValueError("frozen RetryPolicy required")
        self.policy, self.receipt_path, self.offline = policy, receipt_path, offline
        self.adc_quota_project_id = adc_quota_project_id
        self.clock, self.sleep = clock, sleep
        self.transports = []
        self.journal_lock = threading.Lock()
        self.receipt_write_seconds = 0.0
        self.phase = "setup"
        self.meter_id = uuid.uuid4().hex

    def _journal(self, item):
        if self.receipt_path is None:
            if not self.offline:
                raise AccountingError("production attempt journal required")
            return
        path = Path(self.receipt_path)
        if any((p / ".git").exists() for p in (path.parent, *path.parents)):
            raise AccountingError("private attempt journal cannot enter checkout")
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        started = self.clock()
        raw = (json.dumps(item, sort_keys=True) + "\n").encode()
        with self.journal_lock:
            fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY, 0o600)
            try:
                os.fchmod(fd, 0o600)
                with os.fdopen(fd, "ab", closefd=False) as out:
                    out.write(raw); out.flush(); os.fsync(fd)
            finally:
                os.close(fd)
        self.receipt_write_seconds += self.clock() - started

    def instrument(self, client, role, *, translate_assistant_role=False):
        import httpx
        if importlib.metadata.version("google-genai") != "2.26.0":
            raise AccountingError("exact Google SDK2.26.0 required")
        if role not in ("extraction", "embedding"):
            raise AccountingError("declared SDK role required")
        api = client._api_client
        if api._use_google_auth_sync():
            raise AccountingError("AuthorizedSession path unsupported; no hidden 401 replay")
        http_client = getattr(api, "_httpx_client", None)
        if http_client is None or getattr(http_client, "_auth", None) is not None:
            raise AccountingError("plain synchronous HTTPX client required")
        if any(http_client.event_hooks.values()):
            raise AccountingError("unaudited HTTPX hooks forbidden")
        transport = http_client._transport
        if isinstance(transport, httpx.MockTransport):
            if not self.offline:
                raise AccountingError("mock transport only permitted in offline tests")
        elif getattr(getattr(transport, "_pool", None), "_retries", None) != 0:
            raise AccountingError("HTTPX connection retries must be exactly zero")
        if getattr(api, "_twice_resilient_instrumented", False):
            raise AccountingError("SDK client already instrumented")
        api._twice_resilient_instrumented = True
        original_send, original_models = http_client.send, client.models
        original_access_token = api._access_token if self.offline else None
        meter = self

        def access_token():
            call = getattr(meter.local, "record", None)
            if call is None:
                raise AccountingError("SDK auth outside a measured invocation")
            try:
                if meter.offline:
                    token = original_access_token()
                    receipt = {"offline_auth_fixture": True, "refresh_invocations": 0, "auth_http_sends": 0}
                else:
                    if api._credentials is None:
                        api._credentials = load_local_adc()
                    if api._credentials.quota_project_id != meter.adc_quota_project_id or api._credentials.quota_project_id not in (None, api.project):
                        raise AccountingError("SDK ADC quota project differs from approved target project")
                    token, receipt = BoundedADC(api._credentials, clock=meter.clock).acquire()
            except TransportFailure as exc:
                call["auth_receipt"] = copy.deepcopy(exc.invocation.get("auth"))
                call["auth_failure_category"] = exc.category
                try:
                    meter._journal({"type": "auth_failure", "sdk_call": call["id"],
                        "category": exc.category, "auth_receipt": call["auth_receipt"]})
                except Exception as persistence:
                    call["auth_journal_error_type"] = type(persistence).__name__
                raise
            call["auth_receipt"] = receipt
            return token

        api._access_token = access_token

        def request_once(http_request, http_options=None, stream=False):
            if stream:
                raise AccountingError("streaming SDK operation unsupported")
            options = http_options or {}
            override = options.get("retry_options") if isinstance(options, dict) else getattr(options, "retry_options", None)
            if override is not None:
                raise AccountingError("per-call SDK retry override forbidden")
            return api._request_once(http_request, stream=False)

        # Replace the instance's request retry dispatch, preserving native
        # _request_once serialization, authentication headers and SDK conversion.
        api._request = request_once
        api._retry = lambda fn, *a, **k: fn(*a, **k)

        def send(request, *, stream=False, **kwargs):
            record = getattr(meter.local, "record", None)
            if record is None or stream or kwargs:
                raise AccountingError("unmeasured/streaming SDK send forbidden")
            if request.method != "POST":
                raise AccountingError("only declared native model POSTs supported")
            authorization = request.headers.get("authorization", "")
            if not authorization.startswith("Bearer "):
                raise AccountingError("native bearer header absent")
            quota = request.headers.get("x-goog-user-project")
            if quota != meter.adc_quota_project_id or quota not in (None, api.project):
                raise AccountingError("native quota header differs from explicit approved declaration")
            adapter = _HTTPXSendAdapter(request, original_send)
            auth = _FixedAuth(authorization[7:], record.get("auth_receipt"))

            def persist(attempt):
                attempt.update(role=role, sdk_call=record["id"], model=record["model"], operation=record["operation"], phase=meter.phase)
                with meter.lock:
                    meter.attempts.append(attempt)
                # Retain paid usage in memory even if durable persistence fails;
                # the common engine still stops before retry/return.
                meter._journal(dict(type="provider_attempt", **attempt))

            endpoint = str(request.url)
            engine = BoundedTransport(endpoint, auth, policy=meter.policy,
                normalize_usage=lambda p: wire_usage(p, record["operation"], record["model"], meter.quotes.get(role)),
                receipt_sink=persist, clock=meter.clock, sleep=meter.sleep, offline_session=adapter,
                quota_project_id=quota,
                read_timeout_types=(httpx.ReadTimeout,), connect_timeout_types=(httpx.ConnectTimeout,))
            with meter.lock:
                meter.transports.append((record["id"], engine))
            send_exception = None
            try:
                engine.generate_bytes(request.content, started_at=record["started_monotonic"])
                return adapter.final_response
            except Exception as exc:
                send_exception = exc
                raise
            finally:
                try:
                    meter._journal(dict(type="transport_invocation", sdk_call=record["id"], audit=engine.audit()))
                except Exception as exc:
                    record["invocation_journal_error_type"] = type(exc).__name__
                    if send_exception is None:
                        raise AccountingError("transport invocation journal failed") from exc

        http_client.send = send

        class ModelsProxy:
            def __getattr__(self, name):
                target = getattr(original_models, name)
                if name not in ("generate_content", "embed_content"):
                    return target

                def measured(*args, **kwargs):
                    if getattr(meter.local, "record", None) is not None:
                        with meter.lock:
                            meter.failures.append("NestedSDKInvocation")
                        raise AccountingError("nested native SDK invocation unsupported")
                    if translate_assistant_role and name == "generate_content":
                        kwargs = dict(kwargs)
                        contents = copy.deepcopy(kwargs.get("contents"))
                        for content in contents if isinstance(contents, list) else [contents]:
                            if isinstance(content, dict) and content.get("role") == "assistant":
                                content["role"] = "model"
                            elif getattr(content, "role", None) == "assistant":
                                content.role = "model"
                        kwargs["contents"] = contents
                    with meter.lock:
                        record = {"id": meter.meter_id + "/" + str(len(meter.records)),
                                  "local_index": len(meter.records), "role": role, "operation": name,
                                  "model": kwargs.get("model"), "usage_complete": False,
                                  "error_type": None, "cost_usd": None,
                                  "started_monotonic": meter.clock(), "additive": False,
                                  "accounting_scope": "SDK final-response diagnostic, attempts are authoritative",
                                  "assistant_to_model_transport_shim": translate_assistant_role}
                        meter.records.append(record)
                    meter.local.record = record
                    try:
                        response = target(*args, **kwargs)
                        record.update(response_usage(response, name, kwargs.get("model"), meter.quotes.get(role)))
                        with meter.lock:
                            sent = [a for a in meter.attempts if a["sdk_call"] == record["id"] and a["actual_send_started"]]
                        record["http_attempts"] = len(sent)
                        if sent:
                            record["cost_usd"] = (sent[-1].get("normalized_usage") or {}).get("cost_usd")
                        if not sent or not record["usage_complete"]:
                            raise AccountingError("native success lacks measured sends/primary usage")
                        return response
                    except Exception as exc:
                        record["error_type"] = type(exc).__name__
                        with meter.lock:
                            meter.failures.append(type(exc).__name__)
                        raise
                    finally:
                        record["latency_ms"] = (meter.clock() - record["started_monotonic"]) * 1000
                        meter.local.record = None
                        try:
                            meter._journal(dict(type="sdk_diagnostic_nonadditive", record=record))
                        except Exception as exc:
                            record["sdk_summary_journal_error_type"] = type(exc).__name__
                            if record["error_type"] is None:
                                record["error_type"] = "AccountingError"
                                with meter.lock:
                                    meter.failures.append("SDKDiagnosticPersistenceError")
                                raise AccountingError("SDK diagnostic journal failed") from exc

                return measured

        class ClientProxy:
            models = ModelsProxy()

            def __getattr__(self, name):
                return getattr(client, name)

        return ClientProxy()

    def audit(self):
        with self.lock:
            return copy.deepcopy({"sdk_calls": self.records, "transport_attempts": self.attempts,
                "sdk_invocations": len(self.records),
                "meter_id": self.meter_id,
                "http_attempts": sum(a["actual_send_started"] for a in self.attempts),
                "model_requests": sum(a["actual_send_started"] for a in self.attempts),
                "policy": self.policy.__dict__, "receipt_write_seconds": self.receipt_write_seconds,
                "accounting_scope": "attempt rows additive; SDK final summaries non-additive"})


def attempt_usage_events(attempts, phase, quotes=None):
    """One billable usage event per actual send, including unknown failures."""
    events = []
    for attempt in attempts:
        if not attempt["actual_send_started"]:
            continue
        normalized = attempt.get("normalized_usage") or {}
        fields = {k: normalized.get(k) for k in ("input_tokens", "output_tokens", "total_tokens",
                  "reasoning_tokens", "cached_input_tokens", "cost_usd")}
        quote = (quotes or {}).get(attempt["role"], {})
        events.append({"call_type": "embedding" if attempt["operation"] == "embed_content" else "completion",
            "model": attempt["model"], "provider": "vertex_ai", **fields,
            "pricing_error": "unknown attempt usage or missing explicit quote" if fields["cost_usd"] is None else None,
            "pricing_source": "estimate:" + quote["source"] if fields["cost_usd"] is not None and quote.get("source") else None,
            "raw_usage": attempt.get("raw_usage_counts", {}),
            "metadata": {"phase": phase, "sdk_role": attempt["role"], "sdk_call": attempt["sdk_call"],
                "attempt_id": attempt["id"], "model_requests": 1, "additive": True,
                "http_status": attempt["http_status"], "exception_type": attempt["exception_type"],
                "latency_ms": attempt["elapsed_s"] * 1000,
                "usage_complete": fields["input_tokens"] is not None and fields["output_tokens"] is not None,
                "billable_character_count": normalized.get("billable_character_count"),
                **normalized.get("operation_metadata", {}),
                "cost_is_estimate": fields["cost_usd"] is not None,
                "accounting_scope": "one actual provider send, never add SDK summary again"}})
    return events


def make_resilient_mem0_system_class(source):
    from clbench_resilient_mem0_system import make_resilient_mem0_system_class as factory
    return factory(source)
