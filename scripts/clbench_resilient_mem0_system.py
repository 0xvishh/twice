"""New worker seam for resilient genuine Mem0, preserving old wrapper sources."""
from dataclasses import asdict
import json
import os
from pathlib import Path
import subprocess
import selectors
import time

from clbench_mem0_system import SDKWorker, MemoryWorkerError, make_mem0_system_class
from clbench_transport import RetryPolicy, policy_from_config
from clbench_resilient_mem0 import attempt_usage_events


class ResilientSDKWorker(SDKWorker):
    def __init__(self, python, config, stderr_path, timeout):
        self.timeout = timeout
        environment = dict(os.environ)
        for key in ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENAI_USE_ENTERPRISE"):
            environment.pop(key, None)
        self.stderr = Path(stderr_path).open("a")
        os.fchmod(self.stderr.fileno(), 0o600)
        self.process = subprocess.Popen(
            [str(python), "-u", str(Path(__file__).with_name("clbench_resilient_mem0_worker.py"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr,
            text=True, env=environment)
        self._stdout_pending = b""
        os.set_blocking(self.process.stdin.fileno(), False)
        os.set_blocking(self.process.stdout.fileno(), False)
        try:
            self.init_reply = self.call("init", config=config)
        except Exception:
            self.stop()
            raise

    def call(self, operation, **fields):
        try:
            return self._call_complete_line(operation, **fields)
        except Exception:
            self.stop()  # EOF/protocol failures cannot start another close RPC
            raise

    def _call_complete_line(self, operation, **fields):
        """One deadline covers complete stdin delivery and complete JSON reply."""
        if self.process.poll() is not None:
            raise MemoryWorkerError("isolated memory worker exited")
        pending = (json.dumps({"operation": operation, **fields}) + "\n").encode()
        deadline = time.monotonic() + self.timeout
        stdin_fd, stdout_fd = self.process.stdin.fileno(), self.process.stdout.fileno()
        with selectors.DefaultSelector() as selector:
            selector.register(stdin_fd, selectors.EVENT_WRITE)
            selector.register(stdout_fd, selectors.EVENT_READ)
            while b"\n" not in self._stdout_pending or pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self.stop()
                    raise MemoryWorkerError("memory RPC complete-line deadline expired; provider usage unknown")
                events = selector.select(remaining)
                if not events:
                    self.stop()
                    raise MemoryWorkerError("memory RPC complete-line deadline expired; provider usage unknown")
                for key, mask in events:
                    try:
                        if key.fd == stdin_fd:
                            written = os.write(stdin_fd, pending)
                            pending = pending[written:]
                            if not pending:
                                selector.unregister(stdin_fd)
                        else:
                            chunk = os.read(stdout_fd, 65536)
                            if not chunk:
                                raise MemoryWorkerError("worker closed before complete reply; provider usage unknown")
                            self._stdout_pending += chunk
                    except BlockingIOError:
                        continue
            line, self._stdout_pending = self._stdout_pending.split(b"\n", 1)
        try:
            reply = json.loads(line)
        except ValueError as exc:
            raise MemoryWorkerError("memory worker violated JSON-line protocol") from exc
        if not isinstance(reply, dict) or reply.get("operation") != operation:
            raise MemoryWorkerError("memory RPC operation mismatch")
        return reply


def make_resilient_mem0_system_class(source):
    Base = make_mem0_system_class(source)

    class ResilientMem0System(Base):
        def __init__(self, *, retry_policy, sdk_rpc_timeout, adc_quota_project_id, **config):
            self.retry_policy = retry_policy if isinstance(retry_policy, RetryPolicy) else policy_from_config(retry_policy)
            self._seen_attempt_ids = set()
            self.provider_attempt_records = []
            self.adc_quota_project_id = adc_quota_project_id
            if sdk_rpc_timeout < self.retry_policy.admission_budget_s:
                raise ValueError("explicit SDK RPC timeout must cover at least one common invocation admission budget")
            super().__init__(sdk_rpc_timeout=sdk_rpc_timeout, **config)
            if self.adc_quota_project_id not in (None, self.project):
                raise ValueError("declared ADC quota project must be approved target project or absent")
            if self.transport_config[-1] != self.retry_policy.request_timeout_s:
                raise ValueError("actor/SDK timeout must match the explicit common retry policy")

        def _worker_config(self):
            return dict(super()._worker_config(), retry_policy=asdict(self.retry_policy),
                attempt_receipt_path=str(self.store.with_suffix(".resilient-attempts.jsonl")),
                adc_quota_project_id=self.adc_quota_project_id)

        def _identity(self):
            return dict(super()._identity(), retry_policy=json.loads(json.dumps(asdict(self.retry_policy))),
                provider_accounting="actual_send_attempts_v1", resilient_worker=True,
                sdk_rpc_timeout=self.sdk_rpc_timeout, adc_quota_policy="approved_target_project_or_absent",
                adc_quota_project_id=self.adc_quota_project_id)

        def _accept_reply(self, reply):
            attempts = (reply.get("request_audit") or {}).get("transport_attempts", [])
            for attempt in attempts:
                if attempt["id"] not in self._seen_attempt_ids:
                    self._seen_attempt_ids.add(attempt["id"])
                    self.provider_attempt_records.append(attempt)
            return super()._accept_reply(reply)

        def _recover_attempt_journal(self):
            """Recover known completed sends after RPC death; remainder unknown."""
            from src.usage import UsageEvent
            path = self.store.with_suffix(".resilient-attempts.jsonl")
            if not path.is_file():
                return
            recovered = []
            for line in path.read_text().splitlines():
                try:
                    item = json.loads(line)
                except ValueError:
                    continue  # interrupted write remains unknown, never zero cost
                if item.get("type") != "provider_attempt" or item["id"] in self._seen_attempt_ids:
                    continue
                self._seen_attempt_ids.add(item["id"])
                self.provider_attempt_records.append(item)
                recovered.append(item)
                events = attempt_usage_events([item], item.get("phase", "learning"), self._worker_config().get("quotes"))
                for event in events:
                    self.record_usage_event(UsageEvent(**event))
                    target = self.learning_usage_records if event["metadata"]["phase"] == "learning" else self.acting_aux_usage_records
                    target.append(event)
            if recovered:
                self._audit({"type": "native_mem0_journal_recovery", "known_attempts": len(recovered),
                    "scope": "known completed sends recovered; killed in-flight request count/usage remains unknown"})

        def _rpc(self, operation, **fields):
            stage = "initialize" if self.worker is None else "operation"
            try:
                if self.worker is None:
                    started = time.monotonic()
                    self.worker = ResilientSDKWorker(self.sdk_python, self._worker_config(),
                        self.store.with_suffix(".resilient-sdk-stderr.log"), self.sdk_rpc_timeout)
                    self._accept_reply(self.worker.init_reply)
                    if not self.frozen:
                        self._expected_fingerprint = None
                    self._audit({"type": "native_mem0_worker_start", "seconds": time.monotonic() - started})
                stage = "operation"
                # Base _rpc preserves dispatch and unknown in-flight accounting.
                return super()._rpc(operation, **fields)
            except Exception as exc:
                self._recover_attempt_journal()
                if stage == "initialize":
                    from src.usage import UsageEvent
                    phase = "learning" if operation == "observe_episode" else "acting" if operation == "retrieve" else "setup"
                    event = {"call_type": "memory_operation", "model": self.model, "provider": "vertex_ai",
                        "input_tokens": None, "output_tokens": None, "cost_usd": None,
                        "pricing_error": "worker initialization incomplete; additional sends/usage unknown",
                        "metadata": {"phase": phase, "operation": operation, "rpc_stage": stage,
                            "model_requests": None, "exception_type": type(exc).__name__,
                            "accounting_scope": "unknown remainder, not an invented single model send"}}
                    self.record_usage_event(UsageEvent(**event))
                    (self.learning_usage_records if phase == "learning" else self.acting_aux_usage_records).append(event)
                raise

        def get_run_artifacts(self):
            return dict(super().get_run_artifacts(), retry_policy=asdict(self.retry_policy),
                provider_attempt_records=self.provider_attempt_records,
                provider_accounting="attempt UsageEvents authoritative; SDK summaries non-additive")

    return ResilientMem0System
