"""Offline comparator transport checks. No native/provider calls or score claims."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from scripts.clbench_supermemory_gateway import Gateway, GatewayContractError, vertex_request, openai_response
from scripts.clbench_vertex import normalize_usage

MODEL = "gemini-3.8-flash"
QUOTE = {"input_per_million": 1, "output_per_million": 2,
         "cached_input_per_million": .1, "source": "TEST ONLY synthetic prices"}

def request():
    return {"model": MODEL, "messages": [{"role": "system", "content": "native extractor"},
            {"role": "user", "content": "ordinary trajectory/error"}], "max_tokens": 2048}

def payload(reason="STOP"):
    return {"responseId": "offline-test", "modelVersion": MODEL,
            "candidates": [{"content": {"parts": [{"text": "native result"}]}, "finishReason": reason}],
            "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10,
                              "thoughtsTokenCount": 5, "cachedContentTokenCount": 40, "totalTokenCount": 115}}

class Transport:
    def __init__(self, response): self.response, self.calls = response, []
    def post(self, url, **kwargs):
        self.calls.append((url, kwargs))
        result = self.response
        class Response:
            status_code = 200
            def json(self): return result
        return Response()

class SupermemoryContractTests(unittest.TestCase):
    def test_prompt_roles_text_schema_and_stop_preserved(self):
        value = request()
        schema = {"type": "object", "properties": {"x": {"type": "string"}}, "additionalProperties": False}
        value["response_format"] = {"type": "json_schema", "json_schema": {"schema": schema, "strict": True}}
        value["stop"] = ["END"]
        out = vertex_request(value, MODEL)
        self.assertEqual(out["systemInstruction"]["parts"], [{"text": "native extractor"}])
        self.assertEqual(out["contents"][0]["parts"], [{"text": "ordinary trajectory/error"}])
        self.assertEqual(out["generationConfig"]["responseJsonSchema"], schema)
        self.assertEqual(out["generationConfig"]["stopSequences"], ["END"])

    def test_tool_identity_and_response_preserved(self):
        value = request()
        value["messages"] += [{"role": "assistant", "content": None, "tool_calls": [
            {"id": "native-id", "type": "function", "function": {"name": "lookup", "arguments": '{"x":1}'}}]},
            {"role": "tool", "tool_call_id": "native-id", "content": "actual failure"}]
        out = vertex_request(value, MODEL)
        self.assertEqual(out["contents"][-1]["parts"], [{"functionResponse": {"name": "lookup", "response": {"content": "actual failure"}}}])
        value["messages"][-1]["tool_call_id"] = "unobserved"
        with self.assertRaises(GatewayContractError): vertex_request(value, MODEL)

    def test_reject_model_budget_unknown_and_streaming(self):
        for change in ({"model": "other"}, {"max_tokens": 2049}, {"stream": True}, {"n": 2}, {"unmapped": 1}):
            value = request(); value.update(change)
            with self.assertRaises(GatewayContractError): vertex_request(value, MODEL, max_output_tokens=2048)

    def test_observed_native_budget_and_flex_are_declared(self):
        value = request(); value.update(max_tokens=12000, serviceTier="flex")
        out = vertex_request(value, MODEL)
        self.assertEqual(out["generationConfig"]["maxOutputTokens"], 12000)
        self.assertNotIn("serviceTier", out)  # explicit Standard PayGo adaptation

    def test_signed_tool_continuation_preserves_exact_parts(self):
        value = payload()
        parts = [{"text": "native explanation"},
                 {"functionCall": {"name": "lookup", "args": {"x": 1}}, "thoughtSignature": "opaque-test-signature"}]
        value["candidates"][0]["content"]["parts"] = parts
        contexts = {}
        out = openai_response(value, MODEL, normalize_usage(value, MODEL), contexts)
        message = out["choices"][0]["message"]
        follow = request(); follow["messages"].append(message)
        follow["messages"].append({"role": "tool", "tool_call_id": message["tool_calls"][0]["id"], "content": "actual result"})
        translated = vertex_request(follow, MODEL, tool_contexts=contexts)
        self.assertEqual(translated["contents"][-2]["parts"], parts)
        message["tool_calls"][0]["function"]["arguments"] = '{"x":2}'
        with self.assertRaises(GatewayContractError): vertex_request(follow, MODEL, tool_contexts=contexts)

    def test_blocked_and_frozen_never_call_provider(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); phase = root / "phase.json"; audit = root / "audit.jsonl"
            transport = Transport(payload())
            for allow, state in ((False, "learn"), (True, "frozen"), (True, "blocked")):
                phase.write_text(json.dumps({"phase": state}))
                gateway = Gateway("practical-now-504810-c1", MODEL, "offline-key", audit, phase,
                                  pricing=QUOTE, allow_paid=allow, transport=transport)
                with self.assertRaises(PermissionError): gateway.generate(request())
            self.assertEqual(transport.calls, [])
            self.assertTrue(all(e["provider_requests"] == 0 for e in map(json.loads, audit.read_text().splitlines())))

    def test_usage_cache_and_reasoning_once(self):
        usage = normalize_usage(payload(), MODEL, QUOTE)
        self.assertEqual(usage["output_tokens"], 15)
        self.assertAlmostEqual(usage["cost_usd"], .000094)
        out = openai_response(payload(), MODEL, usage)
        self.assertEqual(out["usage"]["total_tokens"], 115)
        self.assertEqual(out["usage"]["completion_tokens"], 15)
        self.assertEqual(out["usage"]["prompt_tokens_details"]["cached_tokens"], 40)

    def test_missing_usage_is_unknown(self):
        value = payload(); value.pop("usageMetadata")
        usage = normalize_usage(value, MODEL, QUOTE)
        self.assertIsNone(usage["input_tokens"]); self.assertIsNone(usage["cost_usd"])
        self.assertNotIn("usage", openai_response(value, MODEL, usage))

    def test_conversion_failure_keeps_measured_cost_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); phase = root / "phase"; audit = root / "audit"
            phase.write_text('{"phase":"learn"}')
            transport = Transport(payload("SAFETY"))
            gateway = Gateway("practical-now-504810-c1", MODEL, "offline-key", audit, phase,
                              pricing=QUOTE, allow_paid=True, transport=transport)
            with self.assertRaises(GatewayContractError): gateway.generate(request())
            events = list(map(json.loads, audit.read_text().splitlines()))
            self.assertEqual(len(events), 1); self.assertEqual(len(transport.calls), 1)
            self.assertEqual(events[0]["status"], "conversion_failure")
            self.assertAlmostEqual(events[0]["usage"]["cost_usd"], .000094)

    def test_empty_blocked_or_signed_calls_fail(self):
        for value in ({"candidates": []}, payload("SAFETY"), {"candidates": [{"finishReason": "STOP", "content": {"parts": []}}]},
                      {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"functionCall": {"name": "x"}, "thoughtSignature": "opaque"}]}}]}):
            with self.assertRaises(GatewayContractError): openai_response(value, MODEL, normalize_usage(value, MODEL))

    def test_raw_http_send_meter_no_redirect_or_refresh_retry(self):
        import requests
        from google.auth.credentials import AnonymousCredentials
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); phase = root / 'phase'; audit = root / 'audit'
            phase.write_text('{"phase":"learn"}')
            response = requests.Response(); response.status_code = 200
            response._content = json.dumps(payload()).encode()
            gateway = Gateway('practical-now-504810-c1', MODEL, 'offline-key', audit, phase,
                              pricing=QUOTE, allow_paid=True)
            with patch('google.auth.default', return_value=(AnonymousCredentials(), None)), \
                    patch('requests.adapters.HTTPAdapter.send', return_value=response) as sends:
                gateway.generate(request())
            self.assertEqual(sends.call_count, 1)
            events = list(map(json.loads, audit.read_text().splitlines()))
            self.assertEqual(sum(e['provider_requests'] for e in events), 1)
            self.assertEqual([e['event'] for e in events], ['http_send', 'completion_result'])
            self.assertEqual(events[-1]['actual_http_requests'], 1)
            self.assertEqual(gateway.transport._max_refresh_attempts, 0)
            self.assertEqual(gateway.transport.get_adapter('https://').max_retries.total, 0)

    def test_failure_latches_native_retry_before_next_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); phase = root / 'phase'; audit = root / 'audit'
            phase.write_text('{"phase":"learn"}')
            transport = Transport(payload('SAFETY'))
            gateway = Gateway('practical-now-504810-c1', MODEL, 'offline-key', audit, phase,
                              pricing=QUOTE, allow_paid=True, transport=transport)
            with self.assertRaises(GatewayContractError): gateway.generate(request())
            with self.assertRaises(PermissionError): gateway.generate(request())
            self.assertEqual(len(transport.calls), 1)

if __name__ == "__main__": unittest.main()
