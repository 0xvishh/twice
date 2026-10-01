"""Offline public-task replay; publish hashes/counts, never donor text or keys."""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import socket
import subprocess
import sys

PIN = '5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26'
DB = 'edf8ee80ff125de0bfd6c37a1d185efa9e3037ce28eb1bd1d32ae0829bd264a6'
QUESTIONS = 'f98e515c14b74f4d30c29401fb79cca9ceeb15fe9ee2432b10265a4a649d1771'
DONOR = '72c0f25203ee18a17f0843e1bdecbab2b801b150c5f63e21adc2c02805c1f0ca'
TRACE = 'ca85f5f2beb5d3b68c5bb15027e8ebd1a05d265fb9fb6ee78bd7a84482238f52'


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--upstream', type=Path, required=True)
    p.add_argument('--feasibility', type=Path, required=True)
    p.add_argument('--gate', type=Path, required=True)
    p.add_argument('--public-output', type=Path, required=True)
    a = p.parse_args()
    assert not a.public_output.exists(), 'proof output already exists'
    assert subprocess.check_output(['git', '-C', str(a.upstream), 'rev-parse', 'HEAD'], text=True).strip() == PIN
    assert not subprocess.check_output(['git', '-C', str(a.upstream), 'status', '--porcelain'], text=True).strip()
    db = a.upstream / 'data/database_exploration/products.db'
    qs = a.upstream / 'data/database_exploration/questions.json'
    assert sha(db) == DB and sha(qs) == QUESTIONS
    donor_path = a.gate / 'ordinary-donor.json'
    trace_path = a.feasibility / 'none/none-store-zwxlw_4g.jsonl'
    assert sha(donor_path) == DONOR and sha(trace_path) == TRACE
    donor = json.loads(donor_path.read_text())
    assert len(donor) == 15
    assert all(set(x) == {'prompt', 'action', 'observation'} for x in donor)
    assert all(set(x['action']) == {'action', 'content'} for x in donor)
    trace = [json.loads(s) for s in trace_path.read_text().splitlines()]
    actions = [r for r in trace if r['type'] == 'action' and r['instance_id'] == '1']
    observations = [r for r in trace if r['type'] == 'observation' and r['instance_id'] == '1']
    assert len(actions) == len(observations) == len(donor)
    for d, act, obs in zip(donor, actions, observations):
        assert d == {'prompt': act['prompt'], 'action': act['action'], 'observation': obs['content']}
        assert act['instance_index'] == 0 and act['turn'] == obs['turn']
    manifest = json.loads((a.feasibility / 'none/manifest.json').read_text())
    cfg = manifest['system_config']
    assert manifest['upstream_commit'] == PIN and manifest['task'] == 'database_exploration'
    assert cfg['arm'] == 'none' and cfg['bridge_command'] is None
    assert cfg['project'] == 'practical-now-504810-c1' and cfg['location'] == 'global'
    assert cfg['model'] == 'gemini-3.8-flash'
    sys.path.insert(0, str(a.upstream.resolve()))
    from src.tasks.database_exploration.task import DatabaseExploration, DatabaseAction
    from src.interface import Response
    # No actor is instantiated. Block socket sends even if an import changes.
    def blocked(*_args, **_kwargs):
        raise RuntimeError('offline provenance proof prohibits network')
    socket.socket.connect = blocked
    socket.socket.connect_ex = blocked
    socket.socket.sendto = blocked
    task = DatabaseExploration(**manifest['task_params'], run_index=manifest['run_index'])
    query = task.reset()
    task._conn.execute('PRAGMA query_only=ON')
    prompt_matches = observation_matches = complete_matches = 0
    try:
        for d, obs in zip(donor, observations):
            assert query.instance_id == '1' and query.prompt == d['prompt']
            prompt_matches += 1
            result = task.step(Response(action=DatabaseAction.model_validate(d['action'])))
            assert result.observation.content == d['observation']
            observation_matches += 1
            assert result.observation.instance_complete == obs['instance_complete']
            complete_matches += 1
            query = result.next_query
    finally:
        task._conn.close()
    assert sha(db) == DB
    preflight = json.loads((a.feasibility / 'preflight.json').read_text())
    actor = a.gate / 'sources/clbench_vertex.py'
    report = {
        'kind': 'offline provenance: actual pinned public CL-Bench task replay',
        'upstream_commit': PIN, 'upstream_tracked_clean': True,
        'dataset_public_repository': 'continual-learning-bench/database-exploration',
        'dataset_revision': preflight['dataset_revision'],
        'database_sha256': DB, 'questions_sha256': QUESTIONS,
        'database_unchanged_and_sql_query_only_enforced': True,
        'donor_sha256': DONOR, 'historical_trace_sha256': TRACE,
        'historical_manifest_sha256': sha(a.feasibility / 'none/manifest.json'),
        'instance_id': '1', 'actions': len(donor),
        'prompt_matches': prompt_matches, 'ordinary_observation_matches': observation_matches,
        'completion_flag_matches': complete_matches, 'whitelisted_donor_trace_matches': len(donor),
        'payload_fields': ['prompt', 'action', 'ordinary observation'],
        'no_hidden_query_or_feedback_metadata_in_payload': True,
        'historical_arm': 'none', 'historical_memory_bridge': None,
        'historical_provider': {k: cfg[k] for k in ('project', 'location', 'model')},
        'historical_actor_recorded_hash': preflight['source_hashes']['scripts/clbench_vertex.py'],
        'current_archived_actor_sha256': sha(actor),
        'actor_source_limitation': 'Historical actor hash was recorded; no historical source archive exists. Current actor was inspected: none arm cannot retrieve a memory bridge, task prompt and ordinary feedback only; every transferred prompt and observation was independently reproduced from public task data.',
        'provider_calls_in_proof': 0, 'scored_tasks_in_proof': 0,
        'script_sha256': sha(Path(__file__)),
    }
    a.public_output.parent.mkdir(parents=True, exist_ok=True)
    a.public_output.write_text(json.dumps(report, indent=2) + '\n')
    shutil.copyfile(a.public_output, a.gate / 'public-donor-provenance.json')
    shutil.copyfile(__file__, a.gate / 'donor-provenance-replay.py')
    print(json.dumps({'prompt_matches': prompt_matches, 'ordinary_observation_matches': observation_matches,
                      'completion_flag_matches': complete_matches, 'provider_calls': 0,
                      'proof_sha256': sha(a.public_output)}))


if __name__ == '__main__':
    main()
