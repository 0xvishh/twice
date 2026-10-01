"""Synthetic evidence-integrity checks, never native tasks or model requests."""
import copy
import unittest

from scripts.analyze_cohort import collect_costs, digest, expected_tag, summarize


def fixture():
    trials = []
    for checkpoint in (0, 1):
        for arm in ('none', 'beliefs'):
            for index in (3, 7, 11):
                trials.append(dict(arm=arm, phase='eval', branch='carry', exposures=checkpoint,
                                   instance={'index': index, 'id': f'cohort_studies:fixture{index}'}))
    for index in (3, 7, 11):
        trials.append(dict(arm='beliefs', phase='eval', branch='memory_removed', exposures=1,
                           instance={'index': index, 'id': f'cohort_studies:fixture{index}'}))
    plan = {'kind': 'twice-derived-cohort-v1', 'arms': ['none', 'beliefs'], 'checkpoints': [0, 1],
            'configuration': {'model': 'SYNTHETIC'}, 'inference_scope': 'one SYNTHETIC latent population',
            'expected_trials': trials}
    plan['plan_sha256'] = digest(plan)
    records = []
    for number, spec in enumerate(trials):
        reward = (2 if spec['arm'] == 'beliefs' and spec['exposures'] == 1
                  and spec['branch'] == 'carry' else 1)
        records.append(dict(trial=expected_tag(number, spec), plan_sha256=plan['plan_sha256'],
            **copy.deepcopy(spec), status='ok', success=True, reward=reward,
            state_before_sha256='a'*64, state_after_sha256='a'*64,
            evaluator_outcomes_supplied_to_learner=False,
            learning={'wall_s': 0},
            usage_events={'acting': [event(f'actor/{number}')], 'retrieval': [], 'learning': []}))
    return plan, records


def event(identity, cost=.01, kind='completion'):
    return {'call_type': kind, 'provider': 'vertex_ai', 'input_tokens': 10, 'output_tokens': 2,
            'reasoning_tokens': 1, 'cached_input_tokens': 0, 'total_tokens': 12, 'cost_usd': cost,
            'metadata': {'transport_attempt_id': identity, 'phase': 'acting'}}


