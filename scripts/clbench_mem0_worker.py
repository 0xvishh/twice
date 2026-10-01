"""Persistent isolated Mem0 SDK JSON-line worker. No native task internals loaded."""
import base64
import contextlib
import json
import logging
import os
from pathlib import Path
import sys
import time

from clbench_mem0 import NativeMem0Memory, RequestMeter, configure_native_hybrid, open_memory


class NativeSDKError(RuntimeError):
    pass


class NativeErrorCollector(logging.Handler):
    def __init__(self):
        super().__init__(logging.ERROR)
        self.errors = []

    def emit(self, record):
        if record.name.startswith("mem0."):
            self.errors.append({"logger": record.name, "level": record.levelname})


def normalized_events(records, phase):
    fields = ("input_tokens", "output_tokens", "total_tokens", "reasoning_tokens",
              "cached_input_tokens", "cache_creation_input_tokens", "cost_usd", "raw_usage")
    events = []
    for r in records:
        events.append({"call_type": "embedding" if r["operation"] == "embed_content" else "completion",
                       "model": r["model"], "provider": "vertex_ai",
                       **{k: r.get(k) for k in fields},
                       "pricing_source": "estimate:" + r["pricing_source"] if r.get("cost_is_estimate") else None,
                       "pricing_error": None if r.get("cost_usd") is not None else "provider usage/explicit quote missing",
                       "metadata": {"phase": phase, "sdk_role": r["role"],
                                    "model_version": r.get("model_version"),
                                    "candidate_output_tokens": r.get("candidate_output_tokens"),
                                    "finish_reasons": r.get("finish_reasons"),
                                    "candidate_text_chars": r.get("candidate_text_chars"),
                                    "billable_character_count": r.get("billable_character_count"),
                                    "truncated": r.get("truncated"), "latency_ms": r.get("latency_ms"),
                                    "model_requests": r.get("http_attempts"),
                                    "usage_complete": r.get("usage_complete"),
                                    "error_type": r.get("error_type"),
                                    "assistant_to_model_transport_shim": r.get("assistant_to_model_transport_shim"),
                                    "cost_is_estimate": r.get("cost_is_estimate", False)}})
    return events


def main():
    arm, meter, cursor, config = None, None, 0, None
    for line in sys.stdin:
        started = time.monotonic()
        operation, phase, result, error = "unknown", "setup", {}, None
        native_errors = NativeErrorCollector()
        logging.getLogger().addHandler(native_errors)
        try:
            request = json.loads(line)
            operation = request["operation"]
            phase = "learning" if operation == "observe_episode" else "acting" if operation == "retrieve" else "setup"
            with contextlib.redirect_stdout(sys.stderr):
                if operation == "init":
                    if arm is not None:
                        raise RuntimeError("worker already initialized")
                    config = request["config"]
                    cache = Path(config["cache"])
                    os.environ.update(FASTEMBED_CACHE_PATH=str(cache / "fastembed"),
                                      HF_HOME=str(cache / "huggingface"),
                                      HUGGINGFACE_HUB_CACHE=str(cache / "huggingface/hub"),
                                      XDG_CACHE_HOME=str(cache / "xdg"), HF_HUB_OFFLINE="1",
                                      HF_HUB_DISABLE_TELEMETRY="1")
                    meter = RequestMeter(config.get("quotes"), strict=True)
                    memory = open_memory(Path(config["root"]), config["native_config"], meter,
                                         google_genai_version="2.26.0")
                    configure_native_hybrid(memory, cache)
                    for provider in (memory.llm, memory.embedding_model):
                        provider.client._api_client._http_options.timeout = config["timeout"] * 1000
                    arm = NativeMem0Memory(memory, Path(config["root"]), meter,
                                           agent_id=config["agent_id"], run_id=config["run_id"],
                                           mode=config["mode"], frozen=config.get("frozen", False))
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
            error = type(exc).__name__  # never serialize headers, credentials or raw exception payloads
        finally:
            logging.getLogger().removeHandler(native_errors)
        audit = meter.audit() if meter else {"sdk_calls": [], "transport_attempts": []}
        records = audit["sdk_calls"][cursor:]
        # HTTP attempt count remains available for errors raised before normal return.
        for index, record in enumerate(records, start=cursor):
            record["http_attempts"] = sum(a["sdk_call"] == index for a in audit["transport_attempts"])
        cursor = len(audit["sdk_calls"])
        reply = {"result": result, "error_type": error, "operation": operation,
                 "seconds": time.monotonic() - started,
                 "usage_events": normalized_events(records, phase),
                 "native_sdk_errors": native_errors.errors,
                 "request_audit": {"sdk_calls": records,
                                   "transport_attempts": [a for a in audit["transport_attempts"] if a["sdk_call"] is not None and a["sdk_call"] >= cursor-len(records)]}}
        print(json.dumps(reply), flush=True)
        if error or operation in ("snapshot", "close"):
            if arm is not None and not arm.closed:
                with contextlib.redirect_stdout(sys.stderr):
                    arm.close()
            break


if __name__ == "__main__":
    main()
