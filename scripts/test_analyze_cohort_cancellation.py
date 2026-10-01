"""Synthetic cancelled-prefix checks only; no SDK, provider or task calls."""
import copy
import unittest

from scripts.analyze_cohort_cancellation import attempt_event, summarize_cancelled, within
from scripts.test_analyze_cohort_transactions import fixture, partial_receipt
from scripts.analyze_cohort_transactions import expected_tag
from pathlib import Path


def cancelled_fixture():
    plan, rows, _ = fixture()
    prefix = rows[:1]
    active = expected_tag(1, plan['expected_trials'][1])
    captured = partial_receipt(plan, prefix)['checkpoint_counts']
    receipt = {'kind': 'twice-external-user-cancellation-v1',
        'producer': 'root external controller, not cohort runner',
        'status': 'cancelled_by_user', 'signal': 'SIGINT', 'observed_exit_code': 130,
        'canonical_plan_sha256': plan['plan_sha256'], 'completed_record_prefix_count': 1,
        'completed_trial_tags': [prefix[0]['trial']], 'active_unrecorded_trial': active,
        'active_trial_native_grade': None, 'active_trace_instance_outcomes_count': 0,
        'new_native_learning_trials': 0, 'active_captured_request_count': 2,
        'active_captured_response_count': 1, 'unresolved_captured_invocations': 1,
        'active_known_finished_generation_attempts': 2,
        'planned_unattempted_trials': len(plan['expected_trials'])-2}
    attempts = [{'id': 'SYNTHETIC_INTERRUPTED/1', 'actual_send_started': True,
                 'http_status': 429, 'raw_usage_counts': {}, 'normalized_usage': None},
                {'id': 'SYNTHETIC_INTERRUPTED/2', 'actual_send_started': True,
                 'http_status': 200, 'raw_usage_counts': {'promptTokenCount': 10},
                 'normalized_usage': {'input_tokens': 10, 'output_tokens': 3,
                     'cost_usd': .01, 'operation_metadata': {'candidate_output_tokens': 2}}}]
    return plan, prefix, receipt, captured, attempts


class CancelledAggregateTests(unittest.TestCase):
    def test_external_status_and_unknown_remainder_are_not_runner_failure_or_send(self):
        args = cancelled_fixture()
        originals = copy.deepcopy(args)
        result = summarize_cancelled(*args)
        self.assertEqual(args, originals)
        self.assertEqual(result['status'], 'cancelled_by_user')
        self.assertFalse(result['runner_terminal_receipt_generated'])
        self.assertEqual(result['validation_adapter']['kind'], 'in_memory_terminal_contract_adapter_only')
        self.assertEqual(result['costs']['unique_measured_sends'], 3)
        self.assertEqual(result['costs']['unresolved_cancelled_invocations'], 1)
        self.assertIsNone(result['cancellation']['unresolved_actual_wire_send_started'])
        self.assertIsNone(result['costs']['all_in_rate_estimate_usd'])
        self.assertTrue(all(p['mean_native_information_gain_bits'] is None for p in result['panels']))
        self.assertTrue(all(p['none_adjusted_cold_change_bits'] is None for p in result['contrasts']))
        self.assertIsNone(result['confidence_intervals'])
        self.assertIsNone(result['behavior_metrics'])

    def test_rejects_fabricated_original_terminal(self):
        args = list(cancelled_fixture())
        args[2]['producer'] = 'cohort runner'
        with self.assertRaises(ValueError): summarize_cancelled(*args)

    def test_rejects_wrong_plan_signal_exit_or_prefix(self):
        for field, value in [('canonical_plan_sha256', 'b'*64), ('signal', 'SIGTERM'),
                             ('observed_exit_code', 0), ('completed_record_prefix_count', 2)]:
            with self.subTest(field=field):
                args = list(cancelled_fixture()); args[2][field] = value
                with self.assertRaises(ValueError): summarize_cancelled(*args)

    def test_rejects_interrupted_grade_or_unregistered_active_assignment(self):
        for field, value in [('active_trial_native_grade', 0), ('active_trace_instance_outcomes_count', 1),
                             ('active_unrecorded_trial', 'UNREGISTERED'), ('new_native_learning_trials', 1)]:
            with self.subTest(field=field):
                args = list(cancelled_fixture()); args[2][field] = value
                with self.assertRaises(ValueError): summarize_cancelled(*args)

    def test_rejects_mismatched_send_or_capture_denominators(self):
        for field, value in [('active_captured_response_count', 2), ('unresolved_captured_invocations', 0),
                             ('active_known_finished_generation_attempts', 3), ('planned_unattempted_trials', 0)]:
            with self.subTest(field=field):
                args = list(cancelled_fixture()); args[2][field] = value
                with self.assertRaises(ValueError): summarize_cancelled(*args)

    def test_rejects_duplicate_or_unstarted_additive_receipts(self):
        args = list(cancelled_fixture()); args[4][1]['id'] = args[4][0]['id']
        with self.assertRaises(ValueError): summarize_cancelled(*args)
        args = list(cancelled_fixture()); args[4][0]['actual_send_started'] = False
        with self.assertRaises(ValueError): summarize_cancelled(*args)

    def test_rejects_prefix_learning_or_state_mutation(self):
        args = list(cancelled_fixture()); args[1][0]['phase'] = 'learn'
        with self.assertRaises(ValueError): summarize_cancelled(*args)
        args = list(cancelled_fixture()); args[1][0]['state_after_sha256'] = 'c'*64
        with self.assertRaises(ValueError): summarize_cancelled(*args)

    def test_paths_cannot_escape_preserved_namespace(self):
        with self.assertRaises(ValueError): within(Path('/private/tmp/SYNTHETIC'), '../elsewhere')
        with self.assertRaises(ValueError): within(Path('/private/tmp/SYNTHETIC'), '.')

    def test_failed_usage_absence_does_not_turn_default_reasoning_or_cache_into_zero(self):
        receipt = cancelled_fixture()[-1][0]
        receipt['normalized_usage'] = {'reasoning_tokens': 0, 'cached_input_tokens': 0}
        row = attempt_event(receipt, 'PUBLIC_SYNTHETIC')
        self.assertIsNone(row['reasoning_tokens'])
        self.assertIsNone(row['cached_input_tokens'])
        self.assertIsNone(row['cost_usd'])
        self.assertTrue(row['metadata']['failed_usage_absence_kept_unknown'])
        self.assertEqual(receipt['normalized_usage']['reasoning_tokens'], 0)

    def test_known_failed_usage_retained_when_provider_really_reports_quantities(self):
        receipt = cancelled_fixture()[-1][0]
        receipt['normalized_usage'] = {'input_tokens': 10, 'output_tokens': 3, 'cost_usd': .01}
        receipt['raw_usage_counts'] = {'promptTokenCount': 10, 'candidatesTokenCount': 3}
        row = attempt_event(receipt, 'PUBLIC_SYNTHETIC')
        self.assertEqual(row['input_tokens'], 10)
        self.assertEqual(row['cost_usd'], .01)


if __name__ == '__main__':
    unittest.main()
