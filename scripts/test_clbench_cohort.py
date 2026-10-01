"""Native cohort conformance only: fixed mock generation, no efficacy/model calls."""
import copy
import json
from pathlib import Path
import socket
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from scripts import clbench_cohort as cohort

SOURCE=Path('/private/tmp/twice-clbench-source')


class Transport:
    def __init__(self, explore=0):
        self.requests=[]
        self.explore=explore
        self.tools=0

    def generate(self,body):
        self.requests.append(copy.deepcopy(body))
        try:
            data=json.loads(body['contents'][0]['parts'][0]['text'])
        except ValueError:
            data=None
        if data is not None and 'ordinary_trajectory' in data:
            reply={'notes':'Submission acknowledged. Population correctness remains unknown.'}
        elif data is not None and 'current_turns' in data:
            turn=data['current_turns'][-1]
            reply={'updates':[{'operation':'upsert','id':'cohort-uncertainty','kind':'caution',
                'applicability':'clinical cohort survival studies',
                'text':'Submission was recorded; population inference correctness is unknown.',
                'steps':[],'evidence':[{'turn_id':turn['id'],'field':'observation','quote':'Report submitted'}]}]}
        elif body['generationConfig']['responseJsonSchema']['title']=='CohortSubmission':
            reply={name:.5 for name in body['generationConfig']['responseJsonSchema']['required']}
        else:
            if self.tools<self.explore:
                tool={'tool':'query_sql','sql':'SELECT 1 AS conformance_constant'}
                self.tools+=1
            else:
                tool={'tool':'submit_cohort_report'}
            reply={'thought':'','tool_call':tool}
        return {'candidates':[{'content':{'parts':[{'text':json.dumps(reply)}]}}],
                'usageMetadata':{'promptTokenCount':100,'candidatesTokenCount':10,
                                 'thoughtsTokenCount':20,'totalTokenCount':130}}


