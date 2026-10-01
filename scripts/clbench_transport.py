"""Measured bounded infrastructure retries for a NEW preregistered cohort.

Not imported by existing runners. No network at import or construction. Task
results/action parsing are deliberately outside this transport. Invocation
summaries reference attempt receipts: they are not additional billable calls.
"""
from __future__ import annotations

import copy
from dataclasses import asdict, dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import re
import time
from urllib.parse import urlsplit
import uuid

TRANSIENT_HTTP = frozenset({429, 500, 502, 503, 504})
RAW_USAGE_FIELDS = (
    "promptTokenCount", "candidatesTokenCount", "thoughtsTokenCount",
    "cachedContentTokenCount", "totalTokenCount",
    "embeddingTokenCount", "billableCharacterCount",
)
NORMALIZED_FIELDS = (
    "input_tokens", "output_tokens", "reasoning_tokens", "cached_input_tokens",
    "total_tokens", "cost_usd", "billable_character_count", "cache_creation_input_tokens",
)
INHERIT_ADC_QUOTA = object()


def finite_number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value) and value >= 0
    except OverflowError:
        return False


def retry_delay_seconds(raw):
    """Bound conversions independently so a bad hint cannot erase usage/status."""
    try:
        if isinstance(raw, str) and re.fullmatch(r"\d+(?:\.\d+)?s", raw):
            value = float(raw[:-1])
        elif isinstance(raw, dict) and set(raw) <= {"seconds", "nanos"}:
            seconds, nanos = raw.get("seconds", 0), raw.get("nanos", 0)
            if isinstance(seconds, str) and re.fullmatch(r"\d+", seconds):
                seconds = int(seconds)
            if type(seconds) is not int or type(nanos) is not int or not finite_number(seconds) or not 0 <= nanos < 10**9:
                return None
            value = seconds + nanos / 1e9
        else:
            return None
        return value if finite_number(value) else None
    except (ValueError, TypeError, OverflowError):
        return None


@dataclass(frozen=True)
class RetryPolicy:
    max_attempts: int = 3
    backoff_s: tuple[float, ...] = (2.0, 5.0)
    request_timeout_s: float = 120.0
    admission_budget_s: float = 400.0
    max_retry_info_s: float = 30.0
    retry_read_timeout: bool = True
    retry_connect_timeout: bool = True

    def __post_init__(self):
        object.__setattr__(self, "backoff_s", tuple(self.backoff_s))
        if type(self.max_attempts) is not int or not 1 <= self.max_attempts <= 3:
            raise ValueError("predeclared maximum must be one to three attempts")
        if len(self.backoff_s) != self.max_attempts - 1:
            raise ValueError("declare exactly one fixed backoff for each possible retry")
        if not all(finite_number(v) for v in self.backoff_s):
            raise ValueError("backoff must be finite and nonnegative")
        if not all(finite_number(v) and v > 0 for v in (
                self.request_timeout_s, self.admission_budget_s, self.max_retry_info_s)):
            raise ValueError("positive finite timeout/admission/RetryInfo bounds required")
        if type(self.retry_read_timeout) is not bool or type(self.retry_connect_timeout) is not bool:
            raise ValueError("timeout retry permissions must be explicit booleans")


class TransportFailure(RuntimeError):
    """Safe message and receipts; original exception retained in __cause__."""

    def __init__(self, category, invocation):
        super().__init__(f"bounded transport stopped: {category}")
        self.category = category
        self.invocation = copy.deepcopy(invocation)


class HTTPStatusFailure(RuntimeError):
    def __init__(self, status):
        super().__init__(f"generation HTTP {status}")
        self.status = status


class ResponseContractFailure(RuntimeError):
    pass


def plain_session():
    """No adapter retries, environment proxies, auth replay or response hooks."""
    import requests

    session = requests.Session()
    session.trust_env = False
    adapter = requests.adapters.HTTPAdapter(max_retries=0)
    session.mount("https://", adapter)
    session.mount("http://", adapter)
    return session


