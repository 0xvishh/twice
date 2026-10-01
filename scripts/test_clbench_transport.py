"""Offline bounded-transport tests. Every real socket/HTTP adapter is denied."""
import hashlib
import json
import unittest
from unittest.mock import patch

import requests

from scripts.clbench_transport import (
    BoundedADC, BoundedTransport, PlainAuthRequest, RetryPolicy,
    TransportFailure, plain_session,
)


class Clock:
    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def __call__(self):
        return self.now

    def sleep(self, delay):
        self.sleeps.append(delay)
        self.now += delay


class Response:
    def __init__(self, status=200, payload=None):
        self.status_code = status
        self.payload = payload if payload is not None else {"candidates": []}

    def json(self):
        if isinstance(self.payload, Exception):
            raise self.payload
        return self.payload


class Session:
    def __init__(self, responses, clock, duration=0.1):
        self.responses = iter(responses)
        self.clock, self.duration = clock, duration
        self.sends = []
        self.prepare_error = None
        self.on_send = None

    def prepare_request(self, request):
        if self.prepare_error:
            raise self.prepare_error
        return request.prepare()

    def send(self, request, **kwargs):
        self.sends.append((request, kwargs))
        self.clock.now += self.duration
        if self.on_send:
            self.on_send()
        value = next(self.responses)
        if isinstance(value, Exception):
            raise value
        return value


class Auth:
    def __init__(self):
        self.calls = 0

    def acquire(self):
        self.calls += 1
        return "PRIVATE_TOKEN_SENTINEL", {"refresh_invocations": 0, "auth_http_sends": 0}


def usage(payload):
    raw = payload.get("usageMetadata", {})
    inp = raw.get("promptTokenCount")
    out = raw.get("candidatesTokenCount")
    if out is not None:
        out += raw.get("thoughtsTokenCount", 0)
    # SYNTHETIC TEST ONLY numerical quote. No production normalization/prices.
    return {"input_tokens": inp, "output_tokens": out,
            "reasoning_tokens": raw.get("thoughtsTokenCount", 0),
            "cached_input_tokens": raw.get("cachedContentTokenCount", 0),
            "total_tokens": raw.get("totalTokenCount"),
            "cost_usd": (inp + out) / 100 if inp is not None and out is not None else None,
            "private_backend_text": "MUST_NOT_APPEAR"}


def measured(status=200, inp=10, out=2, **extra):
    return Response(status, dict(usageMetadata={"promptTokenCount": inp,
        "candidatesTokenCount": out, "thoughtsTokenCount": 1,
        "cachedContentTokenCount": 2, "totalTokenCount": inp + out + 1}, **extra))


