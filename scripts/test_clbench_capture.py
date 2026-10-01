"""Synthetic exact-input/forwarding/frozen-state checks; no provider calls."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from scripts.clbench_capture import CaptureContractError, digest, reconcile_capture_usage, wrap_system
from scripts import clbench_capture as capture_module

SOURCE = Path('/private/tmp/twice-clbench-source')


class Transport:
    def __init__(self):
        self.requests = []

    def generate(self, body):
        self.requests.append(copy.deepcopy(body))
        return {'candidates': [{'content': {'parts': [{'text': '{"move":"hold"}'}]}}],
                'usageMetadata': {'promptTokenCount': 9, 'candidatesTokenCount': 3,
                                  'totalTokenCount': 12}, 'modelVersion': 'TEST_ONLY'}


@unittest.skipUnless(SOURCE.exists(), 'pinned native interface required')
class CaptureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if importlib.util.find_spec('litellm') is None:
            sys.modules['litellm'] = types.ModuleType('litellm')
        from scripts.clbench_vertex import make_system_class
        cls.System = make_system_class(SOURCE)
        from src.interface import Query
        from pydantic import BaseModel

        class Action(BaseModel):
            move: str

        cls.Query, cls.Action = Query, Action

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)

    def query(self, prompt='TEST ONLY ordinary request', instance='TEST_ONLY:1'):
        return self.Query(prompt=prompt, response_schema=self.Action, instance_id=instance,
                          instance_index=0, metadata={'hidden_gold': 'MUST_NOT_ENTER_REQUEST'})

    def system(self, arm='none', transport=None, bridge=None):
        obj = self.System(project='TEST_ONLY', model='TEST_ONLY',
            environment_lineage='TEST_ONLY', output_dir=self.root / 'system',
            transport=transport if transport is not None else Transport(), arm=arm, bridge=bridge)
        obj.reset()
        return obj

    def record(self, obj, response):
        ref = response.metadata['actor_input_capture']
        path = obj.actor_input_capture.directory / ref['request_file']
        import hashlib
        self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), ref['request_file_sha256'])
        return json.loads(path.read_text())

    def test_none_exact_forwarding_private_modes_and_no_hidden_metadata(self):
        transport = Transport()
        obj = self.system(transport=transport)
        old = obj.snapshot()
        wrap_system(obj, capture_dir=self.root / 'capture')
        with patch.object(socket.socket, 'connect', side_effect=AssertionError('network denied')):
            response = obj.respond(self.query())
        record = self.record(obj, response)
        self.assertEqual(record['request_body'], transport.requests[0])
        self.assertEqual(record['request_body_sha256'], digest(transport.requests[0]))
        self.assertNotIn('MUST_NOT_ENTER_REQUEST', json.dumps(record))
        self.assertEqual(record['ordinary_interventions'], [])
        self.assertEqual(record['direct_context'], '')
        self.assertEqual(obj.snapshot(), old)
        self.assertEqual(len(obj.usage_records), 1)
        self.assertEqual(os.stat(obj.actor_input_capture.directory).st_mode & 0o777, 0o700)
        for path in obj.actor_input_capture.directory.iterdir():
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_exact_advice_and_bridge_results_without_reconstructing_origin(self):
        class Bridge:
            def call(self, operation, **fields):
                return {'context': 'Uncertain observed method.', 'usage_events': [],
                        'audit': {'delivered_ids': ['TEST_ONLY']}} if operation == 'retrieve' else {}
        obj = self.system(arm='v2', bridge=Bridge())
        state = obj.snapshot()
        obj.restore(state, frozen=True)
        wrap_system(obj, capture_dir=self.root / 'capture')
        response = obj.respond(self.query())
        record = self.record(obj, response)
        self.assertEqual(record['direct_context'], 'Uncertain observed method.')
        self.assertEqual(response.metadata['ordinary_interventions'],
            [{'kind': 'advice', 'content': 'Uncertain observed method.', 'position': 'before_action'}])
        self.assertEqual(record['retrieval_results'][0]['audit']['delivered_ids'], ['TEST_ONLY'])
        self.assertEqual(record['captured_learning_origins'], [])
        self.assertNotIn('learning_provenance', record['ordinary_interventions'][0])
        self.assertEqual(obj.snapshot(), state)

    def test_frozen_icl_history_exactly_present_separate_from_direct_advice(self):
        obj = self.system(arm='icl')
        obj.messages = [{'role': 'user', 'parts': [{'text': 'TEST ONLY earlier training'}]}]
        state = obj.snapshot()
        obj.restore(state, frozen=True)
        wrap_system(obj, capture_dir=self.root / 'capture')
        response = obj.respond(self.query())
        record = self.record(obj, response)
        self.assertEqual(record['frozen_training_history'], state['messages'])
        self.assertEqual(record['conversation_prefix'], state['messages'])
        self.assertEqual(record['ordinary_interventions'], [])
        self.assertEqual(response.metadata['frozen_history_message_count'], 1)
        self.assertEqual(obj.snapshot(), state)

    def test_belief_origin_is_exact_mechanical_link_without_success_claim(self):
        from scripts.grounded_beliefs import GroundedBeliefs
        memory = GroundedBeliefs('TEST_ONLY')
        memory.begin('TEST_ONLY:earlier')
        memory.observe('turn-1', 'TEST ONLY spectrum method', {'move': 'hold'},
                       'TEST ONLY report recorded; correctness unknown', complete=True)
        result = memory.finish({'updates': [{'operation': 'upsert', 'id': 'method',
            'kind': 'caution', 'applicability': 'spectrum method',
            'text': 'The earlier spectrum report was recorded, not verified correct.',
            'evidence': [{'turn_id': 'turn-1', 'field': 'observation', 'quote': 'correctness unknown'}],
            'steps': []}]})
        self.assertEqual(len(result['accepted']), 1)

        class Bridge:
            def call(self, operation, **fields):
                if operation != 'retrieve':
                    return {}
                retrieved = memory.retrieve(fields['prompt'])
                return {'context': retrieved['context'], 'usage_events': [],
                        'audit': {'delivered_ids': retrieved['delivered_ids']}}

        obj = self.system(arm='v2', bridge=Bridge())
        obj.beliefs = memory
        old = copy.deepcopy(memory.snapshot())
        wrap_system(obj, capture_dir=self.root / 'capture')
        response = obj.respond(self.query('TEST ONLY spectrum method'))
        record = self.record(obj, response)
        origin, = record['captured_learning_origins']
        evidence, = origin['evidence']
        self.assertEqual(evidence['native_instance_id'], 'TEST_ONLY:earlier')
        self.assertEqual(evidence['instance_span_index'], 0)
        self.assertEqual(evidence['quote'], 'correctness unknown')
        self.assertEqual(origin['revision'], memory.entries['method']['revision'])
        self.assertEqual(memory.snapshot(), old)
        self.assertIn('does not establish truth or reuse', origin['claim_status'])

    def test_auxiliary_writer_invocation_not_mislabeled_actor(self):
        obj = wrap_system(self.system(), capture_dir=self.root / 'capture')
        body = {'systemInstruction': {'parts': [{'text': 'TEST ONLY writer'}]},
                'contents': [{'role': 'user', 'parts': [{'text': 'TEST ONLY summary'}]}],
                'generationConfig': {}}
        obj.transport.generate(body)
        record = json.loads((obj.actor_input_capture.directory / 'request-000001.json').read_text())
        self.assertEqual(record['kind'], 'learning_or_auxiliary')
        self.assertNotIn('ordinary_interventions', record)
        self.assertEqual(obj.usage_records, [])  # Capture does not own usage accounting.

    def test_provider_failure_preserves_input_once_without_retry_or_raw_error(self):
        class Failure(Transport):
            def generate(self, body):
                self.requests.append(copy.deepcopy(body))
                raise RuntimeError('SECRET_TEST_BACKEND_MESSAGE')
        delegate = Failure()
        obj = wrap_system(self.system(transport=delegate), capture_dir=self.root / 'capture')
        with self.assertRaises(Exception):
            obj.respond(self.query())
        self.assertEqual(len(delegate.requests), 1)
        self.assertIsNone(obj.actor_input_capture.active)
        self.assertIsNone(obj.usage_records[0]['cost_usd'])
        failure = (obj.actor_input_capture.directory / 'failure-000001.json').read_text()
        self.assertNotIn('SECRET_TEST_BACKEND_MESSAGE', failure)
        self.assertEqual(json.loads(failure)['billable_usage'], None)

    def test_no_provider_factory_or_generation_at_wrap(self):
        obj = self.system()
        obj.transport = None
        factory = unittest.mock.Mock(side_effect=AssertionError('factory must stay lazy'))
        wrap_system(obj, capture_dir=self.root / 'capture', transport_factory=factory)
        factory.assert_not_called()
        self.assertEqual(list(obj.actor_input_capture.directory.iterdir()), [])

    def test_initialization_failure_preserved_before_generation_invocation(self):
        obj = self.system()
        obj.transport = None
        wrap_system(obj, capture_dir=self.root / 'capture',
                    transport_factory=lambda *args: (_ for _ in ()).throw(RuntimeError('TEST_ONLY_SETUP')))
        with self.assertRaises(Exception):
            obj.respond(self.query())
        failure = json.loads((obj.actor_input_capture.directory / 'failure-000001.json').read_text())
        self.assertFalse(failure['delegate_generation_invoked'])
        self.assertIsNone(obj.actor_input_capture.active)

    def test_post_response_capture_failure_retains_known_payload_without_second_call(self):
        delegate = Transport()
        obj = wrap_system(self.system(transport=delegate), capture_dir=self.root / 'capture')
        write = capture_module.private_write

        def fail_response(path, value):
            if Path(path).name.startswith('response-'):
                raise OSError('TEST ONLY disk unavailable')
            return write(path, value)

        with patch.object(capture_module, 'private_write', side_effect=fail_response):
            with self.assertRaises(Exception):
                obj.respond(self.query())
        self.assertEqual(len(delegate.requests), 1)
        completed, = obj.actor_input_capture.completed_responses
        self.assertEqual(completed['response']['usageMetadata']['promptTokenCount'], 9)
        self.assertFalse(completed['capture_persisted'])
        self.assertIsNone(obj.actor_input_capture.active)
        self.assertEqual(len(obj.usage_records), 1)
        self.assertIsNone(obj.usage_records[0]['cost_usd'])  # Reconcile with retained payload.
        reconciled = reconcile_capture_usage(obj)
        event, = reconciled['collections']['usage_records']
        self.assertEqual(event['input_tokens'], 9)
        self.assertEqual(event['output_tokens'], 3)
        self.assertEqual(event['metadata']['additive_generation_count'], 0)
        self.assertIsNone(obj.usage_records[0]['input_tokens'])  # Original meter untouched.
        self.assertEqual(reconciled['last_native_query']['prompt'], self.query().prompt)
        self.assertNotIn('MUST_NOT_ENTER_REQUEST', json.dumps(reconciled))

    def test_auth_fields_and_wrong_native_prompt_rejected_before_delegate(self):
        obj = wrap_system(self.system(), capture_dir=self.root / 'capture')
        capture = obj.actor_input_capture
        with self.assertRaises(CaptureContractError):
            capture.generate({'authorization': 'TEST_ONLY_DO_NOT_STORE'})
        capture.begin(self.query())
        with self.assertRaises(CaptureContractError):
            capture.generate({'systemInstruction': {}, 'generationConfig': {},
                'contents': [{'role': 'user', 'parts': [{'text': 'Wrong native prompt'}]}]})
        self.assertEqual(capture.delegate.requests, [])
        self.assertEqual(list(capture.directory.iterdir()), [])

    def test_directory_in_store_existing_or_checkout_rejected(self):
        obj = self.system()
        with self.assertRaises(CaptureContractError):
            wrap_system(obj, capture_dir=obj.store / 'capture')
        with self.assertRaises(CaptureContractError):
            wrap_system(obj, capture_dir=self.root)
        with self.assertRaises(CaptureContractError):
            wrap_system(obj, capture_dir=Path(__file__).resolve().parent / 'FORBIDDEN_CAPTURE')
        obj = wrap_system(obj, capture_dir=self.root / 'capture')
        with self.assertRaises(CaptureContractError):
            wrap_system(obj, capture_dir=self.root / 'second')


if __name__ == '__main__':
    unittest.main()
