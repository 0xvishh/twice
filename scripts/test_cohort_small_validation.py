"""Actual native two-episode mechanics with mocked provider, no networking."""
import copy
import json
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch

from scripts import cohort_small_validation as small
from scripts.test_clbench_cohort_transactions import Transport,SOURCE


class GroundedTransport(Transport):
    def generate(self,body):
        if 'updates' not in body['generationConfig']['responseJsonSchema'].get('properties',{}):
            return super().generate(body)
        self.requests.append(copy.deepcopy(body))
        payload=json.loads(body['contents'][0]['parts'][0]['text'])
        turn=payload['current_turns'][-1]
        proposal={'updates':[{'operation':'upsert','id':'cohort-uncertainty','kind':'caution',
            'applicability':'clinical cohort survival studies',
            'text':'Submission recorded; population correctness remains unknown.','steps':[],
            'evidence':[{'turn_id':turn['id'],'field':'observation','quote':'Report submitted'}]}]}
        return {'candidates':[{'finishReason':'STOP','content':{'parts':[{'text':json.dumps(proposal)}]}}],
            'usageMetadata':{'promptTokenCount':100,'candidatesTokenCount':10,'thoughtsTokenCount':20,'totalTokenCount':130}}


@unittest.skipUnless(SOURCE.exists(),'actual pinned native source required')
class SmallValidationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.items,cls.corpus=small.base.identities(SOURCE)

    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.output=Path(self.temp.name)
        self.requests=[]
        for name in ('connect','connect_ex'):
            p=patch.object(socket.socket,name,side_effect=AssertionError('network denied'))
            p.start();self.addCleanup(p.stop)
        p=patch.object(socket,'create_connection',side_effect=AssertionError('network denied'))
        p.start();self.addCleanup(p.stop)
        self.template={'configuration':{'project':'TEST_ONLY','model':'TEST_ONLY',
            'environment_lineage':'TEST_ONLY','pricing':None},'writer_max_output_tokens':8192,
            'corpus':self.corpus,'partitions':{'learn':[self.items[1]],'frozen_panel':[self.items[7]]}}
        self.plan={**self.template,'kind':small.KIND,'expected_trials':small.schedule(self.template),
                   'scope':'TEST ONLY','plan_sha256':'TEST_ONLY'}
        (self.output/'manifest.json').write_text(json.dumps(self.plan))

    def factory(self,mode='ok'):
        def make(source,plan,arm,path):
            transport=GroundedTransport() if mode=='grounded' else Transport(mode)
            self.requests.append(transport)
            p=copy.deepcopy(plan);p['configuration']['transport']=transport
            return small.base.system_factory(source,p,arm,path)
        return make

    def validate(self,mode='ok'):
        with patch.object(small,'verify_plan',return_value=self.template),\
                patch.object(small.base,'verify_imported_code'),patch.object(small.base,'verify_runtime_artifacts'):
            small.run_plan(SOURCE,self.output,factory=self.factory(mode))

    def test_fixed_schedule_is_one_train_one_frozen(self):
        self.assertEqual([(x['phase'],x['instance']['index']) for x in small.schedule(self.template)],
                         [('learn',1),('eval',7)])

    def test_actual_native_end_to_end_persisted_reopen_negative_grades_are_allowed(self):
        self.validate()
        receipt=json.loads((self.output/'completion.json').read_text())
        rows=[json.loads(line) for line in (self.output/'records.jsonl').read_text().splitlines()]
        self.assertEqual(len(rows),2)
        self.assertTrue(receipt['mechanics_passed'])
        self.assertEqual(receipt['completed_native_episodes'],2)
        self.assertTrue(rows[0]['learner_commit']);self.assertFalse(rows[1]['learner_commit'])
        self.assertEqual(rows[1]['usage_events']['learning'],[])
        self.assertEqual(rows[1]['learning']['wall_s'],0)
        self.assertEqual(rows[0]['state_after_sha256'],rows[1]['state_before_sha256'])
        self.assertEqual(receipt['accepted_belief_revisions'],0)
        self.assertEqual(receipt['frozen_interactions_with_mapped_direct_advice'],0)
        self.assertEqual(receipt['learned_checkpoint_file_sha256'],small.base.file_hash(self.output/'learned-checkpoint.json'))
        self.assertFalse((self.output/'failure.json').exists())
        self.assertEqual(sum(len(t.requests) for t in self.requests),5)
        with self.assertRaisesRegex(ValueError,'started/terminal'):
            self.validate()

    def test_actor_contract_failure_stops_before_second_episode(self):
        with self.assertRaisesRegex(RuntimeError,'native grade absent'):
            self.validate('actor')
        failure=json.loads((self.output/'failure.json').read_text())
        self.assertEqual(failure['recorded_native_episode_attempts'],1)
        self.assertEqual(failure['completed_native_episodes'],0)
        self.assertEqual(sum(len(t.requests) for t in self.requests),1)
        self.assertFalse((self.output/'learned-checkpoint.json').exists())
        self.assertFalse((self.output/'completion.json').exists())
        self.assertEqual(len(failure['recorded_usage']),1)

    def test_actual_saved_source_quote_maps_into_frozen_delivered_advice(self):
        self.validate('grounded')
        receipt=json.loads((self.output/'completion.json').read_text())
        self.assertEqual(receipt['accepted_belief_revisions'],1)
        self.assertGreater(receipt['frozen_interactions_with_mapped_direct_advice'],0)
        rows=[json.loads(line) for line in (self.output/'records.jsonl').read_text().splitlines()]
        data=json.loads((self.output/(rows[1]['trial']+'.json')).read_text())
        references=[ref for interaction in data['interactions']
            for advice in interaction.get('ordinary_interventions',[])
            for ref in advice.get('learning_provenance',[])]
        self.assertTrue(references)
        self.assertTrue(all(ref['episode']==rows[0]['trial'] for ref in references))

    def test_writer_contract_failure_keeps_native_grade_but_stops_no_probe(self):
        with self.assertRaisesRegex(RuntimeError,'did not commit'):
            self.validate('writer')
        rows=[json.loads(line) for line in (self.output/'records.jsonl').read_text().splitlines()]
        self.assertEqual(len(rows),1)
        self.assertTrue(small.finite_grade(rows[0]))
        self.assertFalse(rows[0]['learner_commit'])
        self.assertEqual(rows[0]['status'],'learner_contract_failure')
        self.assertEqual(sum(len(t.requests) for t in self.requests),3)


if __name__=='__main__':
    unittest.main()