def safe_response(response):
    """Retain only whitelisted codes, safe delay and numeric raw usage."""
    safe = {"http_status": response.status_code, "raw_usage_counts": {},
            "retry_info_s": None, "retry_info_invalid": False}
    try:
        payload = response.json()
    except Exception:
        return safe, None
    if not isinstance(payload, dict):
        return safe, None
    usage = payload.get("usageMetadata")
    if isinstance(usage, dict):
        for field in RAW_USAGE_FIELDS:
            value = usage.get(field)
            if type(value) is int and value >= 0:
                safe["raw_usage_counts"][field] = value
    predictions = payload.get("predictions")
    if isinstance(predictions, list) and predictions:
        counts = []
        for row in predictions:
            embedding = row.get("embeddings") if isinstance(row, dict) else None
            stats = embedding.get("statistics") if isinstance(embedding, dict) else None
            value = stats.get("token_count") if isinstance(stats, dict) else None
            if finite_number(value) and int(value) == value:
                counts.append(int(value))
        if len(counts) == len(predictions):
            safe["raw_usage_counts"]["embeddingTokenCount"] = sum(counts)
    metadata = payload.get("metadata")
    if isinstance(metadata, dict):
        chars = metadata.get("billable_character_count")
        if finite_number(chars) and int(chars) == chars:
            safe["raw_usage_counts"]["billableCharacterCount"] = int(chars)
    error = payload.get("error")
    if isinstance(error, dict):
        status = error.get("status")
        if isinstance(status, str) and re.fullmatch(r"[A-Z_]{1,80}", status):
            safe["provider_status"] = status
        details = error.get("details")
        for detail in details if isinstance(details, list) else []:
            if not isinstance(detail, dict):
                continue
            if detail.get("@type") == "type.googleapis.com/google.rpc.ErrorInfo":
                reason = detail.get("reason")
                if isinstance(reason, str) and re.fullmatch(r"[A-Z_0-9]{1,80}", reason):
                    safe["provider_reason"] = reason
            if detail.get("@type") == "type.googleapis.com/google.rpc.RetryInfo":
                delay = retry_delay_seconds(detail.get("retryDelay"))
                if finite_number(delay):
                    safe["retry_info_s"] = max(safe["retry_info_s"] or 0, delay)
                else:
                    safe["retry_info_invalid"] = True
    return safe, payload


def normalized_safe(value):
    if not isinstance(value, dict):
        raise ValueError("usage normalizer must return an object")
    result = {}
    for field in NORMALIZED_FIELDS:
        v = value.get(field)
        if v is not None and not finite_number(v):
            raise ValueError("invalid normalized numeric usage")
        if field != "cost_usd" and v is not None and type(v) is not int:
            raise ValueError("normalized token usage must be integral")
        result[field] = v
    operation = {}
    for field in ("model_version",):
        v = value.get(field)
        if v is None or isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", v):
            operation[field] = v
    nested = value.get("metadata") if isinstance(value.get("metadata"), dict) else {}
    for field in ("candidate_output_tokens", "billed_output_tokens", "uncached_input_tokens"):
        v = value.get(field, nested.get(field))
        if v is None or type(v) is int and v >= 0:
            operation[field] = v
    for field in ("candidate_text_chars",):
        v = value.get(field)
        if v is None or isinstance(v, list) and all(type(n) is int and n >= 0 for n in v):
            operation[field] = v
    for field in ("finish_reasons",):
        v = value.get(field)
        if v is None or isinstance(v, list) and all(n is None or isinstance(n, str) and re.fullmatch(r"[A-Z_0-9]{1,80}", n) for n in v):
            operation[field] = v
    v = value.get("truncated")
    if v is None or isinstance(v, list) and all(n is None or type(n) is bool for n in v):
        operation["truncated"] = v
    raw = value.get("raw_usage")
    counts = raw.get("embedding_token_counts") if isinstance(raw, dict) else None
    if counts is None or isinstance(counts, list) and all(n is None or type(n) is int and n >= 0 for n in counts):
        operation["embedding_token_counts"] = counts
    result["operation_metadata"] = operation
    return result


def generation_diagnostics(payload):
    """Safe response quantity/version diagnostics without model output text."""
    chars, finishes = None, None
    candidates = payload.get("candidates")
    if isinstance(candidates, list):
        chars, finishes = [], []
        for row in candidates:
            if not isinstance(row, dict):
                return {"model_version": payload.get("modelVersion"), "candidate_text_chars": None, "finish_reasons": None}
            content = row.get("content")
            parts = content.get("parts", []) if isinstance(content, dict) else []
            if not isinstance(parts, list) or not all(isinstance(p, dict) and (p.get("text") is None or isinstance(p["text"], str)) for p in parts):
                return {"model_version": payload.get("modelVersion"), "candidate_text_chars": None, "finish_reasons": None}
            chars.append(sum(len(p.get("text") or "") for p in parts if not p.get("thought", False)))
            finishes.append(row.get("finishReason"))
    return {"model_version": payload.get("modelVersion"), "candidate_text_chars": chars, "finish_reasons": finishes}