class TransportTests(unittest.TestCase):
    def setUp(self):
        for target in ("socket.socket.connect", "socket.create_connection", "requests.adapters.HTTPAdapter.send"):
            guard = patch(target, side_effect=AssertionError("NETWORK DENIED IN OFFLINE TEST"))
            guard.start()
            self.addCleanup(guard.stop)
        self.clock = Clock()
        self.auth = Auth()
        self.saved = []

    def transport(self, responses, policy=None, duration=0.1, normalizer=usage):
        self.session = Session(responses, self.clock, duration)
        self.t = BoundedTransport("https://example.invalid/generateContent", self.auth,
            policy=policy or RetryPolicy(), normalize_usage=normalizer,
            clock=self.clock, sleep=self.clock.sleep, receipt_sink=self.saved.append,
            offline_session=self.session)
        return self.t

    def test_three_attempts_preserve_identical_wire_payload(self):
        t = self.transport([Response(500), Response(503), measured()])
        body = {"contents": [{"text": "PRIVATE_INPUT_SENTINEL"}], "config": {"temperature": 0}}
        self.session.on_send = lambda: body.update(changed_after_first_send=True)
        t.generate(body)
        wire = [r.body for r, _ in self.session.sends]
        self.assertEqual(len(wire), 3)
        self.assertEqual(wire[0], wire[1]); self.assertEqual(wire[1], wire[2])
        self.assertEqual(self.clock.sleeps, [2, 5])
        self.assertEqual(self.auth.calls, 1)
        self.assertEqual({a['payload_sha256'] for a in self.saved}, {hashlib.sha256(wire[0]).hexdigest()})
        self.assertTrue(all(k['allow_redirects'] is False for _, k in self.session.sends))
        self.assertEqual([a['backoff_s'] for a in self.saved], [2, 5, None])
        self.assertNotIn('PRIVATE_', json.dumps(t.audit()))
        self.assertNotIn('MUST_NOT_APPEAR', json.dumps(t.audit()))

    def test_exhaustion_stops_after_three_sends(self):
        t = self.transport([Response(500)] * 4)
        with self.assertRaises(TransportFailure) as error:
            t.generate({})
        self.assertEqual(len(self.session.sends), 3)
        self.assertEqual(error.exception.invocation['accounting']['actual_generation_sends'], 3)
        self.assertEqual(error.exception.__cause__.status, 500)
        self.assertIsNone(error.exception.invocation['accounting']['usage']['cost_usd']['complete_total'])

    def test_only_declared_http_statuses_retry(self):
        for code in (429, 500, 502, 503, 504):
            with self.subTest(code=code):
                t = self.transport([Response(code), measured()])
                t.generate({})
                self.assertEqual(len(self.session.sends), 2)

    def test_400_schema_auth_and_redirect_never_retry(self):
        for code in (400, 401, 403, 404, 408, 409, 422, 501, 301, 302, 307, 308):
            with self.subTest(code=code):
                t = self.transport([Response(code), measured()])
                with self.assertRaises(TransportFailure):
                    t.generate({})
                self.assertEqual(len(self.session.sends), 1)

    def test_invalid_json_or_nonobject_200_never_retry(self):
        for payload in (ValueError('PRIVATE_RESPONSE'), [], 'PRIVATE_RESPONSE'):
            t = self.transport([Response(200, payload), measured()])
            with self.assertRaises(TransportFailure) as err:
                t.generate({})
            self.assertEqual(err.exception.category, 'response_contract_failed')
            self.assertEqual(len(self.session.sends), 1)
            self.assertNotIn('PRIVATE_RESPONSE', str(err.exception))

    def test_native_wire_nonfinite_json_values_rejected_without_send(self):
        for raw in (b'{"number":NaN}', b'{"number":Infinity}', b'{"number":-Infinity}', b'{"number":1e999}'):
            t = self.transport([measured()])
            with self.assertRaises(ValueError): t.generate_bytes(raw)
            self.assertEqual(len(self.session.sends), 0)

    def test_enormous_retry_info_cannot_erase_known_failed_usage(self):
        detail = {'@type': 'type.googleapis.com/google.rpc.RetryInfo', 'retryDelay': {'seconds': '9' * 400, 'nanos': 0}}
        t = self.transport([measured(500, error={'details': [detail]}), measured()])
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertEqual(err.exception.category, 'invalid_retry_info')
        self.assertEqual(len(self.session.sends), 1)
        self.assertEqual(self.saved[0]['http_status'], 500)
        self.assertEqual(self.saved[0]['raw_usage_counts']['promptTokenCount'], 10)
        self.assertAlmostEqual(self.saved[0]['normalized_usage']['cost_usd'], .13)

    def test_factory_is_lazy_without_credentials_or_provider_io(self):
        from scripts.clbench_transport import make_transport_factory
        with patch('scripts.clbench_transport.load_local_adc', side_effect=AssertionError('NO CREDENTIAL I/O')):
            factory = make_transport_factory(policy=RetryPolicy())
            t = factory('fixture-project', 'fixture-model', 'global', 120)
            self.assertEqual(t.audit()['actual_generation_sends'], 0)
        with self.assertRaises(ValueError): factory('fixture-project', 'fixture-model', 'global', 90)

    def test_actor_nested_diagnostics_preserved_without_prices_or_text(self):
        from scripts.clbench_transport import normalized_safe, generation_diagnostics
        value={'input_tokens':10,'output_tokens':7,'cache_creation_input_tokens':None,
               'metadata':{'candidate_output_tokens':3,'billed_output_tokens':7,'uncached_input_tokens':8,
                           'pricing_quote':'PRIVATE_QUOTE_SENTINEL'}}
        value.update(generation_diagnostics({'modelVersion':'fixture-model-v1','candidates':[
            {'content':{'parts':[{'text':'ordinary','thought':False},{'text':'secret thought','thought':True}]},'finishReason':'STOP'}]}))
        safe=normalized_safe(value)
        self.assertEqual(safe['operation_metadata']['candidate_output_tokens'],3)
        self.assertEqual(safe['operation_metadata']['billed_output_tokens'],7)
        self.assertEqual(safe['operation_metadata']['uncached_input_tokens'],8)
        self.assertEqual(safe['operation_metadata']['candidate_text_chars'],[8])
        self.assertEqual(safe['operation_metadata']['model_version'],'fixture-model-v1')
        self.assertIsNone(safe['cache_creation_input_tokens'])
        self.assertNotIn('PRIVATE_QUOTE_SENTINEL',json.dumps(safe))
        self.assertNotIn('secret thought',json.dumps(safe))

    def test_action_task_or_grade_validation_outside_transport(self):
        payload = {'action': 'invalid', 'reward': 0, 'success': False}
        t = self.transport([Response(200, payload), measured()])
        self.assertEqual(t.generate({}), payload)
        self.assertEqual(len(self.session.sends), 1)

    def test_read_and_connect_timeouts_explicitly_retry(self):
        for kind in (requests.exceptions.ReadTimeout, requests.exceptions.ConnectTimeout):
            t = self.transport([kind('PRIVATE_ERROR'), measured()])
            t.generate({})
            self.assertEqual(len(self.session.sends), 2)
            self.assertEqual(t.audit()['invocations'][0]['accounting']['usage']['input_tokens']['unknown_attempts'], 1)

    def test_timeout_retries_can_be_disabled(self):
        policy = RetryPolicy(retry_read_timeout=False, retry_connect_timeout=False)
        for kind in (requests.exceptions.ReadTimeout, requests.exceptions.ConnectTimeout):
            t = self.transport([kind('PRIVATE_ERROR'), measured()], policy)
            with self.assertRaises(TransportFailure): t.generate({})
            self.assertEqual(len(self.session.sends), 1)

    def test_unknown_network_errors_fail_with_original_cause(self):
        original = requests.exceptions.ConnectionError('PRIVATE_ERROR')
        t = self.transport([original, measured()])
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertIs(err.exception.__cause__, original)
        self.assertNotIn('PRIVATE_ERROR', str(err.exception))
        self.assertNotIn('PRIVATE_ERROR', json.dumps(t.audit()))
        self.assertEqual(len(self.session.sends), 1)

    def test_known_usage_on_failed_response_is_retained_once(self):
        t = self.transport([measured(500, 10, 2), measured(200, 20, 3)])
        t.generate({})
        a = t.audit()['invocations'][0]['accounting']
        self.assertEqual(a['actual_generation_sends'], 2)
        self.assertEqual(a['usage']['input_tokens']['complete_total'], 30)
        self.assertEqual(a['usage']['output_tokens']['complete_total'], 7)
        self.assertAlmostEqual(a['usage']['cost_usd']['complete_total'], .37)
        self.assertEqual(a['raw_usage_subtotals']['promptTokenCount']['known_subtotal'], 30)

    def test_unknown_failed_usage_never_erased_by_success(self):
        t = self.transport([Response(500), measured()])
        t.generate({})
        total = t.audit()['invocations'][0]['accounting']['usage']['cost_usd']
        self.assertEqual(total['unknown_attempts'], 1)
        self.assertAlmostEqual(total['known_subtotal'], .13)
        self.assertIsNone(total['complete_total'])

    def test_no_normalizer_no_invented_price_or_zero_usage(self):
        t = self.transport([measured()], normalizer=None)
        t.generate({})
        a = t.audit()['invocations'][0]['accounting']
        self.assertIsNone(a['usage']['cost_usd']['known_subtotal'])
        self.assertIsNone(a['usage']['input_tokens']['complete_total'])
        self.assertEqual(a['raw_usage_subtotals']['promptTokenCount']['known_subtotal'], 10)

    def test_normalizer_failure_terminal_and_preserves_raw_usage(self):
        def bad(_): raise ValueError('PRIVATE_NORMALIZER')
        t = self.transport([measured(500), measured()], normalizer=bad)
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertEqual(err.exception.category, 'usage_normalization_failed')
        self.assertEqual(len(self.session.sends), 1)
        self.assertEqual(self.saved[0]['raw_usage_counts']['promptTokenCount'], 10)
        self.assertNotIn('PRIVATE_NORMALIZER', json.dumps(t.audit()))

    def test_safe_retry_info_extends_fixed_backoff(self):
        detail = {'@type': 'type.googleapis.com/google.rpc.RetryInfo', 'retryDelay': '7.5s'}
        t = self.transport([Response(429, {'error': {'status': 'RESOURCE_EXHAUSTED', 'message': 'PRIVATE_BACKEND', 'details': [detail]}}), measured()])
        t.generate({})
        self.assertEqual(self.clock.sleeps, [7.5])
        self.assertNotIn('PRIVATE_BACKEND', json.dumps(t.audit()))

    def test_retry_info_duration_object_supported(self):
        detail = {'@type': 'type.googleapis.com/google.rpc.RetryInfo', 'retryDelay': {'seconds': '4', 'nanos': 500000000}}
        t = self.transport([Response(503, {'error': {'details': [detail]}}), measured()])
        t.generate({})
        self.assertEqual(self.clock.sleeps, [4.5])

    def test_unsafe_or_overbudget_delay_stops(self):
        for delay in ('99999s', '-1s', {'seconds': -1}, {'seconds': 1, 'nanos': 10**9}):
            detail = {'@type': 'type.googleapis.com/google.rpc.RetryInfo', 'retryDelay': delay}
            t = self.transport([Response(503, {'error': {'details': [detail]}}), measured()])
            with self.assertRaises(TransportFailure): t.generate({})
            self.assertEqual(len(self.session.sends), 1)

    def test_admission_budget_accounts_backoff_and_next_timeout(self):
        t = self.transport([Response(500), measured()], RetryPolicy(admission_budget_s=130), duration=10)
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertEqual(err.exception.category, 'admission_budget_exhausted')
        self.assertEqual(len(self.session.sends), 1)
        self.assertEqual(self.clock.sleeps, [])

    def test_preflight_budget_allows_zero_paid_sends(self):
        t = self.transport([measured()], RetryPolicy(admission_budget_s=119))
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertEqual(err.exception.invocation['accounting']['actual_generation_sends'], 0)
        self.assertEqual(len(self.session.sends), 0)

    def test_prepare_failure_not_counted_as_send_and_not_retried(self):
        t = self.transport([measured()])
        self.session.prepare_error = requests.exceptions.ReadTimeout('PRIVATE_PREPARE')
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertEqual(err.exception.invocation['accounting']['actual_generation_sends'], 0)
        self.assertEqual(len(self.session.sends), 0)

    def test_receipt_persistence_failure_stops_before_retry(self):
        t = self.transport([Response(500), measured()])
        t.receipt_sink = lambda _: (_ for _ in ()).throw(OSError('PRIVATE_DISK'))
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertEqual(err.exception.category, 'receipt_persistence_failed')
        self.assertEqual(len(self.session.sends), 1)

    def test_plain_session_has_no_hidden_retries_auth_or_proxy(self):
        s = plain_session()
        self.assertFalse(s.trust_env)
        self.assertIsNone(s.auth)
        self.assertEqual(s.hooks['response'], [])
        self.assertEqual(s.get_adapter('https://example.invalid').max_retries.total, 0)
        s.close()

    def test_explicit_quota_project_header_is_preserved_but_not_logged(self):
        session = Session([measured()], self.clock)
        t = BoundedTransport('https://example.invalid/generateContent', self.auth,
            offline_session=session, clock=self.clock, sleep=self.clock.sleep,
            quota_project_id='private-quota-project')
        t.generate({})
        self.assertEqual(session.sends[0][0].headers['x-goog-user-project'], 'private-quota-project')
        self.assertNotIn('private-quota-project', json.dumps(t.audit()))
        with self.assertRaises(ValueError):
            BoundedTransport('https://example.invalid/generateContent', self.auth, quota_project_id='header\ninjection')

    def test_policy_rejects_unbounded_or_bad_inputs(self):
        for kw in ({'max_attempts': 4}, {'max_attempts': True}, {'backoff_s': (1,)},
                   {'request_timeout_s': float('nan')}, {'admission_budget_s': 0},
                   {'retry_read_timeout': 1}):
            with self.assertRaises(ValueError): RetryPolicy(**kw)

    def test_policy_copies_mutable_backoff_input(self):
        values = [2,5]
        policy = RetryPolicy(backoff_s=values)
        values[0] = 999
        self.assertEqual(policy.backoff_s,(2,5))

    def test_auth_refresh_budget_counts_once_and_rejects_second(self):
        class Request:
            actual_sends = 0
            def __call__(self, *args, **kwargs):
                self.actual_sends += 1
                self.timeout = kwargs['timeout']
                return type('AuthResponse', (), {'status': 200})()
        class Credentials:
            valid = False
            token = None
            def apply(self, headers, token=None): headers['authorization'] = 'Bearer ' + (token or self.token)
            def refresh(self, request):
                request('https://example.invalid/token')
                self.valid, self.token = True, 'PRIVATE_TOKEN'
        request = Request(); credentials = Credentials()
        auth = BoundedADC(credentials, request, clock=self.clock)
        token, receipt = auth.acquire()
        self.assertEqual(token, 'PRIVATE_TOKEN')
        self.assertEqual(receipt['auth_http_sends'], 1)
        self.assertEqual(receipt['refresh_invocations'], 1)
        self.assertEqual(request.timeout, 30)
        _, reused = auth.acquire()
        self.assertEqual(reused['auth_http_sends'], 0)
        class MultiCredentials(Credentials):
            valid = False
            def refresh(self, request):
                request('https://example.invalid/token')
                request('https://example.invalid/second')
        request = Request()
        with self.assertRaises(TransportFailure) as err:
            BoundedADC(MultiCredentials(), request, clock=self.clock).acquire()
        self.assertEqual(request.actual_sends, 1)
        self.assertEqual(err.exception.invocation['auth']['auth_http_sends'], 1)

    def test_auth_failure_creates_no_generation_sends(self):
        t = self.transport([measured()])
        def fail(): raise RuntimeError('PRIVATE_AUTH')
        self.auth.acquire = fail
        with self.assertRaises(TransportFailure) as err: t.generate({})
        self.assertEqual(err.exception.category, 'auth_setup_failed')
        self.assertEqual(len(self.session.sends), 0)
        self.assertEqual(t.audit()['actual_generation_sends'], 0)

    def test_plain_auth_invalid_endpoint_sends_nothing(self):
        r = PlainAuthRequest()
        with self.assertRaises(ValueError): r('http://example.invalid/token')
        self.assertEqual(r.actual_sends, 0)


if __name__ == '__main__':
    unittest.main()
