"""Actual native task/actor transaction tests, public constant mock actions only."""
import copy
import json
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

from scripts import clbench_cohort_transactions as runner

SOURCE=Path('/private/tmp/twice-clbench-source')


class Transport:
    def __init__(self,mode='ok'):
        self.mode=mode;self.requests=[]
    def generate(self,body):
        self.requests.append(copy.deepcopy(body))
        schema=body['generationConfig']['responseJsonSchema']
        if self.mode=='provider':
            raise runner.base.actor.ProviderRequestError('TEST ONLY infrastructure')
        if 'notes' in schema.get('properties',{}):
            text=('INVALID_JSON' if self.mode=='writer' else json.dumps({'notes':'Ordinary submission acknowledged; correctness unknown.'}))
        elif 'updates' in schema.get('properties',{}):
            text='INVALID_JSON' if self.mode=='writer' else json.dumps({'updates':[]})
        elif schema.get('title')=='CohortSubmission':
            text=json.dumps({name:.5 for name in schema['required']})
        else:
            tool='predict_cohort_survival' if self.mode=='actor' else 'submit_cohort_report'
            text=json.dumps({'thought':'TEST ONLY','tool_call':{'tool':tool}})
        return {'candidates':[{'finishReason':'STOP','content':{'parts':[{'text':text}]}}],
                'usageMetadata':{'promptTokenCount':100,'candidatesTokenCount':10,
                                 'thoughtsTokenCount':20,'totalTokenCount':130}}


