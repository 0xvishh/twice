"""New-cohort isolated Mem0 worker; old strict-abort worker is unchanged.

Forked operation/storage seam. Native construction, add/search, hybrid encoder,
fingerprinting, close/clone and frozen guards reuse the pinned implementation.
Only transport policy and attempt accounting change.
"""
import base64
import contextlib
import json
import logging
import os
from pathlib import Path
import sys
import time

from clbench_mem0 import NativeMem0Memory, configure_native_hybrid, open_memory
from clbench_mem0_worker import NativeErrorCollector, NativeSDKError
from clbench_resilient_mem0 import ResilientRequestMeter, attempt_usage_events
from clbench_transport import policy_from_config


def audit_delta(audit, sdk_cursor, attempt_cursor):
    """Group delta diagnostics by globally qualified SDK invocation IDs."""
    records = audit["sdk_calls"][sdk_cursor:]
    attempts = audit["transport_attempts"][attempt_cursor:]
    for record in records:
        record["http_attempts"] = sum(
            a["sdk_call"] == record["id"] and a["actual_send_started"]
            for a in audit["transport_attempts"])
    return records, attempts


def main():
    arm, meter, cursor, attempt_cursor, config = None, None, 0, 0, None
    for line in sys.stdin:
        started = time.monotonic()
        operation, phase, result, error = "unknown", "setup", {}, None
        native_errors = NativeErrorCollector()
        logging.getLogger().addHandler(native_errors)
        try:
            request = json.loads(line)
            operation = request["operation"]
            phase = "learning" if operation == "observe_episode" else "acting" if operation == "retrieve" else "setup"
            if meter is not None:
                meter.phase = phase
            with contextlib.redirect_stdout(sys.stderr):
                if operation == "init":
                    if arm is not None:
                        raise RuntimeError("worker already initialized")
                    config = request["config"]
                    cache = Path(config["cache"])
                    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
                        os.environ.pop(key, None)
                    os.environ.update(FASTEMBED_CACHE_PATH=str(cache / "fastembed"),
                        HF_HOME=str(cache / "huggingface"), HUGGINGFACE_HUB_CACHE=str(cache / "huggingface/hub"),
                        XDG_CACHE_HOME=str(cache / "xdg"), HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
                    policy = policy_from_config(config["retry_policy"])
                    if config["timeout"] != policy.request_timeout_s:
                        raise RuntimeError("SDK timeout differs from declared common policy")
                    meter = ResilientRequestMeter(config.get("quotes"), policy=policy,
                        receipt_path=config["attempt_receipt_path"], offline=False,
                        adc_quota_project_id=config["adc_quota_project_id"])
                    memory = open_memory(Path(config["root"]), config["native_config"], meter,
                        google_genai_version="2.26.0")
                    configure_native_hybrid(memory, cache)
                    for provider in (memory.llm, memory.embedding_model):
                        provider.client._api_client._http_options.timeout = config["timeout"] * 1000
                    arm = NativeMem0Memory(memory, Path(config["root"]), meter,
                        agent_id=config["agent_id"], run_id=config["run_id"], mode=config["mode"], frozen=config.get("frozen", False))
                    digest = arm.fingerprint()
                    if config.get("expected_fingerprint") and digest != config["expected_fingerprint"]:
                        raise RuntimeError("restored native logical state does not match checkpoint")
                    result = {"fingerprint": digest, "ready": True}
                elif arm is None:
                    raise RuntimeError("worker must initialize before operation")
                elif operation == "retrieve":
                    result = arm.retrieve(request["prompt"])
                elif operation == "observe_episode":
                    native = arm.observe_episode(request["turns"])
                    result = {"native_result": native, "fingerprint": arm.fingerprint()}
                elif operation == "fingerprint":
                    result = {"fingerprint": arm.fingerprint()}
                elif operation == "snapshot":
                    digest = arm.fingerprint()
                    arm.close()
                    root = Path(config["root"])
                    files = {str(p.relative_to(root)): base64.b64encode(p.read_bytes()).decode()
                        for p in sorted(root.rglob("*")) if p.is_file() and not p.name.endswith(".lock")}
                    result = {"fingerprint": digest, "files": files, "closed": True}
                elif operation == "close":
                    arm.close()
                    result = {"closed": True}
                else:
                    raise ValueError("unknown worker operation")
                if native_errors.errors:
                    raise NativeSDKError("SDK logged an error; partial provider usage retained")
        except Exception as exc:
            error = type(exc).__name__
        finally:
            logging.getLogger().removeHandler(native_errors)
        audit = meter.audit() if meter else {"sdk_calls": [], "transport_attempts": []}
        records, attempts = audit_delta(audit, cursor, attempt_cursor)
        cursor, attempt_cursor = len(audit["sdk_calls"]), len(audit["transport_attempts"])
        reply = {"result": result, "error_type": error, "operation": operation,
            "seconds": time.monotonic() - started,
            "usage_events": attempt_usage_events(attempts, phase, meter.quotes if meter else None),
            "native_sdk_errors": native_errors.errors,
            "request_audit": {"sdk_calls": records, "transport_attempts": attempts,
                "accounting_scope": "attempt events additive; SDK summaries diagnostic/non-additive",
                "receipt_write_seconds_cumulative": audit.get("receipt_write_seconds"),
                "retry_policy": config.get("retry_policy") if config else None}}
        print(json.dumps(reply), flush=True)
        if error or operation in ("snapshot", "close"):
            if arm is not None and not arm.closed:
                with contextlib.redirect_stdout(sys.stderr):
                    arm.close()
            break


if __name__ == "__main__":
    main()
