"""TEST ONLY native Supermemory indexing, namespace and snapshot checks.

The real pinned server and exact local BGE model execute the memory pipeline.
Generation is a deterministic localhost tool-call fixture, never a provider.
This establishes runtime contracts, not extraction quality or benchmark scores.
"""
from __future__ import annotations

import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import threading
import time
from urllib.request import Request, urlopen

try:
    from scripts.clbench_supermemory import build_guard, environment, profile, free_port, verify_binary
    from scripts.clbench_supermemory_fingerprint import fingerprint
except ModuleNotFoundError:
    from clbench_supermemory import build_guard, environment, profile, free_port, verify_binary
    from clbench_supermemory_fingerprint import fingerprint

MODEL_FILES = {
    'config.json': 'd83c21fa7366994560727112ef0a31d8a2ec1c280c2a3e66326fdb877f64c91e',
    'tokenizer.json': 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
    'tokenizer_config.json': '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
    'onnx/model_quantized.onnx': 'c9729cc84cbd0e9fecc759505d2be65916c9fe05222d7ea26c65fcb3382af38d',
}
MODEL = 'Xenova/bge-base-en-v1.5'


def private_key(root, value):
    with (root / 'gateway.key').open('x') as f:
        os.chmod(f.name, 0o600)
        f.write(value)


def file_hashes(root):
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in root.rglob('*') if p.is_file()}


class FixtureGenerator:
    def __init__(self, root, key):
        self.root, self.key = root, key
        self.frozen = False
        self.events, self.blocked_requests = [], 0
        self.lock = threading.Lock()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                if not secrets.compare_digest(self.headers.get('Authorization', ''), f'Bearer {owner.key}'):
                    self.send_error(401)
                    return
                request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                with owner.lock:
                    if owner.frozen:
                        owner.blocked_requests += 1
                        self.send_error(503, 'frozen fixture generation blocked')
                        return
                    ordinal = len(owner.events)
                    owner.events.append({'phase': 'TEST ONLY mock native generation',
                                         'request': request, 'provider_requests': 0})
                    (owner.root / 'mock-captures.json').write_text(json.dumps(owner.events))
                message, finish = {'role': 'assistant', 'content': 'TEST ONLY mock completed.'}, 'stop'
                if request.get('tools') and not any(m.get('role') == 'tool' for m in request['messages']):
                    matches = re.findall(r'SENTINEL_[AB]_[0-9a-f]+', json.dumps(request))
                    if not matches:
                        self.send_error(500, 'native request omitted fixture identity')
                        return
                    message = {'role': 'assistant', 'content': None, 'tool_calls': [{
                        'id': f'offline-call-{ordinal}', 'type': 'function', 'function': {
                            'name': 'CreateMemory', 'arguments': json.dumps({
                                'memory': max(matches, key=len), 'isInferred': False})}}]}
                    finish = 'tool_calls'
                elif not request.get('tools'):
                    message['content'] = json.dumps({'description': 'TEST ONLY fixture storage.'})
                response = {'id': f'OFFLINE-MOCK-{ordinal}', 'object': 'chat.completion',
                            'created': int(time.time()), 'model': request['model'], 'choices': [{
                                'index': 0, 'message': message, 'finish_reason': finish}]}
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps(response).encode())

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_port

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


