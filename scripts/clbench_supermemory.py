"""Pinned native Supermemory local setup; no installer or provider credentials.

The opaque vendor binary has a hardcoded wildcard listener. A declared macOS
bind-only interposer redirects wildcard binds to loopback, and a sandbox forbids
external requests. This is setup, not an evaluated or hosted Supermemory arm.
All output is captured privately because native startup can print an auth key.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import time
from urllib.request import Request, urlopen

RELEASE = "server-v0.0.8"
SOURCE = "5d2b5855fe492a3682a1cde4a255e2db0c4db595"
BINARY_SHA256 = "12b7817a105ed0a9e70f96c461fb6f8dded5d70eaeb6034e774778c257bed78a"
INTERPOSER = r'''
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <errno.h>
#include <string.h>
#include <unistd.h>
__attribute__((constructor)) static void guard_loaded(void) {
  const char marker[] = "TWICE_LOOPBACK_GUARD_LOADED\n";
  write(2, marker, sizeof(marker)-1);
}
static int loopback_bind(int fd, const struct sockaddr *address, socklen_t length) {
  if (address->sa_family == AF_INET && length >= sizeof(struct sockaddr_in)) {
    struct sockaddr_in copy; memcpy(&copy, address, sizeof(copy));
    if (copy.sin_addr.s_addr == htonl(INADDR_ANY)) copy.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if ((ntohl(copy.sin_addr.s_addr) >> 24) != 127) { errno = EACCES; return -1; }
    return bind(fd, (const struct sockaddr *)&copy, sizeof(copy));
  }
  if (address->sa_family == AF_INET6 && length >= sizeof(struct sockaddr_in6)) {
    struct sockaddr_in6 copy; memcpy(&copy, address, sizeof(copy));
    if (IN6_IS_ADDR_UNSPECIFIED(&copy.sin6_addr)) copy.sin6_addr = in6addr_loopback;
    if (!IN6_IS_ADDR_LOOPBACK(&copy.sin6_addr)) { errno = EACCES; return -1; }
    return bind(fd, (const struct sockaddr *)&copy, sizeof(copy));
  }
  if (address->sa_family != AF_UNIX) { errno = EACCES; return -1; }
  return bind(fd, address, length);
}
__attribute__((used)) static struct { const void *replacement; const void *original; }
interpose __attribute__((section("__DATA,__interpose"))) = {
  (const void *)loopback_bind, (const void *)bind
};
'''


def file_hash(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        while block := f.read(1024 * 1024):
            h.update(block)
    return h.hexdigest()


def verify_binary(path):
    if file_hash(path) != BINARY_SHA256:
        raise ValueError("native binary differs from the pinned official artifact")


def build_guard(root):
    source, library = root / "loopback-bind.c", root / "loopback-bind.dylib"
    source.write_text(INTERPOSER)
    subprocess.run(["/usr/bin/clang", "-dynamiclib", "-arch", "arm64", "-O2",
                    str(source), "-o", str(library)], check=True, capture_output=True)
    return library


def profile(root, gateway_port=None):
    # No Internet: a preflight cannot silently invoke a billable model or updater.
    rules = ('(version 1)(allow default)(deny network*)'
             '(allow network-bind (local ip "localhost:*"))'
             '(allow network-inbound (local ip "localhost:*"))')
    if gateway_port is not None:
        rules += f'(allow network-outbound (remote ip "localhost:{gateway_port}"))'
    rules += f'(deny file-write*)(allow file-write* (subpath {json.dumps(str(root))}))'
    rules += '(deny file-read* (subpath "/Users/vishruthsk/.supermemory"))'
    return rules


def environment(root, port=None, gateway_port=None, workflow_engine=None):
    # Explicit minimal child environment avoids reading cloud/API credentials.
    env = {"PATH": "/usr/bin:/bin", "SUPERMEMORY_DATA_DIR": str(root / "data"),
           "SUPERMEMORY_DISABLE_TELEMETRY": "1", "SUPERMEMORY_SKIP_EMBEDDING_PREWARM": "1",
           "SUPERMEMORY_EMBEDDING_PROVIDER": "local",
           "SUPERMEMORY_EMBEDDING_MODEL": "Xenova/bge-base-en-v1.5",
           "SUPERMEMORY_EMBEDDING_DIMENSIONS": "768"}
    if workflow_engine is not None:
        env["WORKFLOW_ENGINE"] = workflow_engine
    if port is not None:
        env["SUPERMEMORY_PORT"] = str(port)
        env["OPENAI_API_KEY"] = (root / "gateway.key").read_text().strip()
        env["OPENAI_BASE_URL"] = f"http://127.0.0.1:{gateway_port or 9}/v1"
        for field in ("OPENAI_MODEL", "OPENAI_FAST_MODEL", "OPENAI_TEXT_MODEL"):
            env[field] = "gemini-3.8-flash"
    return env


def inspect(binary, root):
    results = {}
    for label, argv in (("application_version", ["version"]), ("runtime_help", ["--help"])):
        result = subprocess.run(["/usr/bin/sandbox-exec", "-p", profile(root), str(binary), *argv],
                                cwd=root, env=environment(root), capture_output=True, timeout=30)
        (root / f"{label}.stdout").write_bytes(result.stdout)
        (root / f"{label}.stderr").write_bytes(result.stderr)
        text = result.stdout.decode(errors="replace")
        version = re.fullmatch(r"\s*(\d+\.\d+\.\d+)\s*", text)
        results[label] = {"exit_code": result.returncode, "stdout_bytes": len(result.stdout),
                          "version": version.group(1) if version else None}
    return results


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def preflight(binary, root, *, seconds=40, gateway_port=None, workflow_engine=None,
              blocked_ingestion=False):
    if blocked_ingestion and gateway_port is None:
        raise ValueError("fixture ingestion requires an explicitly blocked localhost gateway")
    library = build_guard(root)
    key = root / "gateway.key"
    if not key.exists():
        with key.open("x") as f:
            os.chmod(key, 0o600)
            f.write(secrets.token_urlsafe(32))
    if gateway_port is not None:
        status = Request(f"http://127.0.0.1:{gateway_port}/__twice_setup_status", headers={
            "Authorization": f"Bearer {key.read_text().strip()}"})
        with urlopen(status, timeout=5) as response:
            config = json.loads(response.read())
        if config.get("generation_enabled") is not False or config.get("embedding_enabled") is not False:
            raise ValueError("setup requires both provider paths explicitly blocked")
    port = free_port()
    started = time.perf_counter()
    addresses = []
    stable_polls = 0
    native_checks = {}
    with (root / "boot.stdout").open("wb") as stdout, (root / "boot.stderr").open("wb") as stderr:
        process = subprocess.Popen(["/usr/bin/sandbox-exec", "-p", profile(root, gateway_port),
                                    "/usr/bin/env", f"DYLD_INSERT_LIBRARIES={library}",
                                   str(binary)], cwd=root,
                                   env=environment(root, port, gateway_port, workflow_engine),
                                   stdout=stdout, stderr=stderr)
        try:
            while process.poll() is None and time.perf_counter() - started < seconds:
                check = subprocess.run(["/usr/sbin/lsof", "-nP", "-a", "-p", str(process.pid),
                                        "-iTCP", "-sTCP:LISTEN", "-Fn"], capture_output=True, text=True)
                addresses = [line[1:] for line in check.stdout.splitlines() if line.startswith("n")]
                if any(not (a.startswith("127.0.0.1:") or a.startswith("[::1]:")) for a in addresses):
                    raise RuntimeError("listener is not loopback-only; stopping preflight")
                # Ignore the native transient port-availability probe. Require the
                # declared server socket to survive several observations.
                stable_polls = stable_polls + 1 if f"127.0.0.1:{port}" in addresses else 0
                if stable_polls >= 4:
                    base = f"http://127.0.0.1:{port}"
                    native_key = (root / "data" / "api-key").read_text().strip()
                    for name, path, body in (("health", "/v3/health", None),
                                             ("documents", "/v3/documents/list", b"{}")):
                        request = Request(base + path, data=body, headers={
                            "Authorization": f"Bearer {native_key}", "Content-Type": "application/json"})
                        with urlopen(request, timeout=10) as response:
                            payload = response.read()
                            (root / f"native-{name}.json").write_bytes(payload)
                            native_checks[name] = {"http_status": response.status,
                                                  "response_sha256": hashlib.sha256(payload).hexdigest()}
                    if blocked_ingestion:
                        fixture = {"content": "TEST ONLY native API fixture: an observed query failed; a later ordinary action recovered.",
                                   "containerTag": "twice_setup_only_fixture"}
                        request = Request(base + "/v3/documents", data=json.dumps(fixture).encode(), headers={
                            "Authorization": f"Bearer {native_key}", "Content-Type": "application/json"})
                        with urlopen(request, timeout=10) as response:
                            payload = response.read()
                            (root / "native-fixture-add.json").write_bytes(payload)
                            native_checks["fixture_add"] = {"http_status": response.status,
                                                           "response_sha256": hashlib.sha256(payload).hexdigest()}
                        document = json.loads(payload)
                        document_id = document.get("id")
                        if not isinstance(document_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", document_id):
                            raise ValueError("native accepted document has no valid status identity")
                        waited = time.perf_counter()
                        while time.perf_counter() - waited < 30:
                            request = Request(base + "/v3/documents/" + document_id, headers={
                                "Authorization": f"Bearer {native_key}"})
                            with urlopen(request, timeout=10) as response:
                                payload = response.read()
                                (root / "native-fixture-status.json").write_bytes(payload)
                                status = json.loads(payload).get("status")
                            native_checks["fixture_status"] = {"status": status,
                                "response_sha256": hashlib.sha256(payload).hexdigest()}
                            if status in {"done", "error", "failed"}:
                                break
                            time.sleep(.5)
                    break
                time.sleep(.25)
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
    return {"seconds": time.perf_counter() - started, "listen_addresses": addresses,
            "loopback_bind_confirmed": stable_polls >= 4, "exit_code": process.returncode,
            "configured_port": port, "workflow_engine": workflow_engine or "native default",
            "native_checks": native_checks,
            "interposer_loaded": "TWICE_LOOPBACK_GUARD_LOADED" in (root / "boot.stderr").read_text(errors="replace"),
            "guard_sha256": file_hash(library), "generation_and_remote_embeddings": "network blocked",
            "paid_calls": 0, "native_freeze_or_retrieval_validated": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["inspect", "preflight"])
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--gateway-port", type=int, help="only an already-running blocked gateway")
    parser.add_argument("--workflow-engine", choices=["direct", "rivet"],
                        help="explicit official native engine config, recorded in provenance")
    parser.add_argument("--probe-blocked-ingestion", action="store_true",
                        help="TEST ONLY native fixture to inspect a blocked gateway request contract")
    args = parser.parse_args()
    try:
        binary, root = args.binary.resolve(), args.output.resolve()
        repo = Path(__file__).resolve().parent.parent
        if root.is_relative_to(repo) or '"' in str(root):
            raise ValueError("private output must be outside the source checkout")
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        verify_binary(binary)
        result = (inspect(binary, root) if args.command == "inspect"
                  else preflight(binary, root, gateway_port=args.gateway_port,
                                 workflow_engine=args.workflow_engine,
                                 blocked_ingestion=args.probe_blocked_ingestion))
        metadata = {"release": RELEASE, "source_commit": SOURCE, "binary_sha256": BINARY_SHA256,
                    "mode": args.command, "result": result, "label": "Supermemory local / BYOLLM setup only"}
        (root / f"{args.command}.json").write_text(json.dumps(metadata, indent=2))
        print(json.dumps(metadata))
    except (ValueError, OSError, subprocess.SubprocessError, RuntimeError) as exc:
        parser.exit(2, f"Local setup failed: {type(exc).__name__}; inspect private logs\n")


if __name__ == "__main__":
    main()
