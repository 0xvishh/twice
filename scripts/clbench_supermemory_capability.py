"""Prepare/run one frozen native local capability gate; no scored task or retry.

Run is explicitly authorized separately from setup. All ordinary donor material,
keys, native stores and raw provider responses remain private. Public JSON contains
pins, outcome counts, hashes and measured usage only. Models never run in prepare.
"""
from __future__ import annotations
import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import time
from urllib.request import Request, urlopen

REPO = Path(__file__).resolve().parent.parent
SOURCES = ['scripts/clbench_supermemory.py', 'scripts/clbench_supermemory_gateway.py',
           'scripts/clbench_supermemory_native_fixture.py', 'scripts/clbench_supermemory_fingerprint.py',
           'scripts/clbench_supermemory_snapshot.mjs', 'scripts/clbench_supermemory_capability.py',
           'scripts/test_clbench_supermemory.py', 'scripts/clbench_vertex.py']
EXPECTED_DONOR = '72c0f25203ee18a17f0843e1bdecbab2b801b150c5f63e21adc2c02805c1f0ca'
EXPECTED_SOURCE = 'ca85f5f2beb5d3b68c5bb15027e8ebd1a05d265fb9fb6ee78bd7a84482238f52'
QUOTE = {'input_per_million': .75, 'output_per_million': 3.75,
         'cached_input_per_million': .075,
         'source': 'https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing accessed 2026-10-01 Gemini3.8Flash global Standard PayGo through2026-12-31'}
PROBE = 'How should I inspect an unfamiliar database and verify a SQL aggregate answer efficiently?'


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def save(path, value):
    path.write_text(json.dumps(value, indent=2) + '\n')


def prepare(args):
    root = args.output.resolve()
    if root.exists() or root.is_relative_to(REPO):
        raise ValueError('output must be NEW and outside checkout')
    if sha(args.donor) != EXPECTED_DONOR or sha(args.donor_source) != EXPECTED_SOURCE:
        raise ValueError('historical ordinary donor/source differs from Mem0 capability pin')
    donor = json.loads(args.donor.read_text())
    if len(donor) != 15 or any(set(turn) != {'prompt', 'action', 'observation'} for turn in donor):
        raise ValueError('ordinary donor field/action contract failed')
    root.mkdir(parents=True, mode=0o700)
    archive = root / 'sources'
    archive.mkdir(mode=0o700)
    hashes = {}
    for name in SOURCES:
        source = REPO / name
        hashes[name] = sha(source)
        shutil.copyfile(source, archive / source.name)
    shutil.copyfile(args.donor, root / 'ordinary-donor.json')
    save(root / 'pricing.json', QUOTE)
    save(root / 'phase.json', {'phase': 'blocked'})
    versions = {name: importlib.metadata.version(name) for name in ('google-auth', 'requests', 'cryptography')}
    offline = json.loads(args.offline_proof.read_text())
    if not offline.get('exact_full_learned_graph_fingerprint_verified') or not offline.get('negative_vector_control_detected'):
        raise ValueError('actual offline freeze guard/negative control not passed')
    try:
        from scripts.clbench_supermemory import verify_binary, build_guard
        from scripts.clbench_supermemory_native_fixture import MODEL_FILES, MODEL
        from scripts.clbench_supermemory_fingerprint import verify_reader
    except ModuleNotFoundError:
        from clbench_supermemory import verify_binary, build_guard
        from clbench_supermemory_native_fixture import MODEL_FILES, MODEL
        from clbench_supermemory_fingerprint import verify_reader
    verify_binary(args.binary)
    verify_reader(args.reader_archive, args.reader_package)
    for name, expected in MODEL_FILES.items():
        if sha(args.model_cache / MODEL / name) != expected:
            raise ValueError('local model artifact changed')
    guard = build_guard(root)
    manifest = {'kind': 'Supermemory local/BYOLLM/direct capability preregistration; no efficacy',
                'status': 'frozen_before_provider_calls', 'provider_calls_at_freeze': 0,
                'source_hashes': hashes, 'archive_hashes': {p.name: sha(p) for p in archive.iterdir()},
                'binary_sha256': sha(args.binary), 'release': 'server-v0.0.8',
                'docs_source_commit': '5d2b5855fe492a3682a1cde4a255e2db0c4db595',
                'guard_sha256': sha(guard), 'ordinary_donor_sha256': EXPECTED_DONOR,
                'donor_source_sha256': EXPECTED_SOURCE, 'donor_instance_id': '1', 'donor_actions': 15,
                'donor_fields': ['prompt', 'action', 'ordinary observation'], 'source_reference_sql': False,
                'runtime': {'python': sys.version.split()[0], 'packages': versions,
                            'node': subprocess.check_output([str(args.node), '--version'], text=True).strip()},
                'configuration': {'project': 'practical-now-504810-c1', 'location': 'global',
                                  'extractor': 'gemini-3.8-flash', 'max_output_tokens': 12000,
                                  'native_temperature': 'preserved if supplied, otherwise provider default',
                                  'thinking': 'native provider default', 'workflow': 'direct',
                                  'openai_flex_to_vertex_standard_scheduling': True, 'pricing': QUOTE,
                                  'embedding': MODEL, 'embedding_dimensions': 768,
                                  'embedding_revision': '4d6cd88e18e51a5e020c2c305726d76ada9c03cf',
                                  'local_model_sha256': MODEL_FILES,
                                  'embedding_usd': None, 'embedding_exact_time_seconds': None},
                'offline_guard': offline, 'offline_proof_sha256': sha(args.offline_proof),
                'procedure': 'one native add; wait indexed and background completion; close; entire-data checkpoint; fresh frozen clone; one static public search; full SQL/schema/index/constraint equality',
                'search': {'q': PROBE, 'limit': 8, 'threshold': .1, 'searchMode': 'hybrid',
                           'rerank': False, 'rewriteQuery': False, 'context_cap_chars': 6000},
                'frozen_exclusions': {'public.apikey': ['last_request']},
                'native_terminal_timeout_seconds': 600, 'scored_tasks': 0,
                'stop': 'first provider/schema/freeze failure; native retry after failure blocked before provider send; every actual HTTP send retained; no rerun/add retry',
                'private_paths': {name: str(getattr(args, name).resolve()) for name in
                                  ('binary', 'model_cache', 'reader_archive', 'reader_package', 'node')}}
    save(root / 'registration.json', manifest)
    # Remove local private paths from the reviewable public source/config pin.
    public = {k: v for k, v in manifest.items() if k != 'private_paths'}
    save(REPO / 'results/research/supermemory_local_capability_registration_20261001.json', public)
    print(json.dumps({'status': manifest['status'], 'output': str(root), 'registration_sha256': sha(root / 'registration.json'), 'provider_requests': 0}))


