"""Native CL-Bench actor plus genuine Mem0 SDK in a persistent isolated worker."""
import base64
import copy
import hashlib
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import time

import clbench_vertex as actor
from clbench_mem0 import MEM0_SOURCE, MEM0_VERSION, native_config


class MemoryWorkerError(RuntimeError):
    pass


class SDKWorker:
    def __init__(self, python, config, stderr_path, timeout):
        self.timeout = timeout
        environment = dict(os.environ)
        for key in ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENAI_USE_ENTERPRISE"):
            environment.pop(key, None)
        self.stderr = Path(stderr_path).open("a")
        self.process = subprocess.Popen(
            [str(python), "-u", str(Path(__file__).with_name("clbench_mem0_worker.py"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr,
            text=True, env=environment)
        try:
            self.init_reply = self.call("init", config=config)
        except Exception:
            self.stop()
            raise

    def call(self, operation, **fields):
        if self.process.poll() is not None:
            raise MemoryWorkerError("isolated memory worker exited")
        self.process.stdin.write(json.dumps({"operation": operation, **fields}) + "\n")
        self.process.stdin.flush()
        with selectors.DefaultSelector() as selector:
            selector.register(self.process.stdout, selectors.EVENT_READ)
            if not selector.select(self.timeout):
                self.stop()
                raise MemoryWorkerError("memory RPC timed out; provider usage unknown")
        line = self.process.stdout.readline()
        if not line:
            raise MemoryWorkerError("memory worker closed before response; provider usage unknown")
        try:
            reply = json.loads(line)
        except ValueError as exc:
            raise MemoryWorkerError("memory worker violated JSON-line protocol") from exc
        if reply.get("operation") != operation:
            raise MemoryWorkerError("memory RPC operation mismatch")
        return reply

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        for stream in (self.process.stdin, self.process.stdout):
            if stream:
                stream.close()
        self.stderr.close()


class _MemoryBridge:
    def __init__(self, owner):
        self.owner = owner

    def call(self, operation, **fields):
        owner = self.owner
        if operation == "reset":
            owner._clear_memory()
            return {"usage_events": [], "audit": {"arm": owner.memory_arm, "reset": True}}
        if operation == "retrieve":
            result = owner._rpc("retrieve", prompt=fields["prompt"])
            return {"context": result["context"], "usage_events": [], "audit": {
                "arm": owner.memory_arm, "context_chars": len(result["context"]),
                "native_result_count": len(result["native_result"].get("results", [])),
                "frozen": owner.frozen}}
        if operation == "observe":
            if owner.frozen:
                raise RuntimeError("frozen Mem0 memory refuses observation")
            instance = fields["instance_id"]
            if owner.pending_instance is not None and owner.pending_instance != instance:
                raise RuntimeError("native instance changed before ordinary completion")
            owner.pending_instance = instance
            observation = fields["observation"]
            if set(observation) != {"content", "instance_complete"}:
                raise ValueError("only ordinary native observation accepted")
            owner.pending_turns.append({"prompt": fields["prompt"], "action": fields["action"],
                                        "observation": observation["content"]})
            native_result_count = None
            if observation["instance_complete"]:
                result = owner._rpc("observe_episode", turns=owner.pending_turns)
                native_result_count = len(result["native_result"].get("results", []))
                owner.pending_turns = []
                owner.pending_instance = None
            return {"usage_events": [], "audit": {"arm": owner.memory_arm,
                    "instance_complete": observation["instance_complete"],
                    "native_result_count": native_result_count}}
        raise ValueError("unsupported native Mem0 bridge operation")


def make_mem0_system_class(source):
    Base = actor.make_system_class(source)
    from src.usage import UsageEvent

    class Mem0System(Base):
        def __init__(self, *, arm, sdk_python, sdk_cache,
                     embedding_model="gemini-embedding-001", embedding_pricing=None,
                     sdk_rpc_timeout=180, **config):
            if arm not in ("mem0_fact", "mem0_procedural"):
                raise ValueError("real native SDK arm must be mem0_fact or mem0_procedural")
            if config.get("bridge") is not None or config.get("bridge_command") is not None:
                raise ValueError("Mem0 arm supplies its own isolated native SDK bridge")
            self.memory_arm = arm
            self.memory_mode = "fact" if arm == "mem0_fact" else "procedural"
            # Python selects venv site-packages from its invoked path. Resolving
            # this symlink would launch the base interpreter and lose the SDK.
            self.sdk_python = Path(sdk_python).expanduser().absolute()
            self.sdk_cache = Path(sdk_cache).expanduser().resolve()
            if not self.sdk_python.is_file() or not self.sdk_cache.is_dir():
                raise ValueError("approved SDK interpreter and prewarmed cache required")
            self.embedding_model, self.embedding_pricing = embedding_model, embedding_pricing
            self.sdk_rpc_timeout = sdk_rpc_timeout
            self.worker = None
            self.pending_turns, self.pending_instance = [], None
            self.acting_aux_usage_records, self.learning_usage_records = [], []
            self.memory_operation_audits = []
            self._expected_fingerprint = None
            config.setdefault("max_output_tokens", 8192)
            super().__init__(arm="v2", bridge=_MemoryBridge(self), **config)
            digest = hashlib.sha256((self.lineage + "\0" + self.memory_arm).encode()).hexdigest()[:32]
            self.agent_id, self.run_id = "agent_" + digest, "stream_" + digest
            self.native_sdk_config = native_config(self.store, project=self.project, location=self.location,
                                                    model=self.model, embedding_model=self.embedding_model)
            self.native_sdk_config["llm"]["config"]["temperature"] = self.generation_config["temperature"]
            self.native_sdk_config["llm"]["config"]["max_tokens"] = self.generation_config["maxOutputTokens"]

        @property
        def name(self):
            return "vertex_" + self.memory_arm

        def _audit(self, record):
            if "arm" in record:
                record = dict(record, arm=self.memory_arm)
            super()._audit(record)

        def _worker_config(self):
            quotes = {}
            if self.pricing is not None:
                quotes["extraction"] = self.pricing
            if self.embedding_pricing is not None:
                quotes["embedding"] = self.embedding_pricing
            return {"root": str(self.store), "cache": str(self.sdk_cache), "quotes": quotes,
                    "native_config": self.native_sdk_config, "agent_id": self.agent_id,
                    "run_id": self.run_id, "mode": self.memory_mode, "frozen": self.frozen,
                    "timeout": self.transport_config[-1],
                    "expected_fingerprint": self._expected_fingerprint}

        def _accept_reply(self, reply):
            for event in reply.get("usage_events", []):
                self.record_usage_event(UsageEvent(**event))
                target = self.learning_usage_records if event["metadata"]["phase"] == "learning" else self.acting_aux_usage_records
                target.append(event)
            audit = {"operation": reply["operation"], "seconds": reply["seconds"],
                     "error_type": reply.get("error_type"), "request_audit": reply.get("request_audit"),
                     "native_sdk_errors": reply.get("native_sdk_errors", [])}
            self.memory_operation_audits.append(audit)
            self._audit(dict(type="native_mem0_rpc", **audit))
            if reply.get("error_type"):
                if self.worker is not None:
                    self.worker.stop()
                    self.worker = None
                raise MemoryWorkerError("native SDK operation failed: " + reply["error_type"])
            return reply["result"]

        def _rpc(self, operation, **fields):
            if self.worker is None:
                started = time.monotonic()
                self.worker = SDKWorker(self.sdk_python, self._worker_config(),
                                        self.store.with_suffix(".sdk-stderr.log"), self.sdk_rpc_timeout)
                self._accept_reply(self.worker.init_reply)
                if not self.frozen:
                    self._expected_fingerprint = None
                self._audit({"type": "native_mem0_worker_start", "seconds": time.monotonic()-started})
            try:
                reply = self.worker.call(operation, **fields)
            except Exception as exc:
                if operation in ("retrieve", "observe_episode"):
                    phase = "acting" if operation == "retrieve" else "learning"
                    event = {"call_type": "memory_operation", "model": self.model, "provider": "vertex_ai",
                             "input_tokens": None, "output_tokens": None, "cost_usd": None,
                             "pricing_error": "worker response unavailable; provider requests/usage unknown",
                             "metadata": {"phase": phase, "operation": operation, "model_requests": None,
                                          "exception_type": type(exc).__name__}}
                    self.record_usage_event(UsageEvent(**event))
                    (self.learning_usage_records if phase == "learning" else self.acting_aux_usage_records).append(event)
                self.close()
                raise
            result = self._accept_reply(reply)
            if operation in ("snapshot", "close"):
                self.worker.stop()
                self.worker = None
            return result

        def _clear_memory(self):
            self.close()
            for path in self.store.iterdir():
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink()
            self.pending_turns, self.pending_instance = [], None
            self._expected_fingerprint = None

        def close(self):
            if self.worker is not None:
                try:
                    if self.worker.process.poll() is None:
                        self._accept_reply(self.worker.call("close"))
                finally:
                    if self.worker is not None:
                        self.worker.stop()
                        self.worker = None

        def respond(self, query):
            response = super().respond(query)
            response.metadata = dict(response.metadata or {}, arm=self.memory_arm)
            return response

        def _identity(self):
            return {"upstream_commit": actor.UPSTREAM_COMMIT, "arm": self.memory_arm,
                    "environment_lineage": self.lineage, "model": self.model,
                    "project": self.project, "location": self.location,
                    "checkpoint_fingerprint": "exact_persisted_points_and_history_v1",
                    "frozen_cosine_copy": True,
                    "generation_config": self.generation_config, "embedding_model": self.embedding_model,
                    "mem0_version": MEM0_VERSION, "mem0_source": MEM0_SOURCE,
                    "google_genai_version": "2.26.0", "google_auth_version": "2.56.0",
                    "assistant_to_model_transport_shim": True,
                    "embedding_batch_mode": "single_text_predict" if self.embedding_model == "gemini-embedding-001" else "native",
                    "bm25_artifact_path_shim": True}

        def snapshot(self):
            if self.pending_turns:
                raise RuntimeError("native Mem0 checkpoints require completed ordinary instance")
            state = self._rpc("snapshot")
            return {"version": 1, **copy.deepcopy(self._identity()), "memory": state}

        def fingerprint(self):
            state = self._rpc("fingerprint")
            return hashlib.sha256(json.dumps({"identity": self._identity(), "memory": state["fingerprint"]},
                                             sort_keys=True, separators=(",", ":")).encode()).hexdigest()

        def restore(self, snapshot, *, frozen=True):
            if snapshot.get("version") != 1 or any(snapshot.get(k) != v for k, v in self._identity().items()):
                raise ValueError("Mem0 checkpoint identity/configuration mismatch")
            decoded = {}
            for name, encoded in snapshot["memory"]["files"].items():
                target = (self.store / name).resolve()
                if not target.is_relative_to(self.store) or target == self.store:
                    raise ValueError("invalid native checkpoint file path")
                decoded[target] = base64.b64decode(encoded, validate=True)
            self._clear_memory()
            started = time.monotonic()
            for target, data in decoded.items():
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            self.frozen = frozen
            self.messages, self.frozen_messages, self.last_turn = [], [], None
            self._expected_fingerprint = snapshot["memory"]["fingerprint"]
            self.fingerprint()  # worker verifies logical native state before any probe call
            self._audit({"type": "native_mem0_restore", "seconds": time.monotonic()-started,
                         "frozen": frozen})

        def get_run_artifacts(self):
            base = super().get_run_artifacts()
            return dict(base, artifact_type="native_mem0_oss", arm=self.memory_arm,
                        acting_aux_usage_events=self.acting_aux_usage_records,
                        learning_usage_events=self.learning_usage_records,
                        memory_operation_audits=self.memory_operation_audits,
                        mem0_version=MEM0_VERSION, mem0_source=MEM0_SOURCE,
                        assistant_to_model_transport_shim=True)

    return Mem0System