@unittest.skipUnless(SOURCE.exists(),'actual pinned source required')
class NativeTransactions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.items,cls.corpus=runner.base.identities(SOURCE)

    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        for method in ('connect','connect_ex'):
            guard=patch.object(socket.socket,method,side_effect=AssertionError('network denied'))
            guard.start();self.addCleanup(guard.stop)
        guard=patch.object(socket,'create_connection',side_effect=AssertionError('network denied'))
        guard.start();self.addCleanup(guard.stop)
        self.transports=[]
        self.plan={'configuration':{'project':'TEST_ONLY','model':'TEST_ONLY',
            'environment_lineage':'TEST_ONLY','pricing':None},'writer_max_output_tokens':8192,
            'corpus':self.corpus,'plan_sha256':'TEST_ONLY'}

    def factory(self,mode='ok',modifier=None):
        def make(source,plan,arm,output):
            transport=Transport(mode);self.transports.append(transport)
            plan=copy.deepcopy(plan)
            plan['configuration']['transport']=transport
            obj=runner.base.system_factory(source,plan,arm,output)
            return modifier(obj) if modifier else obj
        return make

    def initial(self,arm='notes'):
        obj=self.factory()(SOURCE,self.plan,arm,self.root/('initial-'+arm))
        obj.reset();return obj.snapshot(),obj.fingerprint()

    def spec(self,arm='notes',phase='learn',k=1,index=1):
        return {'arm':arm,'phase':phase,'branch':'carry','exposures':k,'instance':self.items[index]}

    def trial(self,state,*,arm='notes',phase='learn',mode='ok',k=1,index=1,tag='TEST_ONLY',counts=None,modifier=None):
        counts=counts if counts is not None else dict.fromkeys(runner.COUNT_KEYS,0)
        return runner.execute_trial(SOURCE,self.plan,self.spec(arm,phase,k,index),tag,
            committed_state=state,output=self.root,factory=self.factory(mode,modifier),counts=counts,
            learning_inventory={a:{} for a in runner.base.ARMS})

    def test_actor_failure_one_response_no_grade_no_commit_then_next_assigned_succeeds(self):
        state,fp=self.initial('none');old=copy.deepcopy(state)
        counts=dict.fromkeys(runner.COUNT_KEYS,0)
        failed,candidate=self.trial(state,arm='none',mode='actor',counts=counts)
        self.assertEqual(failed['status'],'actor_contract_failure')
        self.assertIsNone(failed['native_reward']);self.assertIsNone(failed['success'])
        self.assertIsNone(candidate);self.assertTrue(failed['learning_rollback'])
        self.assertEqual(failed['state_before_sha256'],fp)
        self.assertEqual(failed['state_after_sha256'],fp)
        self.assertEqual(failed['native_task_actions'],0)
        self.assertEqual(failed['completed_actor_provider_responses'],1)
        self.assertEqual(len(failed['usage_events']['acting']),1)
        self.assertEqual(failed['usage_events']['acting'][0]['input_tokens'],100)
        self.assertEqual(counts,dict.fromkeys(runner.COUNT_KEYS,0))
        counts={field:failed[field] for field in runner.COUNT_KEYS}
        self.assertEqual(len(self.transports[-1].requests),1)
        self.assertEqual(state,old)
        success,newstate=self.trial(state,arm='none',k=2,index=2,counts=counts,tag='TEST_ONLY_NEXT')
        self.assertTrue(success['learner_commit'])
        self.assertEqual({field:success[field] for field in runner.COUNT_KEYS},dict(zip(runner.COUNT_KEYS,(2,1,1))))
        self.assertEqual(newstate,state)

    def test_notes_writer_failure_retains_grade_final_ordinary_receipt_and_known_usage(self):
        state,fp=self.initial();old=copy.deepcopy(state)
        failed,newstate=self.trial(state,mode='writer')
        self.assertEqual(failed['status'],'learner_contract_failure')
        self.assertEqual(failed['task_status'],'completed')
        self.assertIsInstance(failed['native_reward'],float)
        self.assertIsNone(newstate);self.assertFalse(failed['learner_commit'])
        self.assertEqual(failed['state_before_sha256'],failed['state_after_sha256'])
        self.assertEqual(failed['state_before_sha256'],fp)
        self.assertEqual(failed['task_completed_learning_exposures'],1)
        self.assertEqual(failed['committed_learning_exposures'],0)
        self.assertEqual(len(failed['usage_events']['learning']),1)
        self.assertEqual(failed['usage_events']['learning'][0]['input_tokens'],100)
        data=json.loads((self.root/'TEST_ONLY.json').read_text())
        self.assertEqual(len(data['observe_boundary_receipts']),2)
        self.assertIn('Report submitted',data['observe_boundary_receipts'][-1]['observation'])
        self.assertEqual(state,old)
        good,restored=self.trial(state,index=2,tag='NEXT')
        self.assertTrue(good['learner_commit'])
        self.assertNotEqual(restored,state)

    def test_belief_writer_json_failure_is_separate_from_zero_updates_commit(self):
        state,_=self.initial('beliefs')
        failed,candidate=self.trial(state,arm='beliefs',mode='writer')
        self.assertEqual(failed['status'],'learner_contract_failure')
        self.assertIsNotNone(failed['native_reward']);self.assertIsNone(candidate)
        good,candidate=self.trial(state,arm='beliefs',index=2,tag='NEXT')
        self.assertTrue(good['learner_commit'])
        self.assertIsNotNone(candidate)

    def test_invalid_frozen_evaluation_preserves_exact_state_and_zero_learning(self):
        state,fp=self.initial('notes')
        failed,candidate=self.trial(state,phase='eval',mode='actor',k=0,index=0)
        self.assertEqual(failed['status'],'actor_contract_failure')
        self.assertFalse(failed['learner_commit']);self.assertFalse(failed['learning_rollback'])
        self.assertIsNone(candidate)
        self.assertEqual(failed['state_before_sha256'],fp)
        self.assertEqual(failed['state_after_sha256'],fp)
        self.assertEqual(failed['usage_events']['learning'],[])
        self.assertEqual(failed['learning']['wall_s'],0)

    def test_same_class_chronology_integrity_in_observe_is_fatal(self):
        state,_=self.initial()
        def modifier(obj):
            def observe(_observation,_next=None):
                raise runner.NotesContractError('new instance before ordinary completion')
            obj.observe=observe;return obj
        with self.assertRaises(runner.NotesContractError):
            self.trial(state,modifier=modifier)
        diagnostic=json.loads((self.root/'TEST_ONLY-fatal.json').read_text())
        self.assertEqual(len(diagnostic['usage']['active_unrecorded_trial']['acting']),1)

    def test_output_message_without_actual_writer_usage_is_fatal(self):
        state,_=self.initial()
        def modifier(obj):
            def observe(_observation,_next=None):
                raise runner.NotesContractError('writer JSON invalid; usage retained')
            obj.observe=observe;return obj
        with self.assertRaises(runner.NotesContractError):
            self.trial(state,modifier=modifier)

    def test_restore_even_writer_exception_class_is_fatal_and_not_classified(self):
        state,_=self.initial()
        def modifier(obj):
            def restore(_state,*,frozen=True):
                raise runner.NotesContractError('writer JSON invalid; usage retained')
            obj.restore=restore;return obj
        with self.assertRaises(runner.NotesContractError):
            self.trial(state,modifier=modifier)

    def test_provider_failure_halts_and_preserves_unknown_send_no_task_retry(self):
        state,_=self.initial('none')
        with self.assertRaises(runner.base.actor.ProviderRequestError):
            self.trial(state,arm='none',mode='provider')
        self.assertEqual(len(self.transports[-1].requests),1)
        diagnostic=json.loads((self.root/'TEST_ONLY-fatal.json').read_text())
        self.assertIsNone(diagnostic['usage']['active_unrecorded_trial']['acting'][0]['input_tokens'])
        self.assertIsNone(diagnostic['native_reward'])

    def test_snapshot_integrity_failure_after_grade_retains_grade_and_usage(self):
        state,_=self.initial('none')
        def modifier(obj):
            snapshot=obj.snapshot
            def failing():
                if obj.turn:
                    raise ValueError('TEST ONLY snapshot corruption')
                return snapshot()
            obj.snapshot=failing;return obj
        with self.assertRaisesRegex(ValueError,'snapshot corruption'):
            self.trial(state,arm='none',modifier=modifier)
        diagnostic=json.loads((self.root/'TEST_ONLY-fatal.json').read_text())
        self.assertEqual(len(diagnostic['already_computed_native_outcomes']),1)
        self.assertEqual(len(diagnostic['usage']['active_unrecorded_trial']['acting']),2)

    def test_trace_write_failure_does_not_mutate_shared_commit_counts(self):
        state,_=self.initial('none');counts=dict.fromkeys(runner.COUNT_KEYS,0)
        write=Path.write_text
        def failing(path,*args,**kwargs):
            if path.name=='TEST_ONLY.json':
                raise OSError('TEST ONLY trace persistence failure')
            return write(path,*args,**kwargs)
        with patch.object(Path,'write_text',failing),self.assertRaises(OSError):
            self.trial(state,arm='none',counts=counts)
        self.assertEqual(counts,dict.fromkeys(runner.COUNT_KEYS,0))
        diagnostic=json.loads((self.root/'TEST_ONLY-fatal.json').read_text())
        self.assertEqual(len(diagnostic['already_computed_native_outcomes']),1)
        self.assertEqual(len(diagnostic['usage']['active_unrecorded_trial']['acting']),2)

    def test_record_append_failure_keeps_record_prefix_counts_and_known_usage(self):
        plan={**self.plan,'arms':['notes'],'inference_scope':'TEST ONLY',
              'expected_trials':[self.spec('notes','eval',0,0),self.spec('notes','learn',1,1)]}
        (self.root/'manifest.json').write_text(json.dumps(plan))
        append=runner.append_record
        def failing(path,record):
            if record['phase']=='learn':
                raise OSError('TEST ONLY journal failure')
            return append(path,record)
        with patch.object(runner,'verify_plan'),patch.object(runner.base,'verify_imported_code'),\
                patch.object(runner.base,'verify_runtime_artifacts'),patch.object(runner,'append_record',failing),\
                self.assertRaises(OSError):
            runner.run_plan(SOURCE,self.root,factory=self.factory())
        failure=json.loads((self.root/'failure.json').read_text())
        self.assertEqual(failure['completed_trials'],1)
        self.assertEqual(failure['learning_counts']['notes'],dict.fromkeys(runner.COUNT_KEYS,0))
        self.assertEqual(failure['terminal_active_learning_assignment']['exposures'],1)
        self.assertEqual(len(failure['already_computed_native_outcomes']),1)
        self.assertEqual(len(failure['usage']['active_unrecorded_trial']['learning']),1)
        self.assertEqual(len((self.root/'records.jsonl').read_text().splitlines()),1)

    def test_frozen_corruption_after_invalid_action_is_fatal(self):
        state,_=self.initial('none')
        def modifier(obj):
            respond=obj.respond
            def corrupt(query):
                try:
                    return respond(query)
                finally:
                    (obj.store/'CORRUPTION').write_text('TEST ONLY')
            obj.respond=corrupt;return obj
        with self.assertRaisesRegex(ValueError,'evaluation changed learned state'):
            self.trial(state,arm='none',phase='eval',mode='actor',k=0,index=0,modifier=modifier)

    def test_uncorrelated_retry_receipts_keep_known_partial_and_unknown_remainder(self):
        import types
        known={'actual_send_started':True,'id':'TEST_ONLY_SEND_2','http_status':200,
            'normalized_usage':{'input_tokens':100,'output_tokens':30,'cost_usd':.01,
                'operation_metadata':{'candidate_output_tokens':10,'reasoning_tokens':20}}}
        unknown={'actual_send_started':True,'id':'TEST_ONLY_SEND_1','http_status':500,
                 'normalized_usage':None}
        class Ledger:
            def audit(self):
                return {'invocations':[{'id':'TEST_ONLY_INVOCATION','attempts':[unknown,known]}]}
        obj=types.SimpleNamespace(actor_input_capture=types.SimpleNamespace(delegate=Ledger()),
            model='TEST_ONLY',pricing=None,provider_attempt_records=[])
        events,audit=runner.retain_uncorrelated_attempts(obj)
        self.assertEqual(len(events['acting']),3)
        self.assertIsNone(events['acting'][0]['input_tokens'])
        self.assertEqual(events['acting'][1]['cost_usd'],.01)
        self.assertEqual(events['acting'][1]['metadata']['candidate_output_tokens'],10)
        self.assertTrue(events['acting'][-1]['metadata']['accounting_remainder_unknown'])
        self.assertEqual(len(audit['invocations'][0]['attempts']),2)

    def test_whole_new_run_continues_classified_failure_and_counts_checkpoints(self):
        # Test-only shortened host schedule; native selectors/actors/graders unchanged.
        plan={**self.plan,'arms':['none'],'inference_scope':'TEST ONLY',
              'kind':runner.KIND,'checkpoints':[0,1,2],
              'expected_trials':[self.spec('none','eval',0,0),self.spec('none','learn',1,1),
                                 self.spec('none','eval',1,0),self.spec('none','learn',2,2),
                                 self.spec('none','eval',2,0)]}
        plan['plan_sha256']=runner.base.digest({k:v for k,v in plan.items() if k!='plan_sha256'})
        (self.root/'manifest.json').write_text(json.dumps(plan))
        calls=0
        def factory(source,plan,arm,output):
            nonlocal calls
            calls+=1
            return self.factory('actor' if calls==3 else 'ok')(source,plan,arm,output)
        with patch.object(runner,'verify_plan'),patch.object(runner.base,'verify_imported_code'),patch.object(runner.base,'verify_runtime_artifacts'):
            runner.run_plan(SOURCE,self.root,factory=factory)
        records=[json.loads(x) for x in (self.root/'records.jsonl').read_text().splitlines()]
        self.assertEqual(len(records),5)
        self.assertEqual(records[1]['status'],'actor_contract_failure')
        self.assertEqual(records[-1]['assigned_learning_opportunities'],2)
        self.assertEqual(records[-1]['committed_learning_exposures'],1)
        completion=json.loads((self.root/'completion.json').read_text())
        self.assertEqual(completion['plan_sha256'],plan['plan_sha256'])
        self.assertEqual(completion['checkpoint_counts']['none']['1']['committed_learning_exposures'],0)
        self.assertIn('fingerprint_sha256',completion['checkpoint_counts']['none']['2'])
        self.assertFalse((self.root/'failure.json').exists())
        from scripts.analyze_cohort_transactions import summarize
        aggregate=summarize(plan,records,completion=completion)
        self.assertTrue(aggregate['full_declared_schedule'])
        self.assertEqual(aggregate['exposure_counts']['none']['committed_learning_exposures'],1)
        self.assertIsNone(aggregate['costs']['all_in_rate_estimate_usd'])


if __name__=='__main__':
    unittest.main()