def audit_events(root):
    path = root / 'gateway-audit.jsonl'
    if not path.exists():
        return []
    # Writers append a complete line under a lock; ignore only an in-flight partial tail.
    lines = path.read_text().splitlines()
    return [json.loads(line) for line in lines if line.startswith('{') and line.endswith('}')]


def summarize(events):
    sends = [e for e in events if e.get('event') == 'http_send']
    results = [e for e in events if e.get('event') == 'completion_result']
    by_id = {e['request_id']: e for e in results}
    ordered = [by_id.get(e['request_id']) for e in sends]
    usage = [r.get('usage') if r else None for r in ordered]
    def total(key):
        values = [u.get(key) if u else None for u in usage]
        return sum(values) if all(v is not None for v in values) else None
    return {'actual_generation_http_requests': len(sends), 'known_usage_requests': sum(u is not None for u in usage),
            'unknown_usage_requests': sum(u is None for u in usage),
            'input_tokens': total('input_tokens'), 'billed_output_tokens': total('output_tokens'),
            'reasoning_tokens': total('reasoning_tokens'), 'cached_input_tokens': total('cached_input_tokens'),
            'generation_usd_estimate': total('cost_usd'),
            'known_generation_usd_estimate': sum(u['cost_usd'] for u in usage if u and u.get('cost_usd') is not None),
            'model_versions': sorted({r.get('model_version') for r in ordered if r and r.get('model_version')}),
            'native_gateway_blocked_requests': sum(e.get('status') == 'blocked' for e in events),
            'remote_embedding_requests': 0, 'local_embedding_usd': None,
            'local_embedding_exact_seconds': None, 'all_in_usd': None,
            'failed_http_statuses': [r.get('http_status') for r in ordered if r and r.get('status') != 'observed']}