class AggregateTests(unittest.TestCase):
    def test_complete_panel_contrasts_and_ablation_no_ci(self):
        plan, records = fixture()
        result = summarize(plan, records, completion={'status': 'completed', 'plan_sha256': plan['plan_sha256'], 'completed_trials': 15})
        self.assertTrue(result['complete'])
        row = next(r for r in result['contrasts'] if r['arm'] == 'beliefs' and r['exposures'] == 1)
        self.assertEqual(row['none_adjusted_cold_change_bits'], 1)
        self.assertEqual(row['memory_removal_difference_bits'], 1)
        self.assertIsNone(result['confidence_intervals'])
        self.assertIsNone(result['behavior_metrics'])

    def test_partial_panel_does_not_fill_missing_grade_with_zero(self):
        plan, records = fixture()
        result = summarize(plan, records[:2], failure={'status': 'failed', 'trial': records[2]['trial'], 'completed_trials': 2})
        self.assertEqual(result['coverage']['unattempted'], 12)
        row = result['panels'][0]
        self.assertEqual(row['completed'], 2)
        self.assertIsNone(row['mean_native_information_gain_bits'])
        self.assertTrue(all(r['none_adjusted_cold_change_bits'] is None for r in result['contrasts']))

    def test_losing_native_grade_kept_in_denominator(self):
        plan, records = fixture()
        records[0].update(reward=-2, success=False, status='task_failed')
        result = summarize(plan, records)
        self.assertEqual(result['panels'][0]['mean_native_information_gain_bits'], 0)
        self.assertEqual(result['panels'][0]['successes'], 2)
        self.assertFalse(result['complete'])  # all records do not replace completion receipt

    def test_cumulative_failure_usage_deduplicates_actual_attempts(self):
        plan, records = fixture()
        failure = {'usage': {'none': {'acting': [copy.deepcopy(records[0]['usage_events']['acting'][0]), event('failed/1', None)]}}}
        result = collect_costs(records[:1], failure)
        self.assertEqual(result['unique_measured_sends'], 2)
        fields = result['categories']['generation']['fields']['cost_usd']
        self.assertEqual(fields['known_subtotal'], .01)
        self.assertEqual(fields['unknown_sends'], 1)
        self.assertIsNone(result['all_in_rate_estimate_usd'])

    def test_embedding_unknown_price_preserves_measured_tokens(self):
        _, records = fixture()
        embedding = event('sdk/1', None, 'embedding')
        embedding['metadata'].update(billable_character_count=123, sdk_role='embedding')
        records[0]['usage_events']['retrieval'] = [embedding]
        result = collect_costs(records[:1], None)
        self.assertEqual(result['categories']['embedding']['fields']['input_tokens']['complete_total'], 10)
        self.assertEqual(result['categories']['embedding']['fields']['billable_character_count']['complete_total'], 123)
        self.assertEqual(result['by_purpose']['native_sdk_embedding']['sends'], 1)
        self.assertIsNone(result['all_in_rate_estimate_usd'])

    def test_conflicting_attempt_rejected(self):
        _, records = fixture()
        failure = {'usage': {'none': {'acting': [event('actor/0', .02)]}}}
        with self.assertRaises(ValueError): collect_costs(records[:1], failure)

    def test_unknown_rpc_and_unmatched_rows_cannot_claim_zero_spend(self):
        failure = {'usage': {'none': {'retrieval': [{'call_type': 'memory_operation', 'metadata': {'model_requests': None}},
                                                  {'call_type': 'completion', 'cost_usd': 0}]}}}
        result = collect_costs([], failure)
        self.assertEqual(result['unknown_memory_operations'], 1)
        self.assertEqual(result['unmatched_usage_rows'], 1)
        self.assertIsNone(result['all_in_rate_estimate_usd'])

    def test_failed_invocation_correlation_with_no_rows_is_unknown(self):
        result = collect_costs([], {'provider_invocation_audits': {'active': {'accounting_error_type': 'ValueError'}}})
        self.assertEqual(result['uncorrelated_provider_inventories'], 1)
        self.assertIsNone(result['all_in_rate_estimate_usd'])
        result = collect_costs([], {'provider_invocation_audits': {'active': {'uncorrelated_capture_requests': 1}}})
        self.assertIsNone(result['all_in_rate_estimate_usd'])

    def test_measured_actor_candidate_raw_counts_preserved_and_conflicts_rejected(self):
        _, records = fixture()
        meta = records[0]['usage_events']['acting'][0]['metadata']
        meta['raw_usage_counts'] = {'candidatesTokenCount': 3}
        result = collect_costs(records[:1], None)
        self.assertEqual(result['categories']['generation']['candidate_output_tokens']['known_subtotal'], 3)
        meta['candidate_output_tokens'] = 4
        with self.assertRaises(ValueError): collect_costs(records[:1], None)

    def test_separate_actor_and_native_writer_purposes(self):
        _, records = fixture()
        actor_writer = event('writer/1'); actor_writer['metadata']['phase'] = 'learning'
        sdk_writer = event('sdk/1'); sdk_writer['metadata'].update(sdk_role='extraction', phase='learning')
        records[0]['usage_events']['learning'] = [actor_writer, sdk_writer]
        result = collect_costs(records[:1], None)
        self.assertEqual(set(result['by_purpose']), {'actor_generation', 'actor_writer', 'native_sdk_writer'})

    def test_duplicate_wrong_plan_and_false_completion_fail_closed(self):
        plan, records = fixture()
        with self.assertRaises(ValueError): summarize(plan, [records[0], records[0]])
        edited = copy.deepcopy(plan); edited['configuration']['model'] = 'OTHER'
        with self.assertRaises(ValueError): summarize(edited, records)
        with self.assertRaises(ValueError): summarize(plan, records[:2], completion={'status': 'completed', 'plan_sha256': plan['plan_sha256'], 'completed_trials': 15})

    def test_nonfinite_or_changed_frozen_grade_rejected(self):
        plan, records = fixture()
        records[0]['reward'] = float('nan')
        with self.assertRaises(ValueError): summarize(plan, records)
        records[0]['reward'] = 1; records[0]['state_after_sha256'] = 'b'*64
        with self.assertRaises(ValueError): summarize(plan, records)

    def test_patient_action_and_hidden_outcome_are_not_exported(self):
        plan, records = fixture()
        records[0]['native_outcome'] = {'sentinel': 'DO_NOT_EXPORT_HIDDEN_SCORE_DETAILS'}
        records[0]['action'] = {'sql': 'DO_NOT_EXPORT_PATIENT_QUERY'}
        result = summarize(plan, records)
        raw = str(result)
        self.assertNotIn('DO_NOT_EXPORT', raw)

    def test_nonterminal_helper_does_not_claim_complete_spend(self):
        plan, records = fixture()
        result = summarize(plan, records)
        self.assertFalse(result['terminal_receipt_present'])
        self.assertIsNone(result['costs']['all_in_rate_estimate_usd'])

    def test_frozen_extraction_or_unknown_learning_time_rejected(self):
        plan, records = fixture()
        records[0]['usage_events']['learning'] = [event('writer/1')]
        with self.assertRaises(ValueError): summarize(plan, records)
        records[0]['usage_events']['learning'] = []
        records[0]['learning']['wall_s'] = None
        with self.assertRaises(ValueError): summarize(plan, records)

    def test_changed_registered_panel_cannot_produce_matched_contrast(self):
        plan, records = fixture()
        plan['expected_trials'][3]['instance']['id'] = 'cohort_studies:OTHER'
        plan['plan_sha256'] = digest({k: v for k, v in plan.items() if k != 'plan_sha256'})
        for record, spec in zip(records, plan['expected_trials']):
            record['plan_sha256'] = plan['plan_sha256']
            record['instance'] = copy.deepcopy(spec['instance'])
        with self.assertRaises(ValueError): summarize(plan, records)


if __name__ == '__main__':
    unittest.main()