class NativeServer:
    """Actual vendor process; frozen callers can access only declared read routes."""
    def __init__(self, binary, root, gateway_port, guard, *, frozen=False):
        self.binary, self.root, self.gateway_port, self.guard = binary, root, gateway_port, guard
        self.frozen = frozen
        self.process = self.stdout = self.stderr = None

    def __enter__(self):
        try:
            self.port = free_port()
            self.stdout = (self.root / 'native.stdout').open('wb')
            self.stderr = (self.root / 'native.stderr').open('wb')
            self.process = subprocess.Popen([
                '/usr/bin/sandbox-exec', '-p', profile(self.root, self.gateway_port),
                '/usr/bin/env', f'DYLD_INSERT_LIBRARIES={self.guard}', str(self.binary)],
                cwd=self.root, env=environment(self.root, self.port, self.gateway_port, 'direct'),
                stdout=self.stdout, stderr=self.stderr)
            started = time.monotonic()
            while time.monotonic() - started < 30:
                if self.process.poll() is not None:
                    raise RuntimeError('native exited; inspect private logs')
                try:
                    with urlopen(f'http://127.0.0.1:{self.port}/v3/health', timeout=.5) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(.2)
            else:
                raise RuntimeError('native readiness timeout')
            check = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(self.process.pid),
                                    '-iTCP', '-sTCP:LISTEN', '-Fn'], capture_output=True, text=True)
            addresses = [line[1:] for line in check.stdout.splitlines() if line.startswith('n')]
            if f'127.0.0.1:{self.port}' not in addresses or any(
                    not address.startswith('127.0.0.1:') for address in addresses):
                raise RuntimeError('native loopback listener proof missing')
            self.key = (self.root / 'data/api-key').read_text().strip()
            return self
        except Exception:
            self.close()
            raise

    def api(self, path, body=None):
        if self.frozen and path not in ('/v4/search', '/v3/documents/list') and not (
                body is None and re.fullmatch(r'/v3/documents/[A-Za-z0-9_-]+', path)):
            raise PermissionError('frozen native mutation route blocked')
        request = Request(f'http://127.0.0.1:{self.port}' + path,
                          data=None if body is None else json.dumps(body).encode(), headers={
                              'Authorization': f'Bearer {self.key}', 'Content-Type': 'application/json'})
        with urlopen(request, timeout=20) as response:
            return json.loads(response.read())

    def close(self):
        if self.process is not None and self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        for output in (self.stdout, self.stderr):
            if output is not None:
                output.close()

    def __exit__(self, *args):
        self.close()


