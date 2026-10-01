"""Actual pinned Mem0/Google SDK with HTTPX fixtures; all network denied."""
import importlib.util
import json
import os
import sys
import subprocess
import time
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

try:
    from scripts.clbench_resilient_mem0 import ResilientRequestMeter, attempt_usage_events, wire_usage
    from scripts.clbench_transport import RetryPolicy, TransportFailure, normalized_safe
    from scripts.clbench_mem0 import AccountingError, configure_vertex_embedding_batch
except ImportError:
    from clbench_resilient_mem0 import ResilientRequestMeter, attempt_usage_events, wire_usage
    from clbench_transport import RetryPolicy, TransportFailure, normalized_safe
    from clbench_mem0 import AccountingError, configure_vertex_embedding_batch

HAS_SDK = importlib.util.find_spec('mem0') is not None


class Clock:
    def __init__(self): self.now, self.sleeps = 1.0, []
    def __call__(self): return self.now
    def sleep(self, delay): self.now += delay; self.sleeps.append(delay)


@unittest.skipUnless(HAS_SDK, 'requires already approved pinned native SDK environment')
class NativeRetryTests(unittest.TestCase):
    def setUp(self):
        self.private = tempfile.TemporaryDirectory(prefix='twice-resilient-SYNTHETIC-')
        self.addCleanup(self.private.cleanup)
        for target in ('socket.socket.connect', 'socket.create_connection', 'requests.adapters.HTTPAdapter.send'):
            guard = patch(target, side_effect=AssertionError('OFFLINE NETWORK DENIED'))
            guard.start(); self.addCleanup(guard.stop)
        env = patch.dict(os.environ, {'GOOGLE_GENAI_USE_VERTEXAI': 'true',
            'GOOGLE_CLOUD_PROJECT': 'offline-fixture-project', 'GOOGLE_CLOUD_LOCATION': 'global',
            'MEM0_TELEMETRY': 'false', 'MEM0_DIR': str(Path(self.private.name)/'sdk-state')})
        env.start(); self.addCleanup(env.stop)
        for key in ('GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENAI_USE_ENTERPRISE'):
            os.environ.pop(key, None)
        self.clock = Clock()
        self.captured, self.auth_calls = [], 0
        self.auth_failure = None
        self.quotes = {'extraction': {'input_per_million': 1, 'output_per_million': 2,
            'cached_input_per_million': .1, 'source': 'SYNTHETIC TEST QUOTE'},
            'embedding': {'input_per_million': 1, 'unit': 'tokens', 'source': 'SYNTHETIC TEST QUOTE'}}

    def response(self, status=200, text='fixture summary', inp=20, out=3, **extra):
        import httpx
        body = {'candidates': [{'content': {'role': 'model', 'parts': [{'text': text}]}, 'finishReason': 'STOP'}],
            'modelVersion': 'offline-model-version',
            'usageMetadata': {'promptTokenCount': inp, 'candidatesTokenCount': out,
                'thoughtsTokenCount': 4, 'cachedContentTokenCount': 5, 'totalTokenCount': inp+out+4}, **extra}
        return httpx.Response(status, json=body)

    def attach(self, responses, *, embedding=False, policy=None):
        import httpx
        if embedding:
            from mem0.embeddings.gemini import GoogleGenAIEmbedding
            from mem0.configs.embeddings.base import BaseEmbedderConfig
            provider = GoogleGenAIEmbedding(BaseEmbedderConfig(model='gemini-embedding-001', embedding_dims=768))
        else:
            from mem0.llms.gemini import GeminiLLM
            provider = GeminiLLM({'vertexai': True, 'project': 'offline-fixture-project',
                'location': 'global', 'model': 'gemini-3.8-flash', 'temperature': 0,
                'top_p': .9, 'max_tokens': 8192})
        api = provider.client._api_client
        api._httpx_client.close()
        sequence = iter(responses)

        def fixture(request):
            self.captured.append(request)
            result = next(sequence)
            if callable(result): return result(request)
            if isinstance(result, Exception): raise result
            return result

        api._httpx_client = httpx.Client(transport=httpx.MockTransport(fixture))
        def token():
            self.auth_calls += 1
            if self.auth_failure is not None:
                raise self.auth_failure
            return 'nonsecret-offline-fixture-token'
        api._access_token = token
        self.meter = ResilientRequestMeter(self.quotes, policy=policy or RetryPolicy(), offline=True,
            receipt_path=str(Path(self.private.name)/'attempts.jsonl'), clock=self.clock, sleep=self.clock.sleep)
        provider.client = self.meter.instrument(provider.client, 'embedding' if embedding else 'extraction',
            translate_assistant_role=not embedding)
        self.addCleanup(provider.client.close)
        return provider

    def generate(self, llm):
        return llm.generate_response([{'role':'user','content':'fixture prompt'},
            {'role':'assistant','content':'fixture action'}, {'role':'user','content':'fixture feedback'}])

    def test_real_native_500_then_success_bytes_config_and_meter(self):
        llm = self.attach([self.response(500), self.response()])
        self.assertEqual(self.generate(llm), 'fixture summary')
        self.assertEqual(len(self.captured), 2)
        self.assertEqual(self.captured[0].content, self.captured[1].content)
        body = json.loads(self.captured[0].content)
        self.assertEqual([c['role'] for c in body['contents']], ['user','model','user'])
        self.assertEqual(body['generationConfig']['maxOutputTokens'], 8192)
        self.assertEqual(body['generationConfig']['temperature'], 0)
        self.assertEqual(body['generationConfig']['topP'], .9)
        self.assertEqual(self.auth_calls, 1)
        self.assertEqual(self.clock.sleeps, [2])
        audit = self.meter.audit()
        self.assertEqual(audit['sdk_invocations'], 1)
        self.assertEqual(audit['http_attempts'], 2)
        self.assertFalse(audit['sdk_calls'][0]['additive'])
        events = attempt_usage_events(audit['transport_attempts'], 'learning', self.quotes)
        self.assertEqual(len(events), 2)
        self.assertEqual(sum(e['input_tokens'] for e in events), 40)
        self.assertTrue(all(e['metadata']['model_requests']==1 for e in events))
        self.assertEqual(events[0]['metadata']['model_version'], 'offline-model-version')
        self.assertEqual(events[0]['metadata']['candidate_text_chars'], [15])
        self.assertEqual(events[0]['metadata']['finish_reasons'], ['STOP'])
        self.meter.assert_healthy()
        journal = (Path(self.private.name)/'attempts.jsonl').read_text()
        self.assertNotIn('fixture prompt', journal); self.assertNotIn('fixture summary', journal)
        self.assertNotIn('nonsecret-offline-fixture-token', journal)

    def test_real_429_retryinfo_then_success(self):
        import httpx
        error = httpx.Response(429, json={'error': {'status':'RESOURCE_EXHAUSTED','details':[
            {'@type':'type.googleapis.com/google.rpc.RetryInfo','retryDelay':'6s'}]}})
        llm = self.attach([error, self.response()])
        self.generate(llm)
        self.assertEqual(self.clock.sleeps, [6])
        events = attempt_usage_events(self.meter.audit()['transport_attempts'], 'learning')
        self.assertIsNone(events[0]['input_tokens']); self.assertIsNone(events[0]['cost_usd'])
        self.assertEqual(events[1]['input_tokens'], 20)
        self.meter.assert_healthy()  # recovery allowed, unknown billing still retained
        total = self.meter.transports[0][1].audit()['invocations'][0]['accounting']['usage']['cost_usd']
        self.assertEqual(total['unknown_attempts'], 1)
        self.assertIsNone(total['complete_total'])

    def test_worker_sdk_grouping_uses_unique_meter_namespace(self):
        from clbench_resilient_mem0_worker import audit_delta
        llm=self.attach([self.response(500),self.response()])
        self.generate(llm)
        first=self.meter.audit()
        llm=self.attach([self.response()])
        self.generate(llm)
        second=self.meter.audit()
        self.assertNotEqual(first['meter_id'],second['meter_id'])
        self.assertNotEqual(first['sdk_calls'][0]['id'],second['sdk_calls'][0]['id'])
        both={'sdk_calls':first['sdk_calls']+second['sdk_calls'],
              'transport_attempts':first['transport_attempts']+second['transport_attempts']}
        records,attempts=audit_delta(both,0,0)
        self.assertEqual([r['http_attempts'] for r in records],[2,1])
        self.assertEqual(len(attempts),3)
        records,attempts=audit_delta(both,1,2)
        self.assertEqual([r['http_attempts'] for r in records],[1])
        self.assertEqual(len(attempts),1)

    def test_actual_google_auth_native_quota_header_equals_declaration(self):
        import hashlib
        from google.oauth2.credentials import Credentials
        llm=self.attach([self.response()])
        self.meter.adc_quota_project_id='offline-fixture-project'
        llm.client._api_client._credentials=Credentials(
            token='nonsecret-offline-fixture-token',quota_project_id='offline-fixture-project')
        self.generate(llm)
        self.assertEqual(self.captured[0].headers['x-goog-user-project'],'offline-fixture-project')
        invocation=self.meter.transports[0][1].audit()['invocations'][0]
        self.assertEqual(invocation['quota_project_sha256'],
            hashlib.sha256(b'offline-fixture-project').hexdigest())
        llm=self.attach([self.response()])
        llm.client._api_client._credentials=Credentials(
            token='nonsecret-offline-fixture-token',quota_project_id='offline-fixture-project')
        before=len(self.captured)
        with self.assertRaises(AccountingError):self.generate(llm)
        self.assertEqual(len(self.captured),before)
        self.assertEqual(self.meter.audit()['http_attempts'],0)

    def test_actual_google_auth_plain_factory_quota_and_safe_normalization(self):
        import clbench_transport as transport
        from google.oauth2.credentials import Credentials
        from scripts.test_clbench_transport import Session,Response
        credentials=Credentials(token='nonsecret-offline-fixture-token',quota_project_id='offline-fixture-project')
        session=Session([Response(200,json.loads(self.response().content))],self.clock)
        factory=transport.make_transport_factory(policy=transport.RetryPolicy(),pricing=self.quotes['extraction'],
            credentials=credentials,quota_project_id='offline-fixture-project')
        actor=factory('offline-fixture-project','gemini-3.8-flash','global',120)
        with patch.object(transport,'plain_session',return_value=session):actor.generate({'contents':[]})
        invocation=actor.audit()['invocations'][0]
        metadata=invocation['attempts'][0]['normalized_usage']['operation_metadata']
        self.assertEqual(metadata['candidate_output_tokens'],3)
        self.assertEqual(metadata['billed_output_tokens'],7)
        self.assertEqual(metadata['uncached_input_tokens'],15)
        self.assertEqual(metadata['model_version'],'offline-model-version')
        self.assertIsNone(invocation['attempts'][0]['normalized_usage']['cache_creation_input_tokens'])
        self.assertEqual(session.sends[0][0].headers['x-goog-user-project'],'offline-fixture-project')
        absent=transport.ResilientVertexTransport('offline-fixture-project','gemini-3.8-flash','global',120,
            policy=transport.RetryPolicy(),credentials=credentials,quota_project_id=None)
        with self.assertRaises(ValueError):absent.generate({})
        self.assertEqual(absent.audit()['actual_generation_sends'],0)

    def test_native_timeout_exhaustion_sticky_even_when_swallowed(self):
        import httpx
        llm = self.attach([httpx.ReadTimeout('PRIVATE_BACKEND')]*3)
        with self.assertRaises(TransportFailure): self.generate(llm)
        self.assertEqual(len(self.captured), 3)
        self.assertEqual(self.clock.sleeps, [2,5])
        with self.assertRaises(AccountingError): self.meter.assert_healthy()
        audit = self.meter.audit()
        self.assertNotIn('PRIVATE_BACKEND', json.dumps(audit))
        self.assertEqual(len(attempt_usage_events(audit['transport_attempts'], 'learning')), 3)

    def test_native_timeout_recovery_and_original_exception_type(self):
        import httpx
        llm = self.attach([httpx.ConnectTimeout('PRIVATE_BACKEND'), self.response()])
        self.generate(llm)
        audit = self.meter.audit()
        self.assertEqual(audit['transport_attempts'][0]['exception_type'], 'ConnectTimeout')
        self.assertEqual(audit['http_attempts'], 2)
        self.meter.assert_healthy()

    def test_native_failed_auth_receipt_preserved_with_zero_generation_sends(self):
        self.auth_failure=TransportFailure('auth_refresh_failed',{'auth':{
            'refresh_invocations':1,'auth_http_sends':1,'attempts':[{'status':500,'exception_type':None}]}})
        llm=self.attach([self.response()])
        with self.assertRaises(TransportFailure):self.generate(llm)
        audit=self.meter.audit()
        self.assertEqual(len(self.captured),0)
        self.assertEqual(audit['http_attempts'],0)
        self.assertEqual(audit['sdk_calls'][0]['auth_receipt']['auth_http_sends'],1)
        self.assertEqual(audit['sdk_calls'][0]['auth_failure_category'],'auth_refresh_failed')
        with self.assertRaises(AccountingError):self.meter.assert_healthy()
        self.assertIn('auth_failure',(Path(self.private.name)/'attempts.jsonl').read_text())

    def test_journal_failure_retains_known_paid_send_and_original_transport_category(self):
        llm=self.attach([self.response()])
        with patch.object(self.meter,'_journal',side_effect=OSError('PRIVATE_DISK_FAILURE')):
            with self.assertRaises(TransportFailure) as err:self.generate(llm)
        self.assertEqual(err.exception.category,'receipt_persistence_failed')
        audit=self.meter.audit()
        self.assertEqual(len(self.captured),1)
        self.assertEqual(audit['http_attempts'],1)
        events=attempt_usage_events(audit['transport_attempts'],'learning',self.quotes)
        self.assertEqual(len(events),1)
        self.assertEqual(events[0]['input_tokens'],20)
        self.assertEqual(events[0]['metadata']['http_status'],200)
        self.assertNotIn('PRIVATE_DISK_FAILURE',json.dumps(audit))
        with self.assertRaises(AccountingError):self.meter.assert_healthy()

    def test_native_400_and_401_never_replay_or_refresh(self):
        import httpx
        for code in (400,401):
            self.captured, self.auth_calls = [], 0
            llm = self.attach([httpx.Response(code,json={'error':{'message':'PRIVATE_BACKEND'}}),self.response()])
            with self.assertRaises(TransportFailure): self.generate(llm)
            self.assertEqual(len(self.captured), 1)
            self.assertEqual(self.auth_calls, 1)
            with self.assertRaises(AccountingError): self.meter.assert_healthy()

    def test_per_request_sdk_retry_override_blocked_without_send(self):
        from google.genai import types
        llm = self.attach([self.response()])
        config = types.GenerateContentConfig(http_options=types.HttpOptions(
            retry_options=types.HttpRetryOptions(attempts=9)))
        with self.assertRaises(AccountingError):
            llm.client.models.generate_content(model='gemini-3.8-flash', contents='fixture', config=config)
        self.assertEqual(len(self.captured),0)
        with self.assertRaises(AccountingError): self.meter.assert_healthy()

    def test_real_embedding_attempt_stats_truncation_and_native_batch(self):
        import httpx
        def embed(request):
            instances = json.loads(request.content)['instances']
            return httpx.Response(200,json={'predictions':[{'embeddings':{'values':[0.0]*768,
                'statistics':{'token_count':8.0,'truncated':True}}} for _ in instances],
                'metadata':{'billable_character_count':sum(len(i['content']) for i in instances)}})
        provider = self.attach([embed,embed],embedding=True)
        configure_vertex_embedding_batch(provider)
        result = provider.embed_batch(['fixture alpha','fixture beta'])
        self.assertEqual([len(v) for v in result],[768,768])
        self.assertEqual([len(json.loads(r.content)['instances']) for r in self.captured],[1,1])
        events=attempt_usage_events(self.meter.audit()['transport_attempts'],'learning',self.quotes)
        self.assertEqual([e['input_tokens'] for e in events],[8,8])
        self.assertEqual([e['metadata']['billable_character_count'] for e in events],[13,12])
        self.assertEqual([e['metadata']['embedding_token_counts'] for e in events],[[8],[8]])
        self.assertEqual([e['metadata']['truncated'] for e in events],[[True],[True]])
        self.assertEqual(self.meter.audit()['sdk_invocations'],2)

    def test_failed_embedding_known_stats_survive_retry(self):
        import httpx
        payload={'predictions':[{'embeddings':{'statistics':{'token_count':4,'truncated':False},'values':[0.0]*768}}],
                 'metadata':{'billable_character_count':13}}
        provider=self.attach([httpx.Response(500,json=payload),httpx.Response(200,json=payload)],embedding=True)
        provider.embed('fixture alpha')
        events=attempt_usage_events(self.meter.audit()['transport_attempts'],'acting',self.quotes)
        self.assertEqual([e['input_tokens'] for e in events],[4,4])
        self.assertEqual([e['metadata']['billable_character_count'] for e in events],[13,13])
        self.assertEqual([e['metadata']['truncated'] for e in events],[[False],[False]])
        self.assertEqual([e['raw_usage']['embeddingTokenCount'] for e in events],[4,4])

    def test_operation_metadata_preserved_without_vector_or_text(self):
        payload={'predictions':[{'embeddings':{'statistics':{'token_count':4,'truncated':False},'values':[.1,.2]}}],
                 'metadata':{'billable_character_count':13}}
        n=normalized_safe(wire_usage(payload,'embed_content','fixture-model',self.quotes['embedding']))
        self.assertEqual(n['billable_character_count'],13)
        self.assertEqual(n['operation_metadata']['embedding_token_counts'],[4])
        self.assertEqual(n['operation_metadata']['truncated'],[False])
        self.assertNotIn('values',json.dumps(n))

    def test_native_closed_clone_frozen_state_with_real_sdk_meter(self):
        import hashlib
        import httpx
        from mem0 import Memory
        from clbench_mem0 import (NativeMem0Memory, native_config, configure_native_hybrid,
                                 clone_checkpoint)
        cache=Path('/private/tmp/twice-memory-sdk-cache')
        self.assertTrue(cache.is_dir(), 'requires already prewarmed approved native cache')
        env=patch.dict(os.environ, {'FASTEMBED_CACHE_PATH':str(cache/'fastembed'),
            'HF_HOME':str(cache/'huggingface'),'HF_HUB_OFFLINE':'1','HF_HUB_DISABLE_TELEMETRY':'1',
            'XDG_CACHE_HOME':str(cache/'xdg')})
        env.start();self.addCleanup(env.stop)

        def make_arm(root,frozen=False):
            root.mkdir(exist_ok=True)
            memory=Memory.from_config(native_config(root,project='offline-fixture-project',location='global',
                model='gemini-3.8-flash',embedding_model='gemini-embedding-001'))
            _=memory.entity_store
            configure_native_hybrid(memory,cache)
            meter=ResilientRequestMeter(self.quotes,policy=RetryPolicy(),offline=True,
                receipt_path=str(root.with_suffix('.attempts.jsonl')),clock=self.clock,sleep=self.clock.sleep)
            for role,provider in [('extraction',memory.llm),('embedding',memory.embedding_model)]:
                api=provider.client._api_client;api._httpx_client.close()
                def fixture(request,role=role):
                    if role=='extraction': raise AssertionError('inferFalse/frozen fixture must not generate')
                    body=json.loads(request.content)
                    rows=[]
                    for instance in body['instances']:
                        seed=hashlib.sha256(instance['content'].encode()).digest()
                        values=[(seed[i%len(seed)]+i%11)/263.123456789 for i in range(768)]
                        rows.append({'embeddings':{'values':values,'statistics':{'token_count':8.0,'truncated':False}}})
                    return httpx.Response(200,json={'predictions':rows,'metadata':{'billable_character_count':sum(len(i['content']) for i in body['instances'])}})
                api._httpx_client=httpx.Client(transport=httpx.MockTransport(fixture))
                api._access_token=lambda:'nonsecret-offline-fixture-token'
                provider.client=meter.instrument(provider.client,role,translate_assistant_role=role=='extraction')
            configure_vertex_embedding_batch(memory.embedding_model)
            return NativeMem0Memory(memory,root,meter,agent_id='agent-fixture',run_id='stream-fixture',mode='fact',frozen=frozen)

        arm=make_arm(Path(self.private.name)/'training')
        arm.memory.add('FROZEN_SENTINEL',agent_id='agent-fixture',run_id='stream-fixture',infer=False)
        before=arm.fingerprint()
        self.assertGreater(arm.meter.audit()['http_attempts'],0)
        manifest=arm.checkpoint(Path(self.private.name)/'checkpoint')
        self.assertEqual(manifest['fingerprint'],before)
        clone_checkpoint(Path(self.private.name)/'checkpoint',Path(self.private.name)/'probe')
        frozen=make_arm(Path(self.private.name)/'probe',True)
        self.addCleanup(frozen.close)
        self.assertEqual(frozen.fingerprint(),before)
        self.assertIn('FROZEN_SENTINEL',frozen.retrieve('FROZEN_SENTINEL')['context'])
        self.assertEqual(frozen.fingerprint(),before)
        with self.assertRaises(RuntimeError): frozen.observe_episode([])
        with self.assertRaises(RuntimeError): frozen.memory.add('forbidden',agent_id='agent-fixture',run_id='stream-fixture',infer=False)
        self.assertEqual(frozen.fingerprint(),before)

    def test_system_factory_is_lazy_explicit_and_snapshot_identity_json_stable(self):
        # The actual task runtime's preexisting litellm dependency is not part
        # of the isolated provider venv; append its already approved read-only
        # packages after this venv, preserving native pinned provider imports.
        if importlib.util.find_spec('litellm') is None:
            deps=Path('/private/tmp/twice-clbench-source/.venv/lib/python3.13/site-packages')
            self.assertTrue((deps/'litellm').is_dir())
            paths=patch.object(sys,'path',sys.path+[str(deps)])
            paths.start();self.addCleanup(paths.stop)
        from clbench_resilient_mem0_system import make_resilient_mem0_system_class
        source='/private/tmp/twice-clbench-source'
        cls=make_resilient_mem0_system_class(source)
        config=dict(arm='mem0_fact',sdk_python='/private/tmp/twice-memory-sdk-venv/bin/python',
            sdk_cache='/private/tmp/twice-memory-sdk-cache',project='offline-fixture-project',
            model='gemini-3.8-flash',environment_lineage='fixture-stream',output_dir=self.private.name,
            timeout=120,adc_quota_project_id=None,retry_policy={'max_attempts':3,'backoff_s':[2,5],'request_timeout_s':120,
                'admission_budget_s':400,'max_retry_info_s':30,'retry_read_timeout':True,'retry_connect_timeout':True})
        with self.assertRaises(TypeError): cls(**config)
        with self.assertRaises(ValueError): cls(sdk_rpc_timeout=180,**config)
        obj=cls(sdk_rpc_timeout=600,**config)
        self.addCleanup(obj.close)
        self.assertIsNone(obj.worker)
        self.assertIsNone(obj.transport)
        self.assertEqual(json.loads(json.dumps(obj._identity())),obj._identity())
        wc=obj._worker_config()
        self.assertEqual(wc['retry_policy']['max_attempts'],3)
        self.assertFalse(Path(wc['attempt_receipt_path']).is_relative_to(obj.store))

    def fixture_system(self):
        if importlib.util.find_spec('litellm') is None:
            deps=Path('/private/tmp/twice-clbench-source/.venv/lib/python3.13/site-packages')
            paths=patch.object(sys,'path',sys.path+[str(deps)])
            paths.start();self.addCleanup(paths.stop)
        from clbench_resilient_mem0_system import make_resilient_mem0_system_class
        from dataclasses import asdict
        cls=make_resilient_mem0_system_class('/private/tmp/twice-clbench-source')
        obj=cls(arm='mem0_fact',sdk_python='/private/tmp/twice-memory-sdk-venv/bin/python',
            sdk_cache='/private/tmp/twice-memory-sdk-cache',project='offline-fixture-project',
            model='gemini-3.8-flash',environment_lineage='fixture-stream',output_dir=self.private.name,
            timeout=120,retry_policy=asdict(RetryPolicy()),sdk_rpc_timeout=600,
            adc_quota_project_id=None,pricing=self.quotes['extraction'])
        self.addCleanup(obj.close)
        return obj

    def fixture_journal(self,obj):
        llm=self.attach([self.response()]); self.meter.phase='learning'; self.generate(llm)
        attempt=self.meter.audit()['transport_attempts'][0]
        path=obj.store.with_suffix('.resilient-attempts.jsonl')
        path.write_text(json.dumps(dict(type='provider_attempt',**attempt))+'\n'+ '{"type":"provider_attempt"')
        return attempt

    def test_actual_new_worker_socket_denied_init_snapshot_frozen_reopen(self):
        from clbench_resilient_mem0_system import ResilientSDKWorker
        obj=self.fixture_system()
        guard=Path(self.private.name)/'child-network-guard'
        guard.mkdir()
        marker=guard/'forbidden-network-attempt'
        (guard/'sitecustomize.py').write_text(
            'import socket\nfrom pathlib import Path\n'
            'def deny(*a,**k):\n'
            f'    Path({str(marker)!r}).write_text("network attempt denied")\n'
            '    raise AssertionError("OFFLINE CHILD NETWORK DENIED")\n'
            'socket.socket.connect=deny\nsocket.socket.connect_ex=deny\nsocket.create_connection=deny\n'
            'import requests\nrequests.adapters.HTTPAdapter.send=deny\n')
        env={'PYTHONPATH':str(guard)+os.pathsep+str(Path(__file__).parent.resolve())}
        config=obj._worker_config()
        stderr=Path(self.private.name)/'actual-child-stderr'
        with patch.dict(os.environ,env):
            worker=ResilientSDKWorker(obj.sdk_python,config,stderr,60)
            self.addCleanup(lambda:worker.stop() if not worker.stderr.closed else None)
            reply=worker.init_reply
            self.assertIsNone(reply['error_type'])
            fingerprint=reply['result']['fingerprint']
            self.assertTrue(reply['result']['ready'])
            self.assertEqual(reply['usage_events'],[])
            self.assertEqual(reply['request_audit']['transport_attempts'],[])
            self.assertEqual(worker.call('fingerprint')['result']['fingerprint'],fingerprint)
            snapshot=worker.call('snapshot')
            self.assertIsNone(snapshot['error_type'])
            self.assertTrue(snapshot['result']['closed'])
            self.assertTrue(snapshot['result']['files'])
            self.assertEqual(snapshot['result']['fingerprint'],fingerprint)
            worker.stop()
            config.update(frozen=True,expected_fingerprint=fingerprint)
            reopened=ResilientSDKWorker(obj.sdk_python,config,stderr,60)
            self.addCleanup(lambda:reopened.stop() if not reopened.stderr.closed else None)
            self.assertIsNone(reopened.init_reply['error_type'])
            self.assertEqual(reopened.init_reply['result']['fingerprint'],fingerprint)
            self.assertEqual(reopened.init_reply['usage_events'],[])
            self.assertEqual(reopened.call('fingerprint')['result']['fingerprint'],fingerprint)
            self.assertIsNone(reopened.call('close')['error_type'])
            reopened.stop()
        self.assertFalse(marker.exists(),'actual child attempted a forbidden network call')

    def test_worker_initialization_death_recovers_known_journal_and_unknown_remainder(self):
        from clbench_mem0_system import MemoryWorkerError
        obj=self.fixture_system(); attempt=self.fixture_journal(obj)
        with patch('clbench_resilient_mem0_system.ResilientSDKWorker',side_effect=MemoryWorkerError('synthetic worker death')):
            with self.assertRaises(MemoryWorkerError): obj._rpc('observe_episode',turns=[])
        self.assertEqual(len(obj.provider_attempt_records),1)
        self.assertEqual(obj.provider_attempt_records[0]['id'],attempt['id'])
        self.assertEqual(len(obj.learning_usage_records),2)
        self.assertEqual(sum(e.get('input_tokens') or 0 for e in obj.learning_usage_records),20)
        self.assertEqual([e['metadata']['model_requests'] for e in obj.learning_usage_records],[1,None])
        obj._recover_attempt_journal()
        self.assertEqual(len(obj.learning_usage_records),2)

    def test_worker_operation_death_recovers_without_double_counting_base_unknown(self):
        from clbench_mem0_system import MemoryWorkerError
        obj=self.fixture_system(); self.fixture_journal(obj)
        class DeadWorker:
            process=type('Process',(),{'poll':lambda _:1})()
            def call(self,*a,**k):raise MemoryWorkerError('synthetic dead child')
            def stop(self):pass
        obj.worker=DeadWorker()
        with self.assertRaises(MemoryWorkerError):obj._rpc('observe_episode',turns=[])
        self.assertEqual(len(obj.provider_attempt_records),1)
        self.assertEqual(len(obj.learning_usage_records),2)
        self.assertEqual(sorted(e['metadata']['model_requests'] or 0 for e in obj.learning_usage_records),[0,1])
        self.assertEqual(sum(e.get('input_tokens') or 0 for e in obj.learning_usage_records),20)
        obj._recover_attempt_journal()
        self.assertEqual(len(obj.learning_usage_records),2)

    def test_partial_json_reply_has_bounded_complete_line_deadline(self):
        from clbench_resilient_mem0_system import ResilientSDKWorker
        from clbench_mem0_system import MemoryWorkerError
        worker=ResilientSDKWorker.__new__(ResilientSDKWorker)
        worker.timeout=.15
        worker.stderr=(Path(self.private.name)/'child-stderr').open('a')
        worker.process=subprocess.Popen([sys.executable,'-c',
            'import sys,time;sys.stdout.write("{\\\"operation\\\":");sys.stdout.flush();time.sleep(2)'],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=worker.stderr,text=True)
        worker._stdout_pending=b''
        os.set_blocking(worker.process.stdin.fileno(),False)
        os.set_blocking(worker.process.stdout.fileno(),False)
        self.addCleanup(lambda:worker.stop() if not worker.stderr.closed else None)
        started=time.monotonic()
        with self.assertRaisesRegex(MemoryWorkerError,'complete-line deadline'):
            worker.call('fixture',content='ordinary synthetic fixture')
        self.assertLess(time.monotonic()-started,.7)
        self.assertIsNotNone(worker.process.poll())


if __name__=='__main__': unittest.main()