def run(root):
    root = root.resolve()
    manifest = json.loads((root / 'registration.json').read_text())
    if (root / 'terminal.json').exists():
        raise ValueError('terminal capability result exists; no retry')
    for name, expected in manifest['archive_hashes'].items():
        if sha(root / 'sources' / name) != expected:
            raise ValueError('frozen archived source changed')
    if sha(root / 'ordinary-donor.json') != EXPECTED_DONOR or sha(root / 'loopback-bind.dylib') != manifest['guard_sha256']:
        raise ValueError('frozen donor/guard changed')
    sys.path.insert(0, str(root / 'sources'))
    from clbench_supermemory_native_fixture import NativeServer, private_key, MODEL_FILES, MODEL, file_hashes
    from clbench_supermemory_fingerprint import fingerprint
    paths = {k: Path(v) for k, v in manifest['private_paths'].items()}
    binary, model_cache, reader_archive, reader_package, node = [paths[k] for k in
                                                              ('binary', 'model_cache', 'reader_archive', 'reader_package', 'node')]
    from clbench_supermemory import free_port, verify_binary
    verify_binary(binary)
    live = root / 'native'
    live.mkdir(mode=0o700)
    for name, expected in MODEL_FILES.items():
        source = model_cache / MODEL / name
        if sha(source) != expected:
            raise ValueError('frozen BGE artifact changed')
        target = live / 'data/models' / MODEL / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    key = secrets.token_urlsafe(32)
    private_key(root, key)
    private_key(live, key)
    port = free_port()
    namespace = 'twice_local_capability_' + secrets.token_hex(12)
    gateway = None
    started, stage = time.monotonic(), 'gateway'
    terminal = {'kind': 'actual local native capability; no efficacy', 'scored_tasks': 0, 'status': 'failed'}
    stdout, stderr = (root / 'gateway.stdout').open('wb'), (root / 'gateway.stderr').open('wb')
    try:
        gateway = subprocess.Popen([sys.executable, str(root / 'sources/clbench_supermemory_gateway.py'),
                                    '--port', str(port), '--key-file', str(root / 'gateway.key'),
                                    '--phase-file', str(root / 'phase.json'), '--audit', str(root / 'gateway-audit.jsonl'),
                                    '--pricing-file', str(root / 'pricing.json'), '--capture-native-requests', str(root / 'private-requests'),
                                    '--allow-paid', '--max-output-tokens', '12000'],
                                   cwd=root, stdout=stdout, stderr=stderr)
        for _ in range(50):
            if gateway.poll() is not None:
                raise RuntimeError('gateway failed to start; private stderr')
            try:
                req = Request(f'http://127.0.0.1:{port}/__twice_setup_status', headers={'Authorization': f'Bearer {key}'})
                with urlopen(req, timeout=.5) as response:
                    state = json.loads(response.read())
                    if state.get('generation_enabled') is True and state.get('embedding_enabled') is False:
                        break
            except OSError:
                time.sleep(.1)
        else:
            raise RuntimeError('gateway readiness timeout')
        save(root / 'phase.json', {'phase': 'learn'})
        stage = 'native_add'
        with NativeServer(binary, live, port, root / 'loopback-bind.dylib') as native:
            training_start = time.monotonic()
            added = native.api('/v3/documents', {'content': (root / 'ordinary-donor.json').read_text(), 'containerTag': namespace})
            save(root / 'native-add.json', added)
            status = {}
            while time.monotonic() - training_start < manifest['native_terminal_timeout_seconds']:
                status = native.api('/v3/documents/' + added['id'])
                save(root / 'native-status.json', status)
                failures = [e for e in audit_events(root) if e.get('event') == 'completion_result' and e.get('status') != 'observed']
                if failures:
                    raise RuntimeError('first provider/schema failure; model retries blocked')
                if status.get('status') == 'failed':
                    raise RuntimeError('native add reached failed terminal status')
                if status.get('status') == 'done' and status.get('dreamingStatus') == 'done':
                    break
                time.sleep(.5)
            else:
                raise RuntimeError('native add/background readiness timeout')
            count = len(audit_events(root))
            time.sleep(2)
            if count != len(audit_events(root)):
                raise RuntimeError('native background requests not quiescent')
            terminal.update(native_memory_count=len(status.get('memories', [])), native_document_status='done',
                            native_dreaming_status='done', learning_wall_seconds=time.monotonic() - training_start)
        save(root / 'phase.json', {'phase': 'frozen'})
        stage = 'closed_snapshot'
        checkpoint, clone = root / 'checkpoint', root / 'clone'
        for dest, source in ((checkpoint, live), (clone, checkpoint)):
            dest.mkdir(mode=0o700)
            shutil.copytree(source / 'data', dest / 'data')
            private_key(dest, key)
        hashes = file_hashes(checkpoint / 'data')
        if hashes != file_hashes(clone / 'data'):
            raise RuntimeError('closed raw clone differs before restore')
        before = fingerprint(binary, checkpoint / 'data', reader_archive, reader_package, node, root / 'before-fingerprint')
        sends_before = summarize(audit_events(root))['actual_generation_http_requests']
        stage = 'frozen_search'
        with NativeServer(binary, clone, port, root / 'loopback-bind.dylib', frozen=True) as native:
            try:
                native.api('/v3/documents', {'content': 'FORBIDDEN FROZEN MUTATION'})
            except PermissionError:
                terminal['frozen_add_rejected'] = True
            else:
                raise RuntimeError('frozen mutation not rejected')
            probe_start = time.monotonic()
            query = {k: v for k, v in manifest['search'].items() if k != 'context_cap_chars'}
            query['containerTag'] = namespace
            retrieved = native.api('/v4/search', query)
            save(root / 'native-frozen-search.json', retrieved)
            terminal.update(retrieved_count=len(retrieved.get('results', [])), retrieval_wall_seconds=time.monotonic() - probe_start)
            time.sleep(2)
        after = fingerprint(binary, clone / 'data', reader_archive, reader_package, node, root / 'after-fingerprint')
        terminal.update(frozen_state_equal=before['fingerprint'] == after['fingerprint'],
                        immutable_checkpoint_files_equal=hashes == file_hashes(checkpoint / 'data'),
                        frozen_generation_http_requests=summarize(audit_events(root))['actual_generation_http_requests'] - sends_before)
        if not terminal['frozen_state_equal'] or not terminal['immutable_checkpoint_files_equal'] or terminal['frozen_generation_http_requests']:
            raise RuntimeError('frozen learned-state or extraction guard failed')
        terminal['status'] = 'completed'
    except Exception as exc:
        terminal.update(status='failed', stage=stage, error_type=type(exc).__name__)
    finally:
        save(root / 'phase.json', {'phase': 'blocked'})
        # Preserve pending billing after failure: wait for already-started calls to
        # finish/time out; new calls cannot pass the phase gate. Never retry add.
        drain_start = time.monotonic()
        while gateway is not None and gateway.poll() is None and time.monotonic() - drain_start < 125:
            events = audit_events(root)
            ids = {e['request_id'] for e in events if e.get('event') == 'http_send'}
            finished = {e['request_id'] for e in events if e.get('event') == 'completion_result'}
            if ids <= finished:
                break
            time.sleep(.5)
        if gateway is not None and gateway.poll() is None:
            gateway.terminate()
            try:
                gateway.wait(timeout=10)
            except subprocess.TimeoutExpired:
                gateway.kill(); gateway.wait()
        stdout.close(); stderr.close()
        terminal.update(all_in_wall_seconds=time.monotonic() - started, accounting=summarize(audit_events(root)))
        save(root / 'terminal.json', terminal)
        print(json.dumps(terminal), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['prepare', 'run'])
    parser.add_argument('--output', required=True, type=Path)
    for name in ('donor', 'donor-source', 'binary', 'model-cache', 'reader-archive', 'reader-package', 'node', 'offline-proof'):
        parser.add_argument('--' + name, type=Path)
    args = parser.parse_args()
    if args.command == 'prepare' and any(getattr(args, name.replace('-', '_')) is None for name in
                                        ('donor', 'donor-source', 'binary', 'model-cache', 'reader-archive', 'reader-package', 'node', 'offline-proof')):
        parser.error('prepare requires exact donor, artifacts, runtime and offline-proof paths')
    if args.command == 'prepare':
        prepare(args)
    else:
        run(args.output)

if __name__ == '__main__':
    main()