def run_fixture(binary, model_cache, root, *, reader_archive=None, reader_package=None, node=None):
    root, binary = root.resolve(), binary.resolve()
    if root.exists() or root.is_relative_to(Path(__file__).resolve().parent.parent):
        raise ValueError('output must be NEW and outside the source checkout')
    root.mkdir(parents=True, mode=0o700)
    verify_binary(binary)
    for name, digest in MODEL_FILES.items():
        source = model_cache / MODEL / name
        if hashlib.sha256(source.read_bytes()).hexdigest() != digest:
            raise ValueError('local model artifact differs from exact pin')
        target = root / 'data/models' / MODEL / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    key = secrets.token_urlsafe(32)
    private_key(root, key)
    guard = build_guard(root)  # one fixed artifact reused by original and clone
    generator = FixtureGenerator(root, key)
    proof = {'test_only': True, 'provider_requests': 0,
             'native_binary_sha256': hashlib.sha256(binary.read_bytes()).hexdigest(),
             'guard_sha256': hashlib.sha256(guard.read_bytes()).hexdigest(),
             'generation': 'deterministic mocked native tool call; no extraction quality claim'}
    try:
        namespace_a, namespace_b = ['twice_fixture_' + label + '_' + secrets.token_hex(4) for label in 'AB']
        sentinel_a, sentinel_b = ['SENTINEL_' + label + '_' + secrets.token_hex(6) for label in 'AB']
        def search(q, namespace):
            return {'q': q, 'containerTag': namespace, 'threshold': 0,
                    'searchMode': 'hybrid', 'rerank': False, 'rewriteQuery': False}
        with NativeServer(binary, root, generator.port, guard) as native:
            for label, namespace, sentinel in [('A', namespace_a, sentinel_a), ('B', namespace_b, sentinel_b)]:
                added = native.api('/v3/documents', {'content': 'TEST ONLY offline fixture: ' + sentinel,
                                                    'containerTag': namespace})
                started = time.monotonic()
                while time.monotonic() - started < 40:
                    status = native.api('/v3/documents/' + added['id'])
                    (root / f'document-{label}.json').write_text(json.dumps(status, indent=2))
                    if status.get('status') in ('done', 'failed') and status.get('dreamingStatus') != 'dreaming':
                        break
                    time.sleep(.5)
                proof['document_' + label + '_status'] = status.get('status')
                if status.get('status') != 'done' or status.get('dreamingStatus') != 'done':
                    raise RuntimeError('native fixture not indexed/quiescent; see private status')
            original = native.api('/v4/search', search(sentinel_a, namespace_a))
            other = native.api('/v4/search', search(sentinel_a, namespace_b))
            (root / 'search-A.json').write_text(json.dumps(original, indent=2))
            (root / 'search-B.json').write_text(json.dumps(other, indent=2))
            proof.update(A_retrieves_A=sentinel_a in json.dumps(original),
                         B_excludes_A=sentinel_a not in json.dumps(other),
                         B_retrieves_B=sentinel_b in json.dumps(other))
            count = len(generator.events)
            time.sleep(2)
            proof['mock_requests_quiet_for_2_seconds'] = count == len(generator.events)
        generator.frozen = True
        checkpoint, clone = root / 'checkpoint', root / 'clone'
        for dest, source in ((checkpoint, root), (clone, checkpoint)):
            dest.mkdir(mode=0o700)
            shutil.copytree(source / 'data', dest / 'data')
            private_key(dest, key)
        hashes = file_hashes(checkpoint / 'data')
        proof['closed_clone_file_hashes_equal'] = hashes == file_hashes(clone / 'data')
        count = len(generator.events)
        with NativeServer(binary, clone, generator.port, guard, frozen=True) as native:
            try:
                native.api('/v3/documents', {'content': 'FORBIDDEN FROZEN ADD'})
            except PermissionError:
                proof['frozen_wrapper_add_rejected'] = True
            else:
                raise RuntimeError('frozen add was allowed')
            restored = native.api('/v4/search', search(sentinel_a, namespace_a))
            (clone / 'search-A.json').write_text(json.dumps(restored, indent=2))
            proof['restored_search_A_results_equal'] = restored.get('results') == original.get('results')
            time.sleep(2)
        proof.update(restore_and_search_model_requests=len(generator.events) - count,
                     frozen_generation_attempts=generator.blocked_requests,
                     checkpoint_file_hashes_unchanged=hashes == file_hashes(checkpoint / 'data'),
                     clone_raw_data_hashes_changed=hashes != file_hashes(clone / 'data'),
                     exact_full_learned_graph_fingerprint_verified=False)
        if reader_archive is not None:
            before = fingerprint(binary, checkpoint / 'data', reader_archive, reader_package, node,
                                 root / 'checkpoint-fingerprint', negative_control=True)
            after = fingerprint(binary, clone / 'data', reader_archive, reader_package, node,
                                root / 'clone-fingerprint')
            proof.update(exact_full_learned_graph_fingerprint_verified=before['fingerprint'] == after['fingerprint'],
                         learned_fingerprint=before['fingerprint'], excluded_fields=before['exclusions'],
                         negative_vector_control_detected=before['negative_control']['vector_change_detected'])
            if not proof['exact_full_learned_graph_fingerprint_verified']:
                raise RuntimeError('native learned graph/vector state changed during frozen probe')
        required = ('A_retrieves_A', 'B_excludes_A', 'B_retrieves_B', 'mock_requests_quiet_for_2_seconds',
                    'closed_clone_file_hashes_equal', 'frozen_wrapper_add_rejected',
                    'restored_search_A_results_equal', 'checkpoint_file_hashes_unchanged')
        if not all(proof.get(k) for k in required) or proof['restore_and_search_model_requests'] or generator.blocked_requests:
            raise RuntimeError('native fixture gate failed; inspect private proof')
        return proof
    finally:
        (root / 'integration-proof.json').write_text(json.dumps(proof, indent=2))
        generator.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--binary', required=True, type=Path)
    parser.add_argument('--model-cache', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    for name in ('reader-archive', 'reader-package', 'node'):
        parser.add_argument('--' + name, type=Path)
    args = parser.parse_args()
    if any(v is not None for v in (args.reader_archive, args.reader_package, args.node)) and not all(
            v is not None for v in (args.reader_archive, args.reader_package, args.node)):
        parser.error('the exact reader archive/package and Node paths must be supplied together')
    try:
        print(json.dumps(run_fixture(args.binary, args.model_cache, args.output,
                                     reader_archive=args.reader_archive, reader_package=args.reader_package, node=args.node)))
    except (ValueError, OSError, subprocess.SubprocessError, RuntimeError) as exc:
        parser.exit(2, f'Native fixture failed: {type(exc).__name__}; inspect private proof/logs\n')

if __name__ == '__main__':
    main()
