"""Safe descriptive accounting for the registered cohort study; no model calls.

Complete-panel means only. One latent population supports no independent-world
confidence interval. Provider attempts are deduplicated across trial and terminal
failure ledgers; missing billing stays unknown. This never reads patient records,
actor requests, checkpoints, hidden references or native action bodies.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import statistics


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def expected_tag(number, spec):
    return (f"{number:03d}-{spec['arm']}-{spec['branch']}-{spec['phase']}"
            f"-k{spec['exposures']}-study{spec['instance']['index']}")


def collect_costs(records, failure):
    """Only actual-send identifiers support additive generation accounting."""
    events, unknown_operations, unmatched = {}, [], 0
    collections = [record['usage_events'] for record in records]
    collections.extend((failure or {}).get('usage', {}).values())
    for collection in collections:
        for phase, rows in collection.items():
            for event in rows:
                metadata = event.get('metadata') or {}
                identity = metadata.get('transport_attempt_id') or metadata.get('attempt_id')
                if identity is None:
                    if event.get('call_type') == 'memory_operation':
                        unknown_operations.append({'phase': phase,
                            'model_requests': metadata.get('model_requests')})
                    else:
                        unmatched += 1
                    continue
                key = (event.get('provider'), identity)
                if key in events and events[key] != event:
                    raise ValueError('conflicting usage for the same actual-send identity')
                events[key] = event
    categories = {}
    for event in events.values():
        kind = 'embedding' if event['call_type'] == 'embedding' else 'generation'
        rows = categories.setdefault(kind, [])
        rows.append(event)
    result = {'unique_measured_sends': len(events),
              'unknown_memory_operations': len(unknown_operations),
              'unmatched_usage_rows': unmatched, 'categories': {}}
    for kind in ('generation', 'embedding'):
        rows = categories.get(kind, [])
        fields = {}
        for field in ('input_tokens', 'output_tokens', 'reasoning_tokens',
                      'cached_input_tokens', 'total_tokens', 'billable_character_count', 'cost_usd'):
            values = [(event.get('metadata') or {}).get(field) if field == 'billable_character_count'
                      and event.get(field) is None else event.get(field) for event in rows]
            if any(v is not None and (not finite(v) or v < 0) for v in values):
                raise ValueError('invalid measured provider usage')
            known = [v for v in values if v is not None]
            fields[field] = {'known_subtotal': sum(known),
                'unknown_sends': sum(v is None for v in values),
                'complete_total': sum(known) if len(known) == len(values) else None}
        result['categories'][kind] = {'sends': len(rows), 'fields': fields}
    generation = categories.get('generation', [])
    candidates = []
    for event in generation:
        meta = event.get('metadata') or {}
        values = [meta.get('candidate_output_tokens'),
                  (event.get('operation_metadata') or {}).get('candidate_output_tokens'),
                  (meta.get('raw_usage_counts') or {}).get('candidatesTokenCount')]
        known = [v for v in values if v is not None]
        if any(type(v) is not int or v < 0 for v in known) or len(set(known)) > 1:
            raise ValueError('conflicting or invalid measured candidate counts')
        candidates.append(known[0] if known else None)
    result['categories']['generation']['candidate_output_tokens'] = {
        'known_subtotal': sum(v for v in candidates if v is not None),
        'unknown_sends': sum(v is None for v in candidates)}
    purpose_rows = {}
    for event in events.values():
        meta = event.get('metadata') or {}
        purpose = ('native_sdk_embedding' if event['call_type'] == 'embedding' else
                   'native_sdk_writer' if meta.get('sdk_role') == 'extraction' else
                   'actor_writer' if meta.get('phase') == 'learning' else 'actor_generation')
        purpose_rows.setdefault(purpose, []).append(event)
    result['by_purpose'] = {name: {
        'sends': len(rows), 'known_usd_subtotal': sum(row['cost_usd'] for row in rows if row.get('cost_usd') is not None),
        'unknown_usd_sends': sum(row.get('cost_usd') is None for row in rows)}
        for name, rows in purpose_rows.items()}
    errors = sum('accounting_error_type' in inventory or bool(inventory.get('uncorrelated_capture_requests')) for inventory in
                 (failure or {}).get('provider_invocation_audits', {}).values())
    result['uncorrelated_provider_inventories'] = errors
    totals = [result['categories'][kind]['fields']['cost_usd']['complete_total']
              for kind in ('generation', 'embedding')]
    result['all_in_rate_estimate_usd'] = (sum(totals) if all(v is not None for v in totals)
        and not unknown_operations and not unmatched and not errors else None)
    result['scope'] = 'rate estimates, not invoice; auth/setup/snapshot wall time excluded from money'
    return result


def summarize(plan, records, *, failure=None, completion=None):
    if (failure is not None and completion is not None
            or failure is not None and failure.get('status') != 'failed'
            or completion is not None and completion.get('status') != 'completed'):
        raise ValueError('one valid terminal status required; filenames alone are not evidence')
    if plan.get('kind') != 'twice-derived-cohort-v1':
        raise ValueError('registered cohort plan required')
    unsigned = {k: v for k, v in plan.items() if k != 'plan_sha256'}
    if digest(unsigned) != plan['plan_sha256']:
        raise ValueError('canonical registration digest differs')
    expected = {expected_tag(i, spec): spec for i, spec in enumerate(plan['expected_trials'])}
    if [record['trial'] for record in records] != list(expected)[:len(records)]:
        raise ValueError('completed records must be the registered sequential prefix')
    lookup = {}
    for record in records:
        tag = record['trial']
        if tag in lookup or tag not in expected or record['plan_sha256'] != plan['plan_sha256']:
            raise ValueError('duplicate, unregistered or wrong-plan trial')
        spec = expected[tag]
        if any(record.get(k) != spec[k] for k in ('arm', 'phase', 'branch', 'exposures', 'instance')):
            raise ValueError('trial identity differs from its registration')
        if (not finite(record['reward']) or type(record['success']) is not bool
                or record['status'] != ('ok' if record['success'] else 'task_failed')):
            raise ValueError('invalid completed native grade')
        if record['phase'] == 'eval' and (not isinstance(record['state_before_sha256'], str)
                or not re.fullmatch(r'[0-9a-f]{64}', record['state_before_sha256'])
                or record['state_before_sha256'] != record['state_after_sha256']
                or record.get('evaluator_outcomes_supplied_to_learner') is not False):
            raise ValueError('frozen/native-feedback contract violated')
        if record['phase'] == 'eval' and (record['usage_events'].get('learning')
                or record.get('learning', {}).get('wall_s') != 0):
            raise ValueError('frozen evaluation performed extraction or lacks zero learning time')
        lookup[tag] = record
    failed_tag = (failure or {}).get('trial')
    failed = int(failed_tag in expected and failed_tag not in lookup)
    if failure and failure.get('completed_trials') != len(records):
        raise ValueError('terminal failure completion count differs')
    complete = completion is not None
    if complete and (failure is not None or completion.get('plan_sha256') != plan['plan_sha256']
            or completion.get('completed_trials') != len(expected) or len(records) != len(expected)):
        raise ValueError('completion receipt does not establish full declared coverage')
    groups = {}
    panel_ids = {}
    for arm in plan['arms']:
        for checkpoint in plan['checkpoints']:
            for branch in ('carry', 'memory_removed'):
                tags = [tag for tag, spec in expected.items() if spec['phase'] == 'eval'
                        and (spec['arm'], spec['exposures'], spec['branch']) == (arm, checkpoint, branch)]
                if not tags:
                    continue
                identities = {expected[tag]['instance']['id'] for tag in tags}
                if len(identities) != len(tags):
                    raise ValueError('duplicate instance in frozen panel')
                panel_ids[arm, checkpoint, branch] = identities
                rows = [lookup[tag] for tag in tags if tag in lookup]
                full = len(rows) == len(tags)
                groups[arm, checkpoint, branch] = {'arm': arm, 'exposures': checkpoint,
                    'branch': branch, 'completed': len(rows), 'planned': len(tags),
                    'mean_native_information_gain_bits': statistics.mean(r['reward'] for r in rows) if full else None,
                    'successes': sum(r['success'] for r in rows),
                    'success_rate': statistics.mean(r['success'] for r in rows) if full else None,
                    'complete_panel': full}
    contrasts = []
    for arm in plan['arms']:
        for checkpoint in plan['checkpoints']:
            row, baseline = groups.get((arm, checkpoint, 'carry')), groups.get(('none', checkpoint, 'carry'))
            cold, none_cold = groups.get((arm, 0, 'carry')), groups.get(('none', 0, 'carry'))
            compared = [row, baseline, cold, none_cold]
            keys = [(arm, checkpoint, 'carry'), ('none', checkpoint, 'carry'),
                    (arm, 0, 'carry'), ('none', 0, 'carry')]
            identity_sets = [panel_ids[key] for key in keys if key in panel_ids]
            if identity_sets and any(ids != identity_sets[0] for ids in identity_sets):
                raise ValueError('contrasts require the same registered instance panel')
            full = all(x is not None and x['complete_panel'] for x in compared)
            value = lambda x: x['mean_native_information_gain_bits']
            removed = groups.get((arm, checkpoint, 'memory_removed'))
            if removed and panel_ids[arm, checkpoint, 'memory_removed'] != panel_ids[arm, checkpoint, 'carry']:
                raise ValueError('memory-removal comparison has a different panel')
            contrasts.append({'arm': arm, 'exposures': checkpoint,
                'vs_none_mean_bits': value(row)-value(baseline) if full else None,
                'own_cold_change_bits': value(row)-value(cold) if full else None,
                'none_adjusted_cold_change_bits': (value(row)-value(cold))-(value(baseline)-value(none_cold)) if full else None,
                'memory_removal_difference_bits': value(row)-value(removed) if row and removed
                    and row['complete_panel'] and removed['complete_panel'] else None,
                'scope': 'descriptive same registered panel; no independent-world or causal generalization'})
    costs = collect_costs(records, failure)
    if failure is None and completion is None:
        costs['all_in_rate_estimate_usd'] = None
        costs['nonterminal_scope'] = 'in-flight or future requests may be absent; no complete spend claim'
    return {'kind': 'twice-cohort-safe-descriptive-aggregate-v1', 'plan_sha256': plan['plan_sha256'],
        'model': plan['configuration']['model'], 'complete': complete,
        'terminal_receipt_present': failure is not None or completion is not None,
        'coverage': {'completed': len(records), 'planned': len(expected), 'failed_without_completed_record': failed,
                     'unattempted': len(expected)-len(records)-failed,
                     'learning_completed': sum(r['phase'] == 'learn' for r in records)},
        'panels': list(groups.values()), 'contrasts': contrasts,
        'costs': costs, 'confidence_intervals': None,
        'scope': plan['inference_scope'],
        'behavior_metrics': None,
        'behavior_scope': 'exact delivery/provenance capture is not independent annotation or observed absence of harm',
        'failed_postgrade_scope': 'any already computed outcome in failure receipt remains partial, excluded from complete panels'}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('study', type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    paths = [args.study/name for name in ('manifest.json', 'records.jsonl', 'failure.json', 'completion.json')]
    inputs = {p.name: p.read_bytes() for p in paths if p.exists()}
    if not {'failure.json', 'completion.json'} & inputs.keys():
        raise ValueError('terminal receipt required; running study is not a terminal aggregate')
    plan = json.loads(inputs['manifest.json'])
    records = [json.loads(line) for line in inputs.get('records.jsonl', b'').splitlines()]
    result = summarize(plan, records,
        failure=json.loads(inputs['failure.json']) if 'failure.json' in inputs else None,
        completion=json.loads(inputs['completion.json']) if 'completion.json' in inputs else None)
    result['input_byte_hashes'] = {name: hashlib.sha256(raw).hexdigest() for name, raw in inputs.items()}
    if any((args.study/name).read_bytes() != raw for name, raw in inputs.items()):
        raise ValueError('study inputs changed during analysis')
    if args.output.resolve().is_relative_to(args.study.resolve()) or args.output.exists():
        raise ValueError('fresh aggregate path outside preserved study required')
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2, allow_nan=False)+'\n')
    print(json.dumps({'output': str(args.output), 'coverage': result['coverage']}))


if __name__ == '__main__':
    main()
