"""Private, read-only fingerprint of our generated native Supermemory snapshots.

Authenticate/decrypt the local encrypted PGlite snapshot in memory, then inspect
all SQL rows/schema, graph fields and vectors with an integrity-pinned independent
PostgreSQL17 reader. No provider, vendor runtime mutation, or prompt generation.
Only public.apikey.last_request is excluded, as native auth updates it on reads.
Plaintext and auth rows remain in a NEW private directory outside the checkout.
"""
from __future__ import annotations
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import tarfile
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
try:
    from scripts.clbench_supermemory import verify_binary
except ModuleNotFoundError:
    from clbench_supermemory import verify_binary

READER_SHA256 = '1e5a4ddec392f7edf604b5db8d679b822fab013c4004bbcb5ff58684d5712e38'

def verify_reader(archive, package):
    if hashlib.sha256(archive.read_bytes()).hexdigest() != READER_SHA256:
        raise ValueError('reader archive differs from pinned official PGlite0.3.14')
    with tarfile.open(archive, 'r:gz') as bundle:
        for member in bundle.getmembers():
            if not member.isfile():
                if member.issym() or member.islnk():
                    raise ValueError('reader contains unexpected links')
                continue
            rel = Path(member.name).relative_to('package')
            actual = (package / rel).resolve()
            if not actual.is_relative_to(package.resolve()):
                raise ValueError('reader package escapes private package root')
            if hashlib.sha256(actual.read_bytes()).digest() != hashlib.sha256(bundle.extractfile(member).read()).digest():
                raise ValueError('installed reader files differ from verified archive')


def decrypt_snapshot(binary, data):
    verify_binary(binary)
    vendor = binary.read_bytes()
    constant = re.search(rb'RP0=Buffer.from\((\[[0-9,]+\])\)', vendor)
    if constant is None or b'gX7="supermemory-pglite-v1"' not in vendor:
        raise ValueError('pinned native storage format not located')
    material = bytes(json.loads(constant.group(1)))
    encrypted = (data / 'data').read_bytes()
    if encrypted[:4] != b'SMD1' or len(encrypted) < 32:
        raise ValueError('invalid native snapshot header')
    identities = []
    try:
        result = subprocess.run(['/usr/sbin/ioreg', '-rd1', '-c', 'IOPlatformExpertDevice'],
                                capture_output=True, timeout=3, check=True)
        uuid = re.search(rb'"IOPlatformUUID"\s*=\s*"([^\"]+)"', result.stdout)
        if uuid:
            identities.append(uuid.group(1).decode())
    except (OSError, subprocess.SubprocessError):
        pass
    if (data / 'machine-key').exists():
        identities.append((data / 'machine-key').read_text().strip())
    identities.append(f'fallback:{platform.node()}:{platform.system().lower()}')
    for identity in identities:
        digest = hashlib.sha256(identity.encode()).digest()
        password = bytes(value ^ digest[i % len(digest)] for i, value in enumerate(material))
        key = hashlib.pbkdf2_hmac('sha256', password, b'supermemory-pglite-v1', 100000, 32)
        try:
            return AESGCM(key).decrypt(encrypted[4:16], encrypted[32:] + encrypted[16:32], None)
        except Exception:
            continue
    raise ValueError('cannot authenticate private native snapshot on this machine')


def fingerprint(binary, data, reader_archive, reader_package, node, output, *, negative_control=False):
    if output.exists() or output.resolve().is_relative_to(Path(__file__).resolve().parent.parent):
        raise ValueError('output must be NEW and outside the source checkout')
    output.mkdir(parents=True, mode=0o700)
    verify_reader(reader_archive, reader_package)
    plain = decrypt_snapshot(binary, data)
    with tarfile.open(fileobj=io.BytesIO(plain), mode='r:gz') as archive:
        version_file = next(m for m in archive.getmembers() if m.name.endswith('/PG_VERSION'))
        if archive.extractfile(version_file).read().strip() != b'17':
            raise ValueError('independent reader is pinned for PostgreSQL17 snapshots')
    tar_path = output / 'snapshot.tar.gz'
    with tar_path.open('xb') as f:
        os.chmod(tar_path, 0o600)
        f.write(plain)
    command = [str(node), str(Path(__file__).with_name('clbench_supermemory_snapshot.mjs')),
               str(tar_path), str(reader_package), str(output / 'private-tables.json')]
    if negative_control:
        command.append('--negative-vector-control')
    result = subprocess.run(command, capture_output=True, text=True, timeout=120,
                            env={'PATH': '/usr/bin:/bin'})
    (output / 'reader.stdout').write_text(result.stdout)
    (output / 'reader.stderr').write_text(result.stderr)
    if result.returncode:
        raise ValueError('private snapshot reader failed; see private logs')
    proof = json.loads(result.stdout)
    proof.update(snapshot_authenticated=True, reader='@electric-sql/pglite@0.3.14 independent SQL reader',
                 reader_archive_sha256=READER_SHA256, paid_calls=0,
                 snapshot_ciphertext_sha256=hashlib.sha256((data / 'data').read_bytes()).hexdigest())
    (output / 'fingerprint-proof.json').write_text(json.dumps(proof, indent=2))
    return proof


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ('binary', 'data-dir', 'reader-archive', 'reader-package', 'node', 'output'):
        p.add_argument('--' + name, type=Path, required=True)
    p.add_argument('--negative-vector-control', action='store_true')
    args = p.parse_args()
    try:
        result = fingerprint(args.binary.resolve(), args.data_dir.resolve(), args.reader_archive.resolve(),
                             args.reader_package.resolve(), args.node.resolve(), args.output.resolve(),
                             negative_control=args.negative_vector_control)
        print(json.dumps(result))
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        p.exit(2, f'Native snapshot check failed: {type(exc).__name__}; inspect private logs\n')

if __name__ == '__main__':
    main()