@unittest.skipUnless(SOURCE.exists(),'actual pinned native source required')
class NativeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Require the native scientific runtime, not forged upstream classes.
        try:
            import lifelines
        except ImportError:
            raise unittest.SkipTest('isolated cohort scientific runtime required')
        cls.items,cls.corpus=cohort.identities(SOURCE)
        cls.parts=cohort.choose_partitions(cls.items,set())

    def setUp(self):
        # No model transport/auth networking is possible during these tests.
        for name in ('connect','connect_ex'):
            p=patch.object(socket.socket,name,side_effect=AssertionError('TEST ONLY socket network denied'))
            p.start();self.addCleanup(p.stop)
        p=patch.object(socket,'create_connection',side_effect=AssertionError('TEST ONLY socket network denied'))
        p.start();self.addCleanup(p.stop)

    def task(self,index=0):
        task,q=cohort.select_native_instance(SOURCE,self.items[index],self.corpus)
        self.addCleanup(cohort.close_task,task)
        return task,q

    def test_all20_fresh_selectors_keep_canonical_database_stage_and_local_zero(self):
        self.assertEqual(len(self.items),20)
        self.assertEqual([sum(x['stage']==s for x in self.items) for s in range(1,6)],[4]*5)
        for index in range(20):
            task,q=self.task(index)
            self.assertEqual(task.canonical_instance_index(0),index)
            self.assertEqual(q.instance_index,0)
            self.assertEqual(task.instances[0].info,task._metadata.instances[index])
            self.assertEqual(len(task.instances),1)
            self.assertEqual(cohort.file_hash(task.instances[0].db_path),self.items[index]['db_sha256'])
        task,_=self.task(19)
        last_id=task.instances[0].variant_id
        cohort.close_task(task) # selector reset otherwise overwrites the old DB handle
        task.reset_baseline_instance(0)
        self.assertEqual(task.instances[0].variant_id,last_id) # actual upstream reuse trap
        fresh,_=self.task(0)
        self.assertNotEqual(fresh.instances[0].variant_id,last_id)

    def test_prospective_split_covers_five_stages_and_never_rerolls_protected_ids(self):
        self.assertEqual({k:[x['index'] for x in v] for k,v in self.parts.items()},cohort.SPLITS)
        self.assertEqual([sum(x['stage']==s for x in self.parts['learn']) for s in range(1,6)],[2]*5)
        used=[x['id'] for p in self.parts.values() for x in p]
        self.assertEqual(len(used),len(set(used)))
        with self.assertRaisesRegex(ValueError,'no replacement'):
            cohort.choose_partitions(self.items,{self.items[5]['id']})
        spec={'arms':sorted(cohort.ARMS),'seed':61743,'partitions':self.parts}
        schedule=cohort.expected_trials(spec)
        self.assertEqual(len(schedule),165)
        self.assertEqual(schedule,cohort.expected_trials(spec))
        self.assertEqual(sum(x['branch']=='memory_removed' for x in schedule),15)
        self.assertFalse({x['instance']['id'] for x in schedule}&
                         {x['id'] for x in self.parts['final_reserve']})

    def test_native_six_tools_biased_fit_is_not_hidden_population_outcome(self):
        from src.interface import Response
        from src.tasks.cohort_studies.tool_schemas import ToolCallResponse
        task,q=self.task()
        tools=[{'tool':'get_database_metadata'},{'tool':'get_data_summary'},
               {'tool':'query_sql','sql':'SELECT 1 AS conformance_constant'},
               {'tool':'estimate_survival_by_group','group_expression':"'all'"},
               {'tool':'predict_cohort_survival','group_expression':"'all'"}]
        with patch.object(task,'_score_submission',wraps=task._score_submission) as hidden_grade:
            for tool in tools:
                step=task.step(Response(action=ToolCallResponse.model_validate({'thought':'','tool_call':tool})))
                self.assertFalse(step.observation.instance_complete)
                self.assertFalse(step.done)
                self.assertEqual(hidden_grade.call_count,0)
                self.assertFalse(task._instance_outcomes)
            # Within-study fit is ordinary; do not rename it a population reward.
            self.assertTrue('KL' in step.observation.content)
            self.assertEqual(task._executor.actions_used,5)
            step=task.step(Response(action=ToolCallResponse.model_validate(
                {'thought':'','tool_call':{'tool':'submit_cohort_report'}})))
            self.assertFalse(step.observation.instance_complete)
            self.assertEqual(task._executor.actions_used,5)
            self.assertEqual(hidden_grade.call_count,0)
            schema=step.next_query.response_schema
            self.assertEqual(schema.__name__,'CohortSubmission')
            self.assertEqual(len(schema.model_fields),108)
            for values in ({},{name:1.1 for name in schema.model_fields}):
                with self.assertRaises(ValueError):schema.model_validate(values)
            final=task.step(Response(action=schema.model_validate({name:.5 for name in schema.model_fields})))
            self.assertTrue(final.done and final.observation.instance_complete)
            self.assertEqual(hidden_grade.call_count,1)
            self.assertTrue('score' not in final.observation.content.lower())
            self.assertTrue('KL' not in final.observation.content)
            self.assertEqual(final.instance_outcome.raw_metric_name,'kl_information_gain_bits')

    def test_schema_switching_max20_explorations21_actor_completions(self):
        from src.interface import run_task
        cls=cohort.actor.make_system_class(SOURCE)
        with tempfile.TemporaryDirectory() as root:
            for count in (0,19,20):
                transport=Transport(count)
                actor=cls(project='TEST_ONLY',model='TEST_ONLY',environment_lineage='TEST_ONLY_COHORT',
                    arm='none',output_dir=str(Path(root)/str(count)),transport=transport)
                task,q=self.task()
                result=run_task(task,actor,reset_system=False,show_progress=False,phase='eval',initial_query=q)
                n=21 if count in (19,20) else 2
                self.assertEqual(len(actor.usage_records),n)
                self.assertEqual(len(transport.requests),n)
                self.assertEqual(task.total_interactions,n)
                self.assertEqual(result.instance_outcomes[0].metadata['steps'],count)
                self.assertEqual(transport.requests[0]['generationConfig']['responseJsonSchema'],q.response_schema.model_json_schema())
                self.assertEqual(transport.requests[-1]['generationConfig']['responseJsonSchema']['title'],'CohortSubmission')
                self.assertFalse(actor.messages)

    def test_no_extraction_or_checkpoint_at_free_submit_signal(self):
        from clbench_notes import make_notes_system_class
        from clbench_beliefs import make_beliefs_system_class
        with tempfile.TemporaryDirectory() as root:
            for arm,factory in [('notes',make_notes_system_class),('beliefs',make_beliefs_system_class)]:
                transport=Transport()
                cls=factory(SOURCE)
                config=dict(project='TEST_ONLY',model='TEST_ONLY',environment_lineage='TEST_ONLY_COHORT',
                            output_dir=str(Path(root)/arm),transport=transport,max_output_tokens=8192)
                actor=cls(**config);actor.reset()
                task,q=self.task()
                q.metadata['private_population_score']='HIDDEN_PRIVATE_EVALUATOR_VALUE'
                first=task.step(actor.respond(q))
                actor.observe(first.observation,next_query=first.next_query)
                self.assertFalse(actor.learning_usage_records)
                with self.assertRaises((ValueError,RuntimeError)):actor.snapshot()
                final=task.step(actor.respond(first.next_query))
                final.observation.metadata={'population_truth':'HIDDEN_PRIVATE_EVALUATOR_VALUE'}
                actor.observe(final.observation,next_query=types.SimpleNamespace(prompt='HIDDEN_PRIVATE_FUTURE_QUERY'))
                self.assertEqual(len(actor.usage_records),2)
                self.assertEqual(len(actor.learning_usage_records),1)
                self.assertTrue('HIDDEN_PRIVATE' not in json.dumps(transport.requests))
                self.assertTrue('instance_outcome' not in json.dumps(transport.requests[-1]))
                state=actor.snapshot()
                clone=cls(**dict(config,output_dir=str(Path(root)/(arm+'-clone'))))
                clone.restore(copy.deepcopy(state),frozen=True)
                self.assertEqual(clone.snapshot(),state)
                before,fp=cohort.counters(clone),clone.fingerprint()
                task,q=self.task()
                from src.interface import run_task
                run_task(task,clone,reset_system=False,show_progress=False,phase='eval',initial_query=q)
                events,learning_s=cohort.trial_usage(clone,before,0)
                cohort.assert_frozen(clone,fp,events,learning_s)
                self.assertEqual(actor.snapshot(),state)
                self.assertEqual(clone.snapshot(),state)

    def test_runner_actual_native_none_icl_curve_and_preserved_failures(self):
        with tempfile.TemporaryDirectory() as root:
            output=Path(root)
            plan={'kind':'twice-derived-cohort-v1','arms':['none','icl'],'seed':61743,
                  'partitions':self.parts,'corpus':self.corpus,'checkpoints':cohort.CHECKPOINTS,
                  'configuration':{'model':'TEST_ONLY'},'failure_policy':'terminal fixture',
                  'inference_scope':'TEST ONLY native mock generation; no performance'}
            plan['expected_trials']=cohort.expected_trials(plan)
            plan['plan_sha256']=cohort.digest(plan)
            (output/'manifest.json').write_text(json.dumps(plan))
            transport=Transport()
            def factory(source,p,arm,path):
                return cohort.actor.make_system_class(source)(project='TEST_ONLY',model='TEST_ONLY',
                    environment_lineage='TEST_ONLY_COHORT',arm=arm,output_dir=path,transport=transport)
            with patch.object(cohort,'verify_plan'),patch.object(cohort,'verify_imported_code'),\
                 patch.object(cohort,'verify_runtime_artifacts'),patch('builtins.print'):
                cohort.run_plan(SOURCE,output,factory=factory)
            rows=[json.loads(line) for line in (output/'records.jsonl').read_text().splitlines()]
            self.assertEqual(len(rows),53)
            self.assertEqual(len(transport.requests),106)
            self.assertTrue(all(x['native_actor_completions']==2 and x['native_budgeted_exploration_actions']==0 for x in rows))
            self.assertTrue(all(x['native_local_instance_index']==0 for x in rows))
            self.assertTrue(all(x['state_before_sha256']==x['state_after_sha256'] and x['learning']['model_calls']==0
                                for x in rows if x['phase']=='eval'))
            self.assertFalse({x['canonical_selection_index'] for x in rows}&set(cohort.SPLITS['final_reserve']))
            from scripts.analyze_cohort import summarize
            aggregate=summarize(plan,rows,completion=json.loads((output/'completion.json').read_text()))
            self.assertTrue(aggregate['complete'])
            self.assertEqual(aggregate['coverage']['completed'],53)
            self.assertIsNone(aggregate['confidence_intervals'])
            self.assertIsNone(aggregate['costs']['all_in_rate_estimate_usd']) # mock has no actual-send identities

    def test_selector_rejects_incorrect_stage_db_and_target_fingerprint(self):
        wrong=dict(self.items[7],stage=1)
        with self.assertRaisesRegex(ValueError,'mismatch'):
            cohort.select_native_instance(SOURCE,wrong,self.corpus)
        bad=copy.deepcopy(self.corpus);bad['artifacts']['ground_truth.json']='wrong'
        with self.assertRaisesRegex(ValueError,'corpus changed'):
            cohort.select_native_instance(SOURCE,self.items[7],bad)

    def test_partial_submission_failure_keeps_known_and_unknown_usage_no_population_reward(self):
        from clbench_capture import wrap_system
        class Failure(Transport):
            def generate(self,body):
                if body['generationConfig']['responseJsonSchema']['title']=='CohortSubmission':
                    raise RuntimeError('TEST ONLY unavailable provider on final phase')
                return super().generate(body)
        with tempfile.TemporaryDirectory() as root:
            p=Path(root)
            plan={'arms':['none','icl'],'seed':61743,'partitions':self.parts,'corpus':self.corpus,
                  'plan_sha256':'TEST_ONLY','failure_policy':'terminal fixture',
                  'inference_scope':'TEST ONLY native mock transport'}
            plan['expected_trials']=cohort.expected_trials(plan)
            (p/'manifest.json').write_text(json.dumps(plan))
            def factory(source,plan,arm,path):
                return cohort.actor.make_system_class(source)(project='TEST_ONLY',model='TEST_ONLY',
                    environment_lineage='TEST_ONLY_COHORT',arm=arm,output_dir=path,transport=Failure())
            with patch.object(cohort,'verify_plan'),patch.object(cohort,'verify_imported_code'),\
                 patch.object(cohort,'verify_runtime_artifacts'):
                with self.assertRaises(cohort.actor.ProviderRequestError):
                    cohort.run_plan(SOURCE,p,factory=factory,capture_factory=wrap_system)
            failure=json.loads((p/'failure.json').read_text())
            self.assertIsNone(failure['native_reward'])
            self.assertEqual(failure['completed_trials'],0)
            usage=failure['usage']['active_clone']['acting']
            self.assertEqual(len(usage),2)
            self.assertEqual(usage[0]['input_tokens'],100)
            self.assertIsNone(usage[1]['input_tokens'])
            self.assertIsNone(usage[1]['cost_usd'])
            failed_query=failure['capture_usage_reconciliation']['active_clone']['last_native_query']
            self.assertEqual(failed_query['response_schema']['title'],'CohortSubmission')
            self.assertEqual(failed_query['instance_index'],0)
            self.assertEqual(failure['already_computed_native_outcomes'],[])
            self.assertFalse((p/'completion.json').exists())
            self.assertFalse((p/'records.jsonl').exists())

    def test_writer_contract_failure_does_not_erase_already_computed_native_grade(self):
        from clbench_capture import wrap_system
        from clbench_notes import make_notes_system_class,NotesContractError
        class InvalidWriter(Transport):
            def generate(self,body):
                result=super().generate(body)
                if 'ordinary_trajectory' in body['contents'][0]['parts'][0]['text']:
                    result['candidates'][0]['content']['parts'][0]['text']=json.dumps({'notes':[]})
                return result
        with tempfile.TemporaryDirectory() as root:
            p=Path(root)
            plan={'arms':['notes'],'seed':61743,'partitions':self.parts,'corpus':self.corpus,
                  'plan_sha256':'TEST_ONLY','failure_policy':'terminal fixture',
                  'inference_scope':'TEST ONLY native mock transport'}
            # Begin with a training instance so that a writer executes after native grading.
            plan['expected_trials']=[{'arm':'notes','branch':'carry','phase':'learn','exposures':1,
                                     'instance':self.parts['learn'][0]}]
            (p/'manifest.json').write_text(json.dumps(plan))
            def factory(source,plan,arm,path):
                return make_notes_system_class(source)(project='TEST_ONLY',model='TEST_ONLY',
                    environment_lineage='TEST_ONLY_COHORT',output_dir=path,transport=InvalidWriter())
            with patch.object(cohort,'verify_plan'),patch.object(cohort,'verify_imported_code'),\
                 patch.object(cohort,'verify_runtime_artifacts'):
                with self.assertRaises(NotesContractError):
                    cohort.run_plan(SOURCE,p,factory=factory,capture_factory=wrap_system)
            failure=json.loads((p/'failure.json').read_text())
            self.assertEqual(failure['completed_trials'],0)
            outcomes=failure['already_computed_native_outcomes']
            self.assertEqual(len(outcomes),1)
            self.assertEqual(outcomes[0]['instance_id'],self.parts['learn'][0]['id'])
            self.assertEqual(outcomes[0]['raw_metric_name'],'kl_information_gain_bits')
            self.assertEqual(len(failure['usage']['notes']['learning']),1)
            self.assertFalse((p/'completion.json').exists())

    def test_actual_capture_keeps_both_phases_writer_usage_and_frozen_state(self):
        from clbench_capture import wrap_system
        from clbench_beliefs import make_beliefs_system_class
        from src.interface import run_task
        from src.trace_storage import TraceRecorder
        with tempfile.TemporaryDirectory() as root:
            p=Path(root)
            transport=Transport()
            cls=make_beliefs_system_class(SOURCE)
            kwargs=dict(project='TEST_ONLY',model='TEST_ONLY',environment_lineage='TEST_ONLY_COHORT',
                        transport=transport,max_output_tokens=8192)
            actor=wrap_system(cls(**kwargs,output_dir=p/'train'),capture_dir=p/'train-capture')
            actor.reset()
            task,q=self.task()
            q.metadata['private_score']='HIDDEN_PRIVATE_VALUE'
            train_trace=TraceRecorder(system_name=actor.name,task_name='cohort_studies',
                system_params={'arm':'beliefs'},task_params=cohort.PARAMS,phase='learn')
            train_result=run_task(task,actor,trace_recorder=train_trace,reset_system=False,
                show_progress=False,phase='learn',initial_query=q)
            train_data=train_trace.finalize(train_result)
            train_data['turns']=cohort.ordinary_turns(train_data)
            train_path=p/'train-trace.json';train_path.write_text(json.dumps(train_data))
            inventory={'beliefs':{q.instance_id:{'episode':'prior-training-episode','exposures':1,
                'path':str(train_path),'file_sha256':cohort.file_hash(train_path)}}}
            self.assertEqual(len(actor.usage_records),2)
            self.assertEqual(len(actor.learning_usage_records),1)
            captures=[json.loads(f.read_text()) for f in sorted((p/'train-capture').glob('request-*.json'))]
            self.assertEqual([x['kind'] for x in captures],['acting','acting','learning_or_auxiliary'])
            for request,record in zip(transport.requests,captures):
                self.assertTrue(request==record['request_body'],'capture must preserve exact request body')
                self.assertEqual(cohort.digest(request),record['request_body_sha256'])
                self.assertTrue('HIDDEN_PRIVATE' not in json.dumps(record),'query metadata excluded')
            state=actor.snapshot()
            clone=wrap_system(cls(**kwargs,output_dir=p/'clone'),capture_dir=p/'frozen-capture')
            clone.restore(state,frozen=True)
            before,fp=cohort.counters(clone),clone.fingerprint()
            task,q=self.task()
            eval_trace=TraceRecorder(system_name=clone.name,task_name='cohort_studies',
                system_params={'arm':'beliefs'},task_params=cohort.PARAMS,phase='eval')
            result=run_task(task,clone,trace_recorder=eval_trace,reset_system=False,
                show_progress=False,phase='eval',initial_query=q)
            events,learning_s=cohort.trial_usage(clone,before,0)
            cohort.assert_frozen(clone,fp,events,learning_s)
            frozen=[json.loads(f.read_text()) for f in sorted((p/'frozen-capture').glob('request-*.json'))]
            self.assertEqual(len(frozen),2)
            self.assertTrue(all(x['captured_learning_origins'] for x in frozen))
            self.assertTrue(all(x['ordinary_interventions'] for x in frozen))
            self.assertEqual(clone.snapshot(),state)
            data=eval_trace.finalize(result);data['turns']=cohort.ordinary_turns(data)
            cohort.map_learning_origins(data,'beliefs',inventory,1)
            expected=[{'episode':'prior-training-episode','span_index':1}]
            self.assertTrue(all(x['ordinary_interventions'][0]['learning_provenance']==expected for x in data['interactions']))
            self.assertEqual(data['turns'][0]['ordinary_interventions'][0]['learning_provenance'],expected)
            for arm,max_exposures in [('notes',1),('beliefs',0)]:
                with self.assertRaisesRegex(ValueError,'earlier same-arm'):
                    cohort.map_learning_origins(copy.deepcopy(data),arm,inventory,max_exposures)
            wrong=copy.deepcopy(data)
            wrong['interactions'][0]['captured_learning_origins'][0]['evidence'][0]['ordinary_source_sha256']='wrong'
            with self.assertRaisesRegex(ValueError,'hash differs'):
                cohort.map_learning_origins(wrong,'beliefs',inventory,1)
            wrong=copy.deepcopy(data)
            wrong['interactions'][0]['captured_learning_origins'][0]['evidence'][0]['quote']='fabricated outcome'
            with self.assertRaisesRegex(ValueError,'quote absent'):
                cohort.map_learning_origins(wrong,'beliefs',inventory,1)
            # Use the real exporter against these actual native/mock traces, not invented spans.
            from scripts import behavior_annotations as annotation
            eval_path=p/'eval-trace.json';eval_path.write_text(json.dumps(data))
            terminal=p/'terminal.json';terminal.write_text(json.dumps({'status':'completed','synthetic_test_only':True}))
            book={'version':1,'frozen_before_annotation':'2026-10-01T00:00:00Z',
                'definitions':annotation.DEFINITIONS,
                'categories':[{'id':'cohort','definition':'Cohort inference method',
                    'include':'Ordinary clinical-study inference actions','exclude':'Provider infrastructure failures',
                    'metrics':list(annotation.METRICS)}],
                'denominators':{m:{'unit_kind':'task','expected_units':1,
                    'population':'All fixed native mock evaluation reports in this test fixture',
                    'complete_inventory_attested':True} for m in annotation.METRICS}}
            corpus={'terminal_receipt':str(terminal),'traces':[],'units':[
                {'episode':'frozen-probe','metric':m,'category':'cohort','span_indices':[0,1]}
                for m in annotation.METRICS]}
            for identity,path,phase,order,history in [('prior-training-episode',train_path,'learn',0,[]),
                    ('frozen-probe',eval_path,'eval',1,['prior-training-episode'])]:
                corpus['traces'].append({'id':identity,'path':str(path),'sha256':cohort.file_hash(path),
                    'phase':phase,'order':order,'arm':'beliefs','checkpoint':1,'cluster':'one-population',
                    'stream':'TEST_ONLY','score':None,'hidden_gold':None,'available_history':history})
            book_path=p/'book.json';book_path.write_text(json.dumps(book))
            corpus_path=p/'corpus.json';corpus_path.write_text(json.dumps(corpus))
            annotation.export(corpus_path,book_path,p/'export',allow_synthetic=True)
            key=json.loads((p/'export/PRIVATE_IDENTITY_KEY.json').read_text())
            target=[value for value in key['interventions'].values() if value['learning_spans']]
            self.assertEqual(len(target),2)
            prior_id=next(identity for identity,value in key['episodes'].items() if value['id']=='prior-training-episode')
            self.assertTrue(all(key['spans'][span]['episode']==prior_id and key['spans'][span]['ordinal']==1
                for value in target for span in value['learning_spans']))
            packet=(p/'export/review/packet.json').read_text()
            self.assertNotIn('HIDDEN_PRIVATE_VALUE',packet)

    def test_bounded_transport_attempts_replace_terminal_rows_and_keep_writer_purpose(self):
        from clbench_capture import wrap_system
        from clbench_notes import make_notes_system_class
        from clbench_transport import BoundedTransport,RetryPolicy
        from scripts.test_clbench_transport import Clock,Auth,Session,Response
        from src.interface import run_task
        fixture=Transport()
        clock=Clock()
        # First acting invocation has unknown failed usage; writer has measured failed usage.
        statuses=iter([500,200,200,429,200])
        class DynamicSession(Session):
            def send(self,request,**kwargs):
                self.sends.append((request,kwargs));clock.now+=.1
                status=next(statuses)
                if status==500:return Response(500,{'error':{'status':'INTERNAL'}})
                if status==429:return Response(429,{'usageMetadata':{'promptTokenCount':20,
                    'candidatesTokenCount':1,'thoughtsTokenCount':2,'totalTokenCount':23}})
                payload=fixture.generate(json.loads(request.body));payload['modelVersion']='TEST_VERSION'
                payload['candidates'][0]['finishReason']='STOP'
                return Response(200,payload)
        session=DynamicSession([],clock)
        transport=BoundedTransport('https://example.invalid/generateContent',Auth(),
            policy=RetryPolicy(),clock=clock,sleep=clock.sleep,offline_session=session,
            normalize_usage=lambda result:dict(cohort.actor.normalize_usage(result,'TEST_ONLY',None),
                model_version=result.get('modelVersion'),
                finish_reasons=[c.get('finishReason') for c in result.get('candidates',[])]))
        with tempfile.TemporaryDirectory() as root:
            p=Path(root)
            cls=make_notes_system_class(SOURCE)
            system=wrap_system(cls(project='TEST_ONLY',model='TEST_ONLY',
                environment_lineage='TEST_ONLY_COHORT',transport=transport,output_dir=p/'store'),
                capture_dir=p/'captures')
            system.cohort_attempt_accounting=True;system.cohort_arm='notes'
            system.reset();before=cohort.counters(system)
            task,q=self.task()
            run_task(task,system,reset_system=False,show_progress=False,phase='learn',initial_query=q)
            self.assertEqual(len(system.usage_records),2)
            self.assertEqual(len(system.learning_usage_records),1)
            events,learning_s,inventory=cohort.cohort_trial_usage(system,before,0,0)
            self.assertEqual(inventory['transport_invocations'],3)
            self.assertEqual(inventory['actual_generation_sends'],5)
            self.assertEqual([i['cohort_phase'] for i in inventory['invocations']],['acting','acting','learning'])
            self.assertEqual(len(events['acting']),3)
            self.assertEqual(len(events['learning']),2)
            self.assertEqual([e['input_tokens'] for e in events['acting']],[None,100,100])
            self.assertEqual([e['input_tokens'] for e in events['learning']],[20,100])
            self.assertEqual(events['acting'][-1]['metadata']['model_version'],'TEST_VERSION')
            self.assertEqual(events['acting'][-1]['metadata']['finish_reasons'],['STOP'])
            self.assertEqual(events['acting'][-1]['metadata']['candidate_output_tokens'],10)
            self.assertEqual(events['acting'][-1]['reasoning_tokens'],20)
            self.assertEqual(cohort.usage_summary(events['acting'],2,0)['input_tokens'],None)
            self.assertEqual(len({e['metadata']['transport_attempt_id'] for group in events.values() for e in group}),5)
            self.assertEqual(clock.sleeps,[2,2])
            inventory['invocations'][0]['payload_sha256']='wrong'
            with patch.object(transport,'audit',return_value=inventory):
                with self.assertRaisesRegex(ValueError,'payload differs'):
                    cohort.provider_attempt_inventory(system)

    def test_all_six_composite_factories_are_lazy_and_share_explicit_retry_policy(self):
        from dataclasses import asdict
        from clbench_transport import RetryPolicy
        sdk_python=Path('/private/tmp/twice-memory-sdk-venv/bin/python')
        sdk_cache=Path('/private/tmp/twice-memory-sdk-cache')
        if not sdk_python.is_file() or not sdk_cache.is_dir():
            self.skipTest('existing pinned SDK runtime/cache required for constructor-only test')
        policy=asdict(RetryPolicy())
        plan={'configuration':{'project':'TEST_ONLY','model':'TEST_ONLY','location':'global',
                'environment_lineage':'TEST_ONLY_COHORT','max_output_tokens':8192,'temperature':0,
                'timeout':120,'pricing':None},'writer_max_output_tokens':8192,
            'mem0_configuration':{'sdk_python':str(sdk_python),'sdk_cache':str(sdk_cache),
                'embedding_model':'gemini-embedding-001','embedding_pricing':None,'sdk_rpc_timeout':600},
            'provider_runtime_registration':{'status':'offline_verified',
                'actor_and_native_sdk_same_retry_policy':True,
                'transport_factory':'clbench_transport:make_transport_factory',
                'mem0_factory':'clbench_resilient_mem0_system:make_resilient_mem0_system_class',
                'retry_policy':policy,'quota_project_id':None}}
        with tempfile.TemporaryDirectory() as root,\
             patch('clbench_transport.load_local_adc',side_effect=AssertionError('TEST ONLY ADC must remain unread')),\
             patch('clbench_resilient_mem0_system.ResilientSDKWorker',side_effect=AssertionError('TEST ONLY worker must remain unstarted')),\
             patch('clbench_mem0_system.SDKWorker',side_effect=AssertionError('TEST ONLY old worker must remain unstarted')):
            for arm in sorted(cohort.ARMS):
                system=cohort.resilient_system_factory(SOURCE,plan,arm,Path(root)/arm)
                self.assertEqual(asdict(system.transport.policy),policy)
                self.assertEqual(system.transport.audit()['actual_generation_sends'],0)
                self.assertEqual(system.cohort_arm,arm)
                self.assertFalse(system.usage_records)
                if arm.startswith('mem0_'):
                    self.assertIsNone(system.worker)
                    self.assertEqual(asdict(system.retry_policy),policy)
                    self.assertEqual(system._worker_config()['retry_policy'],policy)
                    self.assertEqual(system.sdk_rpc_timeout,600)


