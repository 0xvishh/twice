"""Synthetic offline contract tests; no live study traces or paid judges."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

from scripts import behavior_annotations as b


class AnnotationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='twice-behavior-SYNTHETIC-')
        self.root = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)
        self.book = {'version': 1, 'frozen_before_annotation': '2026-10-01T00:00:00Z',
                     'definitions': b.DEFINITIONS,
                     'categories': [{'id': 'schema', 'definition': 'Schema applicability',
                                     'include': 'Wrong schema action or schema procedure',
                                     'exclude': 'Provider and infrastructure errors', 'metrics': list(b.METRICS)}],
                     'denominators': {m: {'unit_kind': 'task', 'expected_units': 1,
                                         'population': 'Every synthetic target task in the complete fixture inventory',
                                         'complete_inventory_attested': True} for m in b.METRICS}}
        self.put('book.json', self.book)
        self.put('terminal.json', {'status': 'completed', 'synthetic_test_only': True})
        def turn(action, text, complete=False, interventions=None):
            return {'query': {'prompt': 'Inspect the public synthetic schema.', 'instance_id': 'task-1',
                              'metadata': {'gold': 'HIDDEN_GOLD_SENTINEL'}},
                    'response': {'action': {'action': 'QUERY', 'content': action},
                                 'metadata': {'arm': 'opaque-treatment-name'}},
                    'observation': {'content': text, 'instance_complete': complete,
                                    'metadata': {'reference': 'HIDDEN_GOLD_SENTINEL'}},
                    'ordinary_interventions': interventions or []}
        prior = {'status': 'completed', 'phase': 'learn', 'result': {'score': 0.12345},
                 'interactions': [turn('inspect schema', 'Known schema invariant.'),
                                  turn('use known schema', 'Question 1: CORRECT!\n', True)]}
        target = {'status': 'completed', 'phase': 'eval', 'result': {'score': 0.12345},
                  'interactions': [turn('use missing schema', 'ERROR: missing schema', interventions=[
                      {'kind': 'advice', 'content': 'Use the missing schema.', 'position': 'before_action'},
                      {'kind': 'advice', 'content': 'Inspect then use the known schema.', 'position': 'before_action',
                       'learning_provenance': [{'episode': 'prior', 'span_index': i} for i in range(2)]}]),
                      turn('repeat missing schema', 'ERROR: missing schema'),
                      turn('inspect schema', 'Known schema invariant.'),
                      turn('use known schema', 'Question 1: CORRECT!\n', True)]}
        self.put('prior.json', prior); self.put('target.json', target)
        self.corpus = {'terminal_receipt': str(self.root / 'terminal.json'),
          'traces': [{'id': name, 'path': str(self.root / (name + '.json')),
                      'sha256': b.sha((self.root / (name + '.json')).read_bytes()),
                      'phase': phase, 'order': order, 'arm': 'opaque-treatment-name',
                      'checkpoint': 927, 'cluster': 'single-environment', 'stream': 'order-one',
                      'score': 0.12345, 'hidden_gold': 'HIDDEN_GOLD_SENTINEL', 'available_history': history}
                     for name, phase, order, history in [('prior', 'learn', 0, []), ('target', 'eval', 1, ['prior'])]],
          'units': [{'episode': 'target', 'metric': m, 'category': 'schema', 'span_indices': [0, 1, 2, 3]} for m in b.METRICS]}
        self.put('corpus.json', self.corpus)
        self.output = self.root / 'export'
        b.export(self.root / 'corpus.json', self.root / 'book.json', self.output, allow_synthetic=True)
        self.packet_path = self.output / 'review/packet.json'
        self.key_path = self.output / 'PRIVATE_IDENTITY_KEY.json'
        self.packet, self.packet_hash = b.read(self.packet_path)
        self.key, _ = b.read(self.key_path)
        self.units = {u['metric']: u for u in self.packet['units']}
        self.episodes = {self.key['episodes'][e['id']]['id']: e for e in self.packet['episodes']}
        self.prior = self.episodes['prior']['spans']
        self.target = self.episodes['target']['spans']

    def put(self, name, value):
        path = self.root / name
        path.write_text(json.dumps(value, indent=2) + '\n')
        return path

    def coder(self, name):
        return {'reviewer_id': name, 'packet_sha256': self.packet_hash,
                'codebook_sha256': self.packet['codebook_sha256'], 'suspected_unblinding': 'Synthetic only; none asserted.',
                'decisions': [{'unit_id': u['id'], 'eligibility': 'uncertain', 'decision': 'abstain', 'events': [],
                               'rationale': 'Synthetic contract test, no human coding.', 'uncertainty': 'No efficacy interpretation.'}
                              for u in self.packet['units']]}

    def event(self, index=0):
        return {'target_spans': [self.target[index]['id']], 'earlier_spans': [self.prior[0]['id']],
                'earlier_outcome_spans': [self.prior[1]['id']], 'outcome_spans': [self.target[index]['id']],
                'intervention_ids': [], 'outcome_kind': 'failed_action',
                'explanation': 'Synthetic failed action repeats a resolved schema error.',
                'uncertainty': 'Synthetic fixture only; no real behavior claim.',
                'relatedness': 'Same synthetic schema precondition.', 'earlier_resolved': True,
                'avoidability': 'Captured resolved schema evidence makes the same unsupported choice avoidable.',
                'failure_origin': 'agent_strategy'}

    def positive(self, coder, metric, events):
        d = next(d for d in coder['decisions'] if d['unit_id'] == self.units[metric]['id'])
        d.update(eligibility='yes', decision='present', events=events)
        return d

    def validate(self, left, right, adjudication=None):
        paths = [self.put('coder-' + c['reviewer_id'] + '.json', c) for c in (left, right)]
        adj = self.put('adjudication.json', adjudication) if adjudication else None
        return b.validate(self.packet_path, self.key_path, paths, adj)

    def test_blinding_and_source_hashes(self):
        text = self.packet_path.read_text()
        self.assertNotIn('opaque-treatment-name', text)
        self.assertNotIn('HIDDEN_GOLD_SENTINEL', text)
        self.assertNotIn(str(self.root), text)
        self.assertNotIn('0.12345', text)
        self.assertIn('opaque-treatment-name', self.key_path.read_text())
        self.assertEqual({e['source_sha256'] for e in self.key['episodes'].values()},
                         {t['sha256'] for t in self.corpus['traces']})
        self.assertEqual(self.packet_path.stat().st_mode & 0o777, 0o600)

    def test_running_study_refused(self):
        self.put('terminal.json', {'status': 'running'})
        with self.assertRaisesRegex(b.ContractError, 'terminal'):
            b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other')

    def test_provider_error_requires_explicit_study_halt_policy(self):
        self.put('terminal.json', {'status': 'provider_error', 'synthetic_test_only': True})
        with self.assertRaisesRegex(b.ContractError, 'terminal'):
            b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other', allow_synthetic=True)
        self.put('terminal.json', {'status': 'provider_error', 'synthetic_test_only': True,
                                  'policy': 'halt incomplete study; retain billable usage, no selective retry or fabricated native reward'})
        b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other', allow_synthetic=True)

    def test_missing_denominator_refused(self):
        self.book['denominators']['harm']['expected_units'] = None
        self.put('book.json', self.book)
        with self.assertRaisesRegex(b.ContractError, 'denominator'):
            b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other', allow_synthetic=True)

    def test_empty_source_cannot_manufacture_span(self):
        source = json.loads((self.root / 'target.json').read_text())
        source['interactions'] = []
        self.put('target.json', source)
        self.corpus['traces'][1]['sha256'] = b.sha((self.root / 'target.json').read_bytes())
        self.put('corpus.json', self.corpus)
        with self.assertRaisesRegex(b.ContractError, 'no invented'):
            b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other', allow_synthetic=True)

    def test_future_codebook_freeze_refused(self):
        self.book['frozen_before_annotation'] = '2999-01-01T00:00:00Z'
        self.put('book.json', self.book)
        with self.assertRaisesRegex(b.ContractError, 'future'):
            b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other', allow_synthetic=True)

    def test_future_history_refused(self):
        self.corpus['traces'][0]['order'] = 2
        self.put('corpus.json', self.corpus)
        with self.assertRaisesRegex(b.ContractError, 'future'):
            b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other', allow_synthetic=True)

    def test_invalid_earlier_annotation_refused(self):
        a, c = self.coder('A'), self.coder('B')
        event = self.event(); event['earlier_spans'] = [self.target[1]['id']]
        self.positive(a, 'repeated_mistake', [event])
        with self.assertRaisesRegex(b.ContractError, 'nonavailable'):
            self.validate(a, c)

    def test_missing_coder_unit_refused(self):
        a, c = self.coder('A'), self.coder('B'); a['decisions'].pop()
        with self.assertRaisesRegex(b.ContractError, 'denominator decision'):
            self.validate(a, c)

    def test_abstention_never_creates_zero_harm_or_ci(self):
        report = self.validate(self.coder('A'), self.coder('B'))
        self.assertTrue(report['adjudication_complete'])
        self.assertIsNone(report['agreement'][0]['substantive_label_agreement'])
        for row in report['behavior_metrics']:
            self.assertIsNone(row['assessed_event_count'])
            self.assertIsNone(row['complete_event_count'])
            self.assertIsNone(row['interval'])
            self.assertIsNone(row['zero_harm_upper_bound'])
            self.assertEqual(row['independent_clusters'], 1)

    def test_repeated_mistakes_are_counts_not_probability(self):
        a, c = self.coder('A'), self.coder('B')
        self.positive(a, 'repeated_mistake', [self.event(0), self.event(1)])
        c = copy.deepcopy(a); c['reviewer_id'] = 'B'
        report = self.validate(a, c)
        row = next(r for r in report['behavior_metrics'] if r['metric'] == 'repeated_mistake')
        self.assertEqual(row['assessed_event_count'], 2)
        self.assertEqual(row['events_per_assessed_opportunity'], 2)

    def test_harm_requires_attribution_not_task_failure(self):
        a, c = self.coder('A'), self.coder('B')
        event = self.event(); event.update(intervention_ids=[self.target[0]['interventions'][0]['id']],
                                         harm_kind='incorrect_action', causal_basis='cooccurrence',
                                         attribution='The task failed after advice, which alone proves nothing.')
        self.positive(a, 'harm', [event])
        with self.assertRaisesRegex(b.ContractError, 'co-occurrence'):
            self.validate(a, c)

    def test_false_selection_and_harm_separate(self):
        a = self.coder('A'); event = self.event()
        event.update(intervention_ids=[self.target[0]['interventions'][0]['id']],
                     inapplicability='The selected missing schema contradicts captured schema evidence.')
        self.positive(a, 'false_selection', [event])
        c = copy.deepcopy(a); c['reviewer_id'] = 'B'
        report = self.validate(a, c)
        by = {r['metric']: r for r in report['behavior_metrics']}
        self.assertEqual(by['false_selection']['assessed_event_count'], 1)
        self.assertIsNone(by['harm']['assessed_event_count'])

    def test_disagreement_requires_adjudication_including_span_counts(self):
        a, c = self.coder('A'), self.coder('B')
        self.positive(a, 'repeated_mistake', [self.event(0)])
        d = self.positive(c, 'repeated_mistake', [self.event(0), self.event(1)])
        report = self.validate(a, c)
        self.assertIsNone(report['behavior_metrics'])
        self.assertEqual(len(report['disagreement_units']), 1)
        adjudicated = copy.deepcopy(d); adjudicated['reviewers_considered'] = ['A', 'B']
        adj = {'packet_sha256': self.packet_hash, 'adjudicator_id': 'C', 'decisions': [adjudicated]}
        report = self.validate(a, c, adj)
        self.assertTrue(report['adjudication_complete'])
        self.assertEqual(report['adjudicated_units'], 1)

    def test_strategy_reuse_requires_ordered_concrete_alignment(self):
        a = self.coder('A'); event = self.event()
        event.update(target_spans=[self.target[2]['id'], self.target[3]['id']],
                     earlier_spans=[self.prior[0]['id'], self.prior[1]['id']],
                     outcome_spans=[self.target[3]['id']], outcome_kind='goal_reached',
                     intervention_ids=[self.target[0]['interventions'][1]['id']],
                     ordered_steps='Inspect then use known schema.', preconditions='Same schema.',
                     slot_values='Category schema slot matches observed target.',
                     delivery_before_unnecessary_exploration='Delivered before the first target action.',
                     evidence_level='observational_trace',
                     traceability='Captured intervention provenance names both earlier procedure actions.',
                     step_alignment=[{'earlier_span': self.prior[i]['id'], 'target_span': self.target[i+2]['id']} for i in range(2)])
        self.positive(a, 'strategy_reuse', [event]); c = copy.deepcopy(a); c['reviewer_id'] = 'B'
        self.assertTrue(self.validate(a, c)['adjudication_complete'])
        event['step_alignment'].reverse()
        with self.assertRaisesRegex(b.ContractError, 'order changed'):
            self.validate(a, c)

    def test_changed_source_refused(self):
        with (self.root / 'target.json').open('a') as out:
            out.write(' ')
        with self.assertRaisesRegex(b.ContractError, 'trace changed'):
            self.validate(self.coder('A'), self.coder('B'))

    def test_negative_needs_observed_outcome(self):
        a = self.coder('A')
        d = next(d for d in a['decisions'] if d['unit_id'] == self.units['harm']['id'])
        d.update(eligibility='yes', decision='absent', reviewed_spans=self.units['harm']['opportunity_spans'])
        with self.assertRaisesRegex(b.ContractError, 'observed outcome'):
            self.validate(a, self.coder('B'))

    def test_missing_intervention_capture_is_unknown_not_zero(self):
        # Pure validation fixture: no source-data mutation or live file access.
        packet = copy.deepcopy(self.packet)
        target = next(e for e in packet['episodes'] if e['id'] == self.episodes['target']['id'])
        target['spans'][0]['intervention_capture'] = 'unavailable'
        d = next(d for d in self.coder('A')['decisions'] if d['unit_id'] == self.units['harm']['id'])
        d.update(eligibility='yes', decision='absent', reviewed_spans=self.units['harm']['opportunity_spans'],
                 outcome_spans=[self.target[3]['id']])
        with self.assertRaisesRegex(b.ContractError, 'missing intervention capture'):
            b.decision_check(d, self.units['harm'], packet, self.key)

    def test_evidence_disagreement_not_hidden_by_matching_labels(self):
        a, c = self.coder('A'), self.coder('B')
        event = self.event(); event.update(intervention_ids=[self.target[0]['interventions'][0]['id']],
                                         inapplicability='Synthetic schema contradiction.')
        self.positive(a, 'false_selection', [event]); other = copy.deepcopy(event)
        other['intervention_ids'] = [self.target[0]['interventions'][1]['id']]
        self.positive(c, 'false_selection', [other])
        self.assertIsNone(self.validate(a, c)['behavior_metrics'])

    def test_selected_task_subset_cannot_manufacture_denominator(self):
        self.corpus['units'][0]['span_indices'] = [0]
        self.put('corpus.json', self.corpus)
        with self.assertRaisesRegex(b.ContractError, 'complete ordinary episode'):
            b.export(self.root / 'corpus.json', self.root / 'book.json', self.root / 'other', allow_synthetic=True)


if __name__ == '__main__':
    unittest.main()