def accounting(attempts):
    """Every send counted once; unknown failures survive later success."""
    attempts = [a for a in attempts if a.get("actual_send_started")]
    sums = {}
    for field in NORMALIZED_FIELDS:
        values = [(a.get("normalized_usage") or {}).get(field) for a in attempts]
        known = [v for v in values if v is not None]
        sums[field] = {"known_subtotal": sum(known) if known else None,
                       "complete_total": sum(known) if values and len(known) == len(values) else None,
                       "unknown_attempts": sum(v is None for v in values)}
    raw_sums = {}
    for field in RAW_USAGE_FIELDS:
        values = [a.get("raw_usage_counts", {}).get(field) for a in attempts]
        known = [v for v in values if v is not None]
        raw_sums[field] = {"known_subtotal": sum(known) if known else None,
                           "missing_attempts": sum(v is None for v in values)}
    return {"actual_generation_sends": len(attempts), "usage": sums,
            "raw_usage_subtotals": raw_sums,
            "counting_rule": "sum attempt receipts exactly once; invocation summary is non-additive"}


class PlainAuthRequest:
    """Google-auth request protocol over one plain requests.Session.send."""
    def __init__(self):
        self.session = None
        self.actual_sends = 0

    def __call__(self, url, method="GET", body=None, headers=None, timeout=30, **kwargs):
        import requests

        if kwargs:
            raise ValueError("unsupported auth transport options")
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.username or parsed.password:
            raise ValueError("explicit HTTPS auth endpoint required")
        if self.session is None:
            self.session = plain_session()
        prepared = self.session.prepare_request(requests.Request(method, url, data=body, headers=headers))
        self.actual_sends += 1
        response = self.session.send(prepared, timeout=timeout, allow_redirects=False)

        class AuthResponse:
            status = response.status_code
            data = response.content
            headers = response.headers

        return AuthResponse()