class Gates(unittest.TestCase):
    def test_standby_reuse_is_predeclared_before_calls_and_requires_reviewed_terminal_infrastructure(self):
        with tempfile.TemporaryDirectory() as root:
            p=Path(root);primary_dir=p/'primary';primary_dir.mkdir();standby_dir=p/'standby';standby_dir.mkdir()
            primary={'kind':'twice-derived-cohort-v1','configuration':{'model':'TEST_PRIMARY','project':'TEST_ONLY'},
                'planned_standby_model':'TEST_FALLBACK','arms':['none','icl'],'seed':1,'checkpoints':[0],
                'partitions':{'frozen_panel':[]},'corpus':{'test_only':True},'native_task_params':cohort.PARAMS,
                'writer_max_output_tokens':8192,'provider_runtime_registration':{},'mem0_configuration':{},
                'source_archive':[{'path':'TEST_ONLY','sha256':'a'*64}]}
            primary['plan_sha256']=cohort.digest(primary)
            manifest=primary_dir/'manifest.json';manifest.write_text(json.dumps(primary))
            standby=copy.deepcopy(primary);standby['configuration']['model']='TEST_FALLBACK'
            link=cohort.standby_link(manifest,standby)
            for field,value in [('corpus',{'changed':True}),('seed',2),
                    ('source_archive',[{'path':'TEST_ONLY','sha256':'b'*64}])]:
                wrong=copy.deepcopy(standby);wrong[field]=value
                with self.assertRaises(ValueError):cohort.standby_link(manifest,wrong)
            wrong=copy.deepcopy(standby);wrong['configuration']['temperature']=1
            with self.assertRaisesRegex(ValueError,'common actor'):
                cohort.standby_link(manifest,wrong)
            wrong=copy.deepcopy(standby);wrong['configuration']['model']='UNDECLARED'
            with self.assertRaisesRegex(ValueError,'declare this distinct'):
                cohort.standby_link(manifest,wrong)
            standby['standby_of']=link;standby['plan_sha256']='TEST_STANDBY_SHA'
            with self.assertRaisesRegex(ValueError,'terminal failure'):
                cohort.verify_standby_activation(standby,standby_dir)
            (primary_dir/'study-started.json').write_text('{}')
            with self.assertRaisesRegex(ValueError,'before either'):
                cohort.standby_link(manifest,standby)
            failure={'status':'failed','exception_type':'ProviderRequestError'}
            failure_path=primary_dir/'failure.json';failure_path.write_text(json.dumps(failure))
            activation={'reason':'provider_infrastructure_exhausted','reviewed_by_root':True,
                'primary_failure_sha256':cohort.file_hash(failure_path),
                'standby_plan_sha256':'TEST_STANDBY_SHA','infrastructure_evidence':['TEST ONLY HTTP500 exhausted']}
            activation_path=standby_dir/'standby-activation.json';activation_path.write_text(json.dumps(activation))
            cohort.verify_standby_activation(standby,standby_dir)
            wrong=copy.deepcopy(activation);wrong['primary_failure_sha256']='wrong'
            activation_path.write_text(json.dumps(wrong))
            with self.assertRaisesRegex(ValueError,'actual infrastructure'):
                cohort.verify_standby_activation(standby,standby_dir)
            activation['reason']='low_task_score';activation_path.write_text(json.dumps(activation))
            with self.assertRaisesRegex(ValueError,'actual infrastructure'):
                cohort.verify_standby_activation(standby,standby_dir)
            activation['reason']='provider_infrastructure_exhausted'
            failure['exception_type']='InvalidActorAction';failure_path.write_text(json.dumps(failure))
            activation['primary_failure_sha256']=cohort.file_hash(failure_path)
            activation_path.write_text(json.dumps(activation))
            with self.assertRaisesRegex(ValueError,'actual infrastructure'):
                cohort.verify_standby_activation(standby,standby_dir)

    def test_sdk_launch_registers_shared_base_and_rejects_unisolated_or_changed_home(self):
        with tempfile.TemporaryDirectory() as root:
            p=Path(root);(p/'bin').mkdir()
            lexical=p/'bin/python';lexical.symlink_to(Path(sys.executable).resolve())
            cfg=p/'pyvenv.cfg'
            valid=('home = '+str(Path(sys.executable).resolve().parent)+'\n'
                'version_info = '+'.'.join(map(str,sys.version_info[:3]))+'\n'
                'include-system-site-packages = false\n')
            cfg.write_text(valid)
            identity=cohort.sdk_launch_identity(lexical)
            self.assertEqual(identity['lexical_python'],str(lexical))
            self.assertEqual(identity['real_interpreter'],str(Path(sys.executable).resolve()))
            self.assertEqual(identity['venv_configuration_sha256'],cohort.file_hash(cfg))
            cfg.write_text(valid.replace('false','true'))
            with self.assertRaisesRegex(ValueError,'isolated matching'):
                cohort.sdk_launch_identity(lexical)
            cfg.write_text(valid.replace(str(Path(sys.executable).resolve().parent),str(p/'other-base')))
            with self.assertRaisesRegex(ValueError,'isolated matching'):
                cohort.sdk_launch_identity(lexical)

    def test_registration_requires_actual_factories_complete_policy_and_adapter_sources(self):
        from dataclasses import asdict
        from clbench_transport import RetryPolicy
        registration={'status':'offline_verified','actor_and_native_sdk_same_retry_policy':True,
            'transport_factory':'clbench_transport:make_transport_factory',
            'mem0_factory':'clbench_resilient_mem0_system:make_resilient_mem0_system_class',
            'retry_policy':asdict(RetryPolicy()),'quota_project_id':None}
        cohort.validate_execution_registration(registration)
        partial=copy.deepcopy(registration);del partial['retry_policy']['backoff_s']
        with self.assertRaisesRegex(ValueError,'complete explicit'):
            cohort.validate_execution_registration(partial)
        wrong=copy.deepcopy(registration);wrong['status']='draft'
        with self.assertRaisesRegex(ValueError,'independently reviewed'):
            cohort.validate_execution_registration(wrong)
        wrong=copy.deepcopy(registration);wrong['source_files']=['/private/tmp/unregistered.json']
        with self.assertRaisesRegex(ValueError,'adapter Python'):
            cohort.validate_execution_registration(wrong)

    def test_missing_intervention_evidence_is_unknown_explicit_empty_stays_empty(self):
        trace={'interactions':[{'response':{'action':{},'metadata':{}},'query':{'prompt':'ordinary'},
                               'observation':{'content':'recorded'}}]}
        first=cohort.ordinary_turns(trace)[0]
        self.assertNotIn('ordinary_interventions',first)
        self.assertNotIn('ordinary_interventions',trace['interactions'][0])
        trace['interactions'][0]['response']['metadata']={'ordinary_interventions':[],
             'frozen_history_message_count':7,'captured_learning_origins':[]}
        second=cohort.ordinary_turns(trace)[0]
        self.assertEqual(second['ordinary_interventions'],[])
        self.assertEqual(second['frozen_history_message_count'],7)
        self.assertEqual(second['captured_learning_origins'],[])
        self.assertEqual(trace['interactions'][0]['ordinary_interventions'],[])
        self.assertEqual(trace['interactions'][0]['frozen_history_message_count'],7)
        trace['interactions'][0]['response']['metadata']['ordinary_interventions']='unknown string'
        with self.assertRaises(ValueError):cohort.ordinary_turns(trace)

    def test_no_plan_without_capture_and_symmetric_provider_runtime_review(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(ValueError,'freeze gated'):
                cohort.make_plan(SOURCE,Path(root)/'new',project='TEST_ONLY',model='TEST_ONLY',
                    arms=['none','icl'],prior_manifests=['unused'],runtime_roots=['unused'],pricing=None)
            self.assertFalse((Path(root)/'new').exists())

    def test_protection_receipt_includes_unexecuted_reserves_and_unknown_shape_fails(self):
        with tempfile.TemporaryDirectory() as root:
            p=Path(root)/'protected.json'
            p.write_text(json.dumps({'partitions':{'final_reserve':[{'id':'cohort_studies:example'}]}}))
            ids,_=cohort.protected_instances([p])
            self.assertEqual(ids,{'cohort_studies:example'})
            p.write_text('{"status":"failed"}')
            with self.assertRaisesRegex(ValueError,'unsupported'):cohort.protected_instances([p])


if __name__=='__main__':unittest.main()
