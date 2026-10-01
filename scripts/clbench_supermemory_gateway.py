"""Declared OpenAI-compatible transport to Vertex for the actual local server.

Blocked by default. No ADC client or provider request is created unless both
--allow-paid and a private phase file declaring {"phase":"learn"} permit it.
This preserves native extraction prompts/tools; it does not implement memory.
Embedding routes remain blocked: local embedding artifacts need separate pins.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import threading
import time
from typing import Any

try:
    from scripts.clbench_vertex import normalize_usage, validate_identity, validate_pricing
except ModuleNotFoundError:
    from clbench_vertex import normalize_usage, validate_identity, validate_pricing


class GatewayContractError(ValueError):
    pass


def content_parts(value):
    if value is None:
        return []
    if isinstance(value, str):
        return [{"text": value}]
    if isinstance(value, list) and all(isinstance(p, dict) and p.get("type") == "text"
                                       and isinstance(p.get("text"), str) for p in value):
        return [{"text": p["text"]} for p in value]
    raise GatewayContractError("only the preregistered native text path is supported")


def vertex_request(request, model, max_output_tokens=12000, tool_contexts=None):
    allowed = {"model", "messages", "max_completion_tokens", "max_tokens", "temperature",
               "top_p", "presence_penalty", "frequency_penalty", "tools", "tool_choice",
               "response_format", "stream", "n", "stop", "serviceTier", "service_tier"}
    if any(value is not None for key, value in request.items() if key not in allowed):
        raise GatewayContractError("unknown native option requires an explicit transport contract")
    if request.get("n", 1) != 1 or request.get("stream"):
        raise GatewayContractError("only one non-streaming candidate is verified")
    for key in ("serviceTier", "service_tier"):
        if request.get(key) not in (None, "auto", "default", "flex"):
            raise GatewayContractError("unsupported native scheduling tier")
    # Declared scheduling-only adaptation: Vertex Standard PayGo, no flex discount.
    if request.get("model") != model:
        raise GatewayContractError("requested extraction model differs from fixed model")
    if not isinstance(request.get("messages"), list) or not request["messages"]:
        raise GatewayContractError("nonempty native messages required")
    unsupported = {"logprobs", "top_logprobs", "seed", "audio", "modalities",
                   "parallel_tool_calls", "prediction", "store", "reasoning_effort"}
    if any(request.get(k) not in (None, False) for k in unsupported):
        raise GatewayContractError("unsupported generation option; no silent approximation")
    system, contents, tool_names = [], [], {}
    for message in request["messages"]:
        role = message.get("role")
        if role in {"system", "developer"}:
            system.extend(content_parts(message.get("content")))
            continue
        if role == "tool":
            name = tool_names.get(message.get("tool_call_id"))
            if name is None:
                raise GatewayContractError("tool result lacks an earlier observed call identity")
            # Preserve the original tool output text, without interpreting hidden metadata.
            parts = [{"functionResponse": {"name": name, "response": {
                "content": message.get("content")}}}]
            mapped = "user"
        elif role in {"user", "assistant"}:
            mapped = "model" if role == "assistant" else "user"
            parts = content_parts(message.get("content"))
            for call in message.get("tool_calls", []):
                if role != "assistant" or call.get("type") != "function":
                    raise GatewayContractError("unsupported native tool call")
                function = call["function"]
                args = json.loads(function["arguments"])
                if not isinstance(args, dict):
                    raise GatewayContractError("tool arguments must be an object")
                tool_names[call["id"]] = function["name"]
                parts.append({"functionCall": {"name": function["name"], "args": args}})
            calls = message.get("tool_calls", [])
            context = (tool_contexts or {}).get(calls[0]["id"]) if calls else None
            if context is not None:
                def identities(items):
                    return [(c["id"], c["function"]["name"], json.loads(c["function"]["arguments"]))
                            for c in items]
                if identities(calls) != identities(context["tool_calls"]) or "".join(
                        p["text"] for p in content_parts(message.get("content"))) != context["text"]:
                    raise GatewayContractError("native continuation changed signed response content")
                # Replay exactly the provider's original content-part order and
                # signatures. The engine still determines all calls and results.
                parts = copy.deepcopy(context["vertex_parts"])
        else:
            raise GatewayContractError("unsupported native message role")
        if not parts:
            raise GatewayContractError("empty native message cannot be dropped")
        contents.append({"role": mapped, "parts": parts})
    limit = request.get("max_completion_tokens", request.get("max_tokens", max_output_tokens))
    if type(limit) is not int or not 0 < limit <= max_output_tokens:
        raise GatewayContractError("request exceeds frozen extraction output budget")
    generation = {"maxOutputTokens": limit}
    if request.get("temperature") is not None:
        generation["temperature"] = request["temperature"]
    if request.get("top_p") is not None:
        generation["topP"] = request["top_p"]
    if request.get("stop") is not None:
        stop = request["stop"]
        stop = [stop] if isinstance(stop, str) else stop
        if not isinstance(stop, list) or not all(isinstance(s, str) for s in stop):
            raise GatewayContractError("unsupported stop sequence shape")
        generation["stopSequences"] = stop
    for key in ("presence_penalty", "frequency_penalty"):
        if request.get(key) not in (None, 0):
            raise GatewayContractError("unsupported sampling penalty")
    result = {"contents": contents, "generationConfig": generation}
    if system:
        result["systemInstruction"] = {"parts": system}
    declarations = []
    for tool in request.get("tools", []):
        if tool.get("type") != "function":
            raise GatewayContractError("unsupported tool type")
        function = tool["function"]
        declaration = {"name": function["name"], "parametersJsonSchema": function.get("parameters", {})}
        if function.get("description") is not None:
            declaration["description"] = function["description"]
        declarations.append(declaration)
    if declarations:
        result["tools"] = [{"functionDeclarations": declarations}]
        choice = request.get("tool_choice", "auto")
        config = {"mode": {"auto": "AUTO", "none": "NONE", "required": "ANY"}.get(choice)
                  if isinstance(choice, str) else "ANY"}
        if isinstance(choice, dict):
            config["allowedFunctionNames"] = [choice["function"]["name"]]
        if config["mode"] is None:
            raise GatewayContractError("unsupported tool selection")
        result["toolConfig"] = {"functionCallingConfig": config}
    formatting = request.get("response_format")
    if formatting:
        generation["responseMimeType"] = "application/json"
        if formatting.get("type") == "json_schema":
            generation["responseJsonSchema"] = formatting["json_schema"]["schema"]
        elif formatting.get("type") != "json_object":
            raise GatewayContractError("unsupported response format")
    return result


def openai_response(payload, model, usage, tool_contexts=None):
    candidates = payload.get("candidates") or []
    if not candidates:
        raise GatewayContractError("provider response lacks a candidate; do not fabricate one")
    candidate = candidates[0]
    if candidate.get("finishReason") not in {"STOP", "MAX_TOKENS"}:
        raise GatewayContractError("blocked or unknown provider completion cannot become success")
    parts = candidate.get("content", {}).get("parts", [])
    if any("functionCall" in p and p.get("thoughtSignature") for p in parts) and tool_contexts is None:
        raise GatewayContractError("signed tool continuations need a separately verified native contract")
    if any(not ("text" in p or "functionCall" in p) for p in parts):
        raise GatewayContractError("unverified provider output type")
    if any(p.get("thought") and "functionCall" in p for p in parts):
        raise GatewayContractError("unverified thought/function-call output")
    text = "".join(p.get("text", "") for p in parts if not p.get("thought"))
    transport_id = payload.get("responseId") or f"transport-{secrets.token_hex(16)}"
    calls = [{"id": f"vertex-{transport_id}-{i}", "type": "function",
              "function": {"name": p["functionCall"]["name"],
                           "arguments": json.dumps(p["functionCall"].get("args", {}))}}
             for i, p in enumerate(parts) if "functionCall" in p]
    message: dict[str, Any] = {"role": "assistant", "content": text or None}
    if not text and not calls:
        raise GatewayContractError("empty provider completion cannot become success")
    if calls:
        message["tool_calls"] = calls
        if tool_contexts is not None:
            context = {"tool_calls": copy.deepcopy(calls), "text": text,
                       "vertex_parts": copy.deepcopy([p for p in parts if not p.get("thought")])}
            for call in calls:
                tool_contexts[call["id"]] = context
    finish = "tool_calls" if calls else "length" if candidate.get("finishReason") == "MAX_TOKENS" else "stop"
    response = {"id": transport_id, "object": "chat.completion",
                "created": int(time.time()), "model": payload.get("modelVersion", model),
                "choices": [{"index": 0, "message": message, "finish_reason": finish}]}
    if usage["input_tokens"] is not None and usage["output_tokens"] is not None:
        response["usage"] = {"prompt_tokens": usage["input_tokens"], "completion_tokens": usage["output_tokens"],
                             "total_tokens": usage.get("total_tokens") if usage.get("total_tokens") is not None
                             else usage["input_tokens"] + usage["output_tokens"],
                             "prompt_tokens_details": {"cached_tokens": usage["cached_input_tokens"]},
                             "completion_tokens_details": {"reasoning_tokens": usage["reasoning_tokens"]}}
    return response


class Gateway:
    def __init__(self, project, model, key, audit_path, phase_path, *, pricing=None,
                 allow_paid=False, max_output_tokens=12000, transport=None, capture_dir=None):
        validate_identity(project, model, "global", "supermemory-local")
        validate_pricing(pricing)
        if allow_paid and pricing is None:
            raise GatewayContractError("explicit pricing quote required before provider requests")
        self.project, self.model, self.key = project, model, key
        self.audit_path, self.phase_path = Path(audit_path), Path(phase_path)
        self.pricing, self.allow_paid, self.max_output_tokens = pricing, allow_paid, max_output_tokens
        self.transport, self.lock = transport, threading.Lock()
        self.capture_dir = None if capture_dir is None else Path(capture_dir)
        self.tool_contexts = {}
        self.halted = False
        self.send_context = threading.local()

    def ensure_transport(self):
        if self.transport is not None:
            return
        import google.auth
        from google.auth.transport.requests import AuthorizedSession
        from requests.adapters import HTTPAdapter
        owner = self

        class MeteredAdapter(HTTPAdapter):
            def send(self, prepared, **kwargs):
                if not prepared.url.endswith(f"/publishers/google/models/{owner.model}:generateContent"):
                    raise GatewayContractError("unexpected model transport endpoint")
                context = owner.send_context
                context.actual_sends += 1
                owner.audit({"event": "http_send", "request_id": context.request_id,
                             "phase": context.phase, "provider_requests": 1})
                return super().send(prepared, **kwargs)

        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        session = AuthorizedSession(credentials, max_refresh_attempts=0)
        session.mount("https://", MeteredAdapter(max_retries=0))
        self.transport = session

    def capture(self, request):
        if self.capture_dir is None:
            return
        # Native prompt payloads stay private. Never capture headers or bearer keys.
        path = self.capture_dir / f"native-{secrets.token_hex(12)}.json"
        with path.open("x") as f:
            os.chmod(path, 0o600)
            json.dump(request, f)

    def audit(self, event):
        with self.lock, self.audit_path.open("a") as f:
            f.write(json.dumps(event) + "\n")

    def generate(self, request):
        with self.lock:
            body = vertex_request(request, self.model, self.max_output_tokens, self.tool_contexts)
        phase = json.loads(self.phase_path.read_text()).get("phase") if self.phase_path.exists() else "blocked"
        if not self.allow_paid or phase != "learn" or self.halted:
            self.audit({"status": "blocked", "phase": phase, "provider_requests": 0})
            raise PermissionError("provider generation blocked until preregistered learning is permitted")
        started = time.perf_counter()
        url = (f"https://aiplatform.googleapis.com/v1/projects/{self.project}/locations/global/"
               f"publishers/google/models/{self.model}:generateContent")
        request_id = secrets.token_hex(16)
        self.send_context.request_id, self.send_context.phase = request_id, phase
        self.send_context.actual_sends = 0
        event = {"event": "completion_result", "request_id": request_id,
                 "phase": phase, "model": self.model, "provider_requests": 0,
                 "native_service_tier": request.get("serviceTier", request.get("service_tier")),
                 "provider_service_tier": "standard_paygo",
                 "request_sha256": hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()}
        try:
            self.ensure_transport()
            response = self.transport.post(url, json=body, timeout=120, allow_redirects=False)
            event["http_status"] = response.status_code
            if self.capture_dir is not None:
                path = self.capture_dir / f"provider-response-{request_id}.json"
                with path.open("x") as captured:
                    os.chmod(path, 0o600)
                    captured.write(response.text)
            if response.status_code != 200:
                raise RuntimeError(f"provider HTTP {response.status_code}")
            payload = response.json()
            usage = normalize_usage(payload, self.model, self.pricing)
            event.update(status="observed", usage=usage, model_version=payload.get("modelVersion"),
                         seconds=time.perf_counter() - started,
                         actual_http_requests=self.send_context.actual_sends)
            if usage["input_tokens"] is None or usage["output_tokens"] is None or usage["cost_usd"] is None:
                raise GatewayContractError("measured usage or exact-unit price missing; stop comparator")
            with self.lock:
                result = openai_response(payload, self.model, usage, self.tool_contexts)
            self.audit(event)
            return result
        except Exception as exc:
            self.halted = True  # stop native retries after a provider/contract failure
            # A response-schema conversion error after measured usage retains that usage.
            if "usage" not in event:
                event.update(status="provider_failure", exception_type=type(exc).__name__,
                             usage=None, seconds=time.perf_counter() - started,
                             actual_http_requests=self.send_context.actual_sends)
            else:
                event.update(status="conversion_failure", exception_type=type(exc).__name__)
            self.audit(event)
            raise


def serve(gateway, port):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path != "/__twice_setup_status" or not secrets.compare_digest(
                    self.headers.get("Authorization", ""), f"Bearer {gateway.key}"):
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"generation_enabled": gateway.allow_paid,
                                        "embedding_enabled": False, "model": gateway.model}).encode())

        def do_POST(self):
            if not secrets.compare_digest(self.headers.get("Authorization", ""), f"Bearer {gateway.key}"):
                self.send_error(401)
                return
            if self.path != "/v1/chat/completions":
                # No fake embeddings, hosted fallback, or unaccounted alternate endpoint.
                self.send_error(503, "endpoint blocked for setup")
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 8_000_000:
                    raise GatewayContractError("request size outside declared limit")
                request = json.loads(self.rfile.read(size))
                gateway.capture(request)
                if request.get("stream"):
                    raise GatewayContractError("streaming needs a separately verified transport contract")
                result = gateway.generate(request)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())
            except Exception as exc:
                self.send_response(503 if isinstance(exc, PermissionError) else 502)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"type": type(exc).__name__,
                                                        "message": "see private request audit"}}).encode())
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(json.dumps({"listen": f"127.0.0.1:{server.server_port}", "generation_enabled": gateway.allow_paid,
                      "embedding_enabled": False}), flush=True)
    server.serve_forever()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--project", default="practical-now-504810-c1")
    p.add_argument("--model", default="gemini-3.8-flash")
    p.add_argument("--port", type=int, default=0)
    p.add_argument("--key-file", required=True, type=Path)
    p.add_argument("--phase-file", required=True, type=Path)
    p.add_argument("--audit", required=True, type=Path)
    p.add_argument("--pricing-file", type=Path)
    p.add_argument("--max-output-tokens", type=int, default=12000)
    p.add_argument("--allow-paid", action="store_true")
    p.add_argument("--capture-native-requests", type=Path,
                   help="private directory for actual native request-contract setup only")
    args = p.parse_args()
    if args.allow_paid and args.pricing_file is None:
        p.error("paid generation requires a frozen explicit pricing quote")
    pricing = json.loads(args.pricing_file.read_text()) if args.pricing_file else None
    if args.capture_native_requests is not None:
        capture = args.capture_native_requests.resolve()
        # Archived scripts live under a private gate's sources/ directory. Its
        # parent is not a checkout; inspect the capture destination's actual
        # Git ancestors so an archive remains usable without permitting logs
        # inside any real checkout (including .git-file worktrees).
        if any((parent / '.git').exists() for parent in (capture, *capture.parents)):
            p.error("native request captures must remain outside the source checkout")
        capture.mkdir(parents=True, exist_ok=True, mode=0o700)
    gateway = Gateway(args.project, args.model, args.key_file.read_text().strip(), args.audit,
                      args.phase_file, pricing=pricing, allow_paid=args.allow_paid,
                      max_output_tokens=args.max_output_tokens, capture_dir=args.capture_native_requests)
    serve(gateway, args.port)


if __name__ == "__main__":
    main()
