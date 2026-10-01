"""Read-only mechanism counts from committed training records, never eval files."""
from __future__ import annotations
import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def ordinary_outcome(content):
    if re.match(r'^Question \d+: CORRECT!\n', content):
        return 'explicit_task_correct'
    if re.match(r'^Question \d+: (?:INCORRECT\.|TIMED OUT|Query budget exceeded)', content):
        return 'explicit_task_failure'
    if re.search(r'(?:SQL (?:error|execution error)|^ERROR:)', content, re.I | re.M):
        return 'query_execution_error'
    return 'nonterminal_query_execution_without_error_marker'


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--study', required=True, type=Path)
    p.add_argument('--output', required=True, type=Path)
    p.add_argument('--max-exposures', type=int, default=1)
    p.add_argument('--v2-replay', type=Path)
    a = p.parse_args()
    if a.output.exists():
        raise ValueError('new output required; preserve previous diagnostic cut')
    raw = (a.study / 'records.jsonl').read_bytes()
    records = [json.loads(s) for s in raw.splitlines() if s.endswith(b'}')]
    records = [r for r in records if r.get('phase') == 'learn' and r.get('status') == 'ok'
               and r['exposures'] <= a.max_exposures]
    rows, states = [], {}
    for r in records:
        name = f"{r['arm']}-learn-k{r['exposures']}-i{r['instance']}.json"
        data = (a.study / name).read_bytes()
        x = json.loads(data)
        if x.get('phase') != 'learn' or x.get('status') != 'completed':
            raise ValueError('record is not backed by completed training artifact')
        interactions = x['interactions']
        if any(t['query']['instance_id'] != r['instance'] for t in interactions):
            raise ValueError('training instance identity changed')
        artifact = x.get('system_artifacts') or {}
        # Observe is forbidden for frozen actors. Cumulative frozen retrieves,
        # usage and panel artifacts are deliberately not inspected or counted.
        observes = [b.get('audit', {}) for b in artifact.get('bridge_audits', [])
                    if b.get('operation') == 'observe'][-len(interactions):]
        row = {'arm': r['arm'], 'instance': r['instance'], 'exposures': r['exposures'],
               'training_file': name, 'training_sha256': digest(data),
               'actions': len(interactions),
               'action_kinds': dict(Counter(t['response']['action']['action'] for t in interactions)),
               'ordinary_feedback': dict(Counter(ordinary_outcome(t['observation']['content']) for t in interactions)),
               'instance_completion_count': sum(t['observation']['instance_complete'] for t in interactions),
               'actions_with_context': sum(bool(t['response']['metadata'].get('context_injected')) for t in interactions),
               'record_delivery': r['delivery'], 'learning_model_calls': r['learning']['model_calls'],
               'state_changed': r['state_before_sha256'] != r['state_after_sha256']}
        if r['arm'] in ('v2', 'reset'):
            row['final_observe_audit'] = {k: observes[-1].get(k) for k in
                                        ('events', 'playbooks', 'supported', 'task_success_learning', 'coverage')}
        if r['arm'] == 'experience':
            proposals = [q for q in artifact.get('proposal_reports', []) if q['instance_id'] == r['instance']]
            row['extraction_reports'] = [{'accepted_count': len(q['accepted_card_ids']),
                                          'rejected_count': len(q['rejected']), 'rejections': q['rejected'],
                                          'parse_type': q.get('response_diagnostic', {}).get('parse_type')}
                                         for q in proposals]
            row['observed_outcome_labels'] = dict(Counter(b.get('ordinary_outcome') for b in observes))
            # Read only stored cards whose snapshot consists entirely of the
            # completed training instances selected at the initial record cut.
            path = Path(artifact['audit_path']).with_suffix('') / 'experience.json'
            state_bytes = path.read_bytes()
            state = json.loads(state_bytes)
            known = {z['instance'] for z in records if z['arm'] == 'experience'}
            if set(state['instances']) <= known:
                turns = {t['id']: t for t in state['turns']}
                states['experience'] = {'sha256': digest(state_bytes), 'instances': state['instances'],
                    'cards': [{'id': c['id'], 'label': c['label'], 'steps': len(c['procedure']),
                               'evidence_outcomes': dict(Counter(turns[t]['outcome'] for t in c['evidence_turns'])),
                               'retired': c['retired_by'] is not None} for c in state['cards']]}
            else:
                states['experience'] = {'scope': 'live store advanced beyond captured training cut; not inspected'}
        if r['arm'].startswith('mem0_'):
            # Only extraction/add RPC audits; cumulative panel search operations
            # and returned memory text are excluded.
            operations = [q for q in artifact.get('memory_operation_audits', [])
                          if q['operation'] == 'observe_episode'][-1:]
            row['native_adds'] = [{
                'error_type': op['error_type'], 'native_sdk_error_count': len(op['native_sdk_errors']),
                'calls': [{k: q.get(k) for k in ('role', 'operation', 'input_tokens', 'output_tokens',
                                                'cost_usd', 'usage_complete', 'error_type', 'http_attempts',
                                                'billable_character_count', 'truncated')}
                          for q in op['request_audit']['sdk_calls']]
            } for op in operations]
            row['terminal_native_result_counts'] = [b.get('native_result_count') for b in observes if b.get('instance_complete')]
            row['native_version'] = artifact.get('mem0_version')
            row['native_source'] = artifact.get('mem0_source')
        rows.append(row)
    report = {'kind': 'completed-training mechanism cut; no efficacy comparison',
              'study_directory_name': a.study.name, 'records_cut_sha256': digest(raw),
              'max_exposures': a.max_exposures, 'completed_training_records': len(rows),
              'scope': 'read completed learn artifacts only; exclude eval answers, cumulative frozen retrieval audits, in-flight and uncommitted training artifacts; no provider calls or learned-store mutation',
              'rows': rows, 'scoped_stored_state': states}
    if a.v2_replay:
        report['pure_v2_replay'] = json.loads(a.v2_replay.read_text())
        assert any(r['training_sha256'] == report['pure_v2_replay']['training_artifact_sha256'] for r in rows)
    a.output.parent.mkdir(parents=True, exist_ok=True)
    a.output.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({'completed_training_records': len(rows), 'arms': [r['arm'] for r in rows],
                      'report_sha256': digest(a.output.read_bytes())}))


if __name__ == '__main__':
    main()