class BoundedADC:
    """One refresh call and at most ONE auth HTTP send, before generation.

    Preconstructed credentials avoid implicit ADC discovery networking. The
    default PlainAuthRequest has no automatic auth/retry/redirect handling.
    Credentials needing multiple auth exchanges fail before a second send.
    """
    def __init__(self, credentials, refresh_request=None, timeout_s=30.0, clock=time.monotonic):
        if not finite_number(timeout_s) or timeout_s <= 0:
            raise ValueError("positive auth timeout required")
        self.credentials = credentials
        self.request = refresh_request if refresh_request is not None else PlainAuthRequest()
        self.timeout_s, self.clock = timeout_s, clock
        self.generation_headers = None

    def acquire(self):
        receipt = {"refresh_invocations": 0, "auth_request_invocations": 0, "auth_http_sends": 0, "attempts": []}
        if not self.credentials.valid:
            receipt["refresh_invocations"] = 1

            def once(*args, **kwargs):
                if receipt["auth_request_invocations"]:
                    raise RuntimeError("second auth HTTP send forbidden")
                receipt["auth_request_invocations"] += 1
                before_sends = getattr(self.request, "actual_sends", None)
                if type(before_sends) is not int:
                    raise RuntimeError("auth send counter unavailable")
                kwargs["timeout"] = self.timeout_s
                started = self.clock()
                attempt = {"status": None, "exception_type": None}
                try:
                    response = self.request(*args, **kwargs)
                    attempt["status"] = getattr(response, "status", None)
                    return response
                except Exception as exc:
                    attempt["exception_type"] = type(exc).__name__
                    raise
                finally:
                    receipt["auth_http_sends"] = self.request.actual_sends - before_sends
                    attempt["elapsed_s"] = self.clock() - started
                    receipt["attempts"].append(attempt)

            try:
                self.credentials.refresh(once)
            except Exception as exc:
                failure = TransportFailure("auth_refresh_failed", {"auth": receipt, "attempts": [], "accounting": accounting([])})
                raise failure from exc
        if not self.credentials.valid or not isinstance(self.credentials.token, str) or not self.credentials.token:
            raise TransportFailure("auth_token_unavailable", {"auth": receipt, "attempts": [], "accounting": accounting([])})
        try:
            headers = {}
            self.credentials.apply(headers, token=self.credentials.token)
            headers = {k.lower(): v for k, v in headers.items()}
            if set(headers) - {"authorization", "x-goog-user-project"} or headers.get("authorization") != "Bearer " + self.credentials.token:
                raise ValueError("unexpected credential application headers")
            quota = headers.get("x-goog-user-project")
            if quota is not None and (not isinstance(quota, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", quota)):
                raise ValueError("invalid quota project header")
            receipt["quota_project_sha256"] = hashlib.sha256(quota.encode()).hexdigest() if quota else None
            self.generation_headers = headers
        except Exception as exc:
            raise TransportFailure("auth_header_application_failed", {"auth": receipt, "attempts": [], "accounting": accounting([])}) from exc
        return self.credentials.token, receipt


class BoundedTransport:
    """Plain-session POST sends, immutable payload, finite admission budget.

    Session injection is an OFFLINE testing seam only. Production creates its
    own plain session lazily. ADC refresh never happens inside the retry loop.
    ``normalize_usage`` is caller-injected; no prices or guessed tokens here.
    """
    def __init__(self, endpoint, auth, *, policy=RetryPolicy(), normalize_usage=None,
                 receipt_sink=None, clock=time.monotonic, sleep=time.sleep,
                 offline_session=None, quota_project_id=None,
                 read_timeout_types=(), connect_timeout_types=()):
        url = urlsplit(endpoint)
        if url.scheme != "https" or not url.netloc or url.username or url.password or url.query or url.fragment:
            raise ValueError("HTTPS endpoint without credentials/query/fragment required")
        if quota_project_id is not None and (not isinstance(quota_project_id, str) or
                not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", quota_project_id)):
            raise ValueError("explicit valid quota project ID required")
        self.endpoint, self.auth, self.policy = endpoint, auth, policy
        self.normalize_usage, self.receipt_sink = normalize_usage, receipt_sink
        self.clock, self.sleep = clock, sleep
        self.session = offline_session
        self.quota_project_id = quota_project_id
        self.read_timeout_types = tuple(read_timeout_types)
        self.connect_timeout_types = tuple(connect_timeout_types)
        if not all(isinstance(t, type) and issubclass(t, Exception) for t in self.read_timeout_types + self.connect_timeout_types):
            raise ValueError("explicit transport exception classes required")
        self.invocations = []

    def generate(self, body):
        # Encode only once: caller mutation and retry responses cannot change it.
        if not isinstance(body, dict):
            raise ValueError("JSON request object required")
        encoded = json.dumps(body, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
        return self.generate_bytes(encoded)

    def generate_bytes(self, encoded, *, started_at=None):
        """Preserve native SDK wire bytes without JSON reserialization."""
        def reject_constant(_):
            raise ValueError("nonfinite JSON request value forbidden")

        def parse_float(raw):
            value = float(raw)
            if not math.isfinite(value):
                raise ValueError("nonfinite JSON request value forbidden")
            return value

        if not isinstance(encoded, bytes) or not isinstance(json.loads(encoded, parse_constant=reject_constant, parse_float=parse_float), dict):
            raise ValueError("encoded JSON request object required")
        invocation = {"id": uuid.uuid4().hex, "policy": asdict(self.policy),
                      "endpoint_sha256": hashlib.sha256(self.endpoint.encode()).hexdigest(),
                      "quota_project_sha256": hashlib.sha256(self.quota_project_id.encode()).hexdigest() if self.quota_project_id else None,
                      "payload_sha256": hashlib.sha256(encoded).hexdigest(),
                      "status": "started", "attempts": [], "auth": None}
        self.invocations.append(invocation)
        started = self.clock() if started_at is None else started_at
        if not finite_number(started) or started > self.clock():
            raise ValueError("valid earlier monotonic invocation start required")
        try:
            token, auth_receipt = self.auth.acquire()
            invocation["auth"] = auth_receipt
            applied = getattr(self.auth, "generation_headers", None)
            if applied is not None and applied.get("x-goog-user-project") != self.quota_project_id:
                self._stop(invocation, started, "auth_quota_header_mismatch")
        except TransportFailure as exc:
            invocation["auth"] = exc.invocation.get("auth")
            self._stop(invocation, started, exc.category, exc)
        except Exception as exc:
            self._stop(invocation, started, "auth_setup_failed", exc)
        if self.session is None:
            self.session = plain_session()
        import requests

        for number in range(1, self.policy.max_attempts + 1):
            if self.clock() - started + self.policy.request_timeout_s > self.policy.admission_budget_s:
                self._stop(invocation, started, "admission_budget_exhausted")
            attempt = {"id": invocation["id"] + f"/{number}", "number": number,
                       "payload_sha256": invocation["payload_sha256"], "http_status": None,
                       "actual_send_started": False,
                       "exception_type": None, "raw_usage_counts": {}, "normalized_usage": None,
                       "retryable": False, "backoff_s": None}
            invocation["attempts"].append(attempt)
            attempt_start = self.clock()
            result, original, failure = None, None, None
            try:
                headers = {"Content-Type": "application/json", "Authorization": "Bearer " + token}
                if self.quota_project_id:
                    headers["x-goog-user-project"] = self.quota_project_id
                request = requests.Request("POST", self.endpoint, data=encoded, headers=headers)
                prepared = self.session.prepare_request(request)
                attempt["actual_send_started"] = True
                response = self.session.send(prepared, timeout=self.policy.request_timeout_s, allow_redirects=False)
                safe, result = safe_response(response)
                attempt.update(safe)
                if self.normalize_usage is not None and result is not None:
                    try:
                        attempt["normalized_usage"] = normalized_safe(self.normalize_usage(result))
                    except Exception as exc:
                        attempt["normalizer_exception_type"] = type(exc).__name__
                        original, failure = exc, "usage_normalization_failed"
                if failure is None:
                    if response.status_code != 200:
                        original = HTTPStatusFailure(response.status_code)
                        failure = "http_failure"
                        attempt["retryable"] = response.status_code in TRANSIENT_HTTP
                    elif result is None:
                        original = ResponseContractFailure("provider response is not a JSON object")
                        failure = "response_contract_failed"
            except Exception as exc:
                original, failure = exc, "send_failed"
                attempt["exception_type"] = type(exc).__name__
                attempt["retryable"] = (attempt["actual_send_started"] and
                                        ((isinstance(exc, (requests.exceptions.ReadTimeout,) + self.read_timeout_types) and self.policy.retry_read_timeout)
                                         or (isinstance(exc, (requests.exceptions.ConnectTimeout,) + self.connect_timeout_types) and self.policy.retry_connect_timeout)))
            attempt["elapsed_s"] = self.clock() - attempt_start
            attempt["original_exception_type"] = type(original).__name__ if original is not None else None
            if failure is None:
                attempt["classification"] = "usable_http_response"
            else:
                attempt["classification"] = failure
            stop_category = failure
            if failure is not None and attempt["retryable"] and number < self.policy.max_attempts:
                delay = max(self.policy.backoff_s[number - 1], attempt.get("retry_info_s") or 0)
                if attempt.get("retry_info_invalid"):
                    stop_category = "invalid_retry_info"
                elif delay > self.policy.max_retry_info_s:
                    stop_category = "retry_delay_exceeds_policy"
                elif self.clock() - started + delay + self.policy.request_timeout_s > self.policy.admission_budget_s:
                    stop_category = "admission_budget_exhausted"
                else:
                    stop_category = None
                    attempt["backoff_s"] = delay
            attempt["next_decision"] = ("return_response" if failure is None else
                                        "retry_after_backoff" if stop_category is None else "stop")
            attempt["stop_category"] = stop_category
            # Persist before any backoff or return, including unknown failed usage.
            if self.receipt_sink is not None:
                try:
                    self.receipt_sink(copy.deepcopy(attempt))
                except Exception as exc:
                    self._stop(invocation, started, "receipt_persistence_failed", exc)
            if failure is None:
                invocation.update(status="completed", elapsed_s=self.clock() - started, accounting=accounting(invocation["attempts"]))
                return result
            if stop_category is not None:
                self._stop(invocation, started, stop_category, original)
            try:
                self.sleep(attempt["backoff_s"])
            except Exception as exc:
                self._stop(invocation, started, "backoff_interrupted", exc)
        raise AssertionError("unreachable retry loop")

    def _stop(self, invocation, started, category, original=None):
        invocation.update(status="failed", failure_category=category,
                          elapsed_s=self.clock() - started, accounting=accounting(invocation["attempts"]))
        failure = TransportFailure(category, invocation)
        if original is not None:
            raise failure from original
        raise failure

    def audit(self):
        return copy.deepcopy({"transport_invocations": len(self.invocations),
                              "sdk_or_native_invocations": None,
                              "actual_generation_sends": sum(sum(a["actual_send_started"] for a in i["attempts"]) for i in self.invocations),
                              "invocations": self.invocations,
                              "accounting_scope": "attempt receipts only; do not add invocation summaries again"})


def policy_from_config(config):
    if not isinstance(config, dict):
        raise ValueError("explicit retry policy object required")
    config = dict(config)
    if "backoff_s" in config:
        config["backoff_s"] = tuple(config["backoff_s"])
    return RetryPolicy(**config)


def load_local_adc(path=None):
    """Read explicit/local ADC only: no network-based credential discovery."""
    if path is None:
        path = os.environ.get("GOOGLE_APPLICATION_CREDENTIALS")
    if path is None:
        from google.auth import _cloud_sdk
        path = _cloud_sdk.get_application_default_credentials_path()
    path = Path(path).expanduser()
    raw = json.loads(path.read_text())
    if raw.get("type") not in ("authorized_user", "service_account"):
        raise ValueError("local one-exchange authorized-user/service-account ADC required")
    import google.auth
    credentials, _ = google.auth.load_credentials_from_file(
        str(path), scopes=["https://www.googleapis.com/auth/cloud-platform"])
    return credentials


class ResilientVertexTransport:
    """Lazy project/model/location API compatible with capture's factory seam."""
    def __init__(self, project, model, location, timeout, *, policy, pricing=None,
                 receipt_sink=None, credentials=None, credentials_path=None,
                 quota_project_id=INHERIT_ADC_QUOTA, clock=time.monotonic, sleep=time.sleep):
        if not all(isinstance(x, str) and re.fullmatch(r"[A-Za-z0-9_.:-]+", x) for x in (project, model, location)):
            raise ValueError("explicit valid project/model/location required")
        if not isinstance(policy, RetryPolicy):
            policy = policy_from_config(policy)
        if timeout != policy.request_timeout_s:
            raise ValueError("factory timeout must match frozen retry policy")
        self.project, self.model, self.location = project, model, location
        self.policy, self.pricing, self.receipt_sink = policy, pricing, receipt_sink
        self.credentials, self.credentials_path = credentials, credentials_path
        self.quota_project_id, self.clock, self.sleep = quota_project_id, clock, sleep
        self.delegate = None

    def generate(self, body):
        if self.delegate is None:
            try:
                from .clbench_vertex import normalize_usage, validate_pricing
            except ImportError:
                from clbench_vertex import normalize_usage, validate_pricing
            validate_pricing(self.pricing)
            credentials = self.credentials if self.credentials is not None else load_local_adc(self.credentials_path)
            quota = getattr(credentials, "quota_project_id", None) if self.quota_project_id is INHERIT_ADC_QUOTA else self.quota_project_id
            if quota != getattr(credentials, "quota_project_id", None) or quota not in (None, self.project):
                raise ValueError("ADC quota project must match declared approved project or declared absence")
            host = "aiplatform.googleapis.com" if self.location == "global" else self.location + "-aiplatform.googleapis.com"
            endpoint = (f"https://{host}/v1/projects/{self.project}/locations/{self.location}/"
                        f"publishers/google/models/{self.model}:generateContent")
            def normalize(payload):
                return dict(normalize_usage(payload, self.model, self.pricing), **generation_diagnostics(payload))

            self.delegate = BoundedTransport(endpoint, BoundedADC(credentials, clock=self.clock),
                policy=self.policy, normalize_usage=normalize,
                receipt_sink=self.receipt_sink, quota_project_id=quota, clock=self.clock, sleep=self.sleep)
        return self.delegate.generate(body)

    def audit(self):
        return self.delegate.audit() if self.delegate is not None else {
            "transport_invocations": 0, "actual_generation_sends": 0,
            "sdk_or_native_invocations": None, "invocations": []}


def make_transport_factory(*, policy, pricing=None, receipt_sink=None,
                           credentials=None, credentials_path=None, quota_project_id=INHERIT_ADC_QUOTA):
    """Return capture's (project, model, location, timeout) factory; no I/O."""
    def factory(project, model, location, timeout):
        return ResilientVertexTransport(project, model, location, timeout,
            policy=policy, pricing=pricing, receipt_sink=receipt_sink,
            credentials=credentials, credentials_path=credentials_path,
            quota_project_id=quota_project_id)
    return factory
