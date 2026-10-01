"""Generic Vertex structured actor for pinned native CL-Bench tasks.

Paid calls happen only through the explicit ``run`` command. Tests inject a
transport. Results and trajectories must be written outside the repository.
This is an evaluated system, not a change to upstream task/grading semantics.
"""
from __future__ import annotations

import argparse
import base64
import copy
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from typing import Any

UPSTREAM_COMMIT = "5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26"
ARMS = {"none", "icl", "v2", "reset"}


class ProviderRequestError(RuntimeError):
    """No usable provider response; billable usage may be unknown."""

    def __init__(self, message, *, diagnostics=None):
        super().__init__(message)
        self.diagnostics = diagnostics or {}


def provider_error_diagnostics(response):
    """Whitelist machine codes and delay; never retain backend message/body."""
    out = {"http_status": response.status_code}
    try:
        error = response.json().get("error", {})
        status = error.get("status")
        if isinstance(status, str) and re.fullmatch(r"[A-Z_]{1,80}", status):
            out["provider_status"] = status
        for detail in error.get("details", []):
            if not isinstance(detail, dict):
                continue
            if detail.get("@type") == "type.googleapis.com/google.rpc.ErrorInfo":
                reason = detail.get("reason")
                if isinstance(reason, str) and re.fullmatch(r"[A-Z_0-9]{1,80}", reason):
                    out["provider_reason"] = reason
            elif detail.get("@type") == "type.googleapis.com/google.rpc.RetryInfo":
                delay = detail.get("retryDelay")
                if isinstance(delay, str) and re.fullmatch(r"\d+(?:\.\d+)?s", delay):
                    out["retry_delay_s"] = float(delay[:-1])
    except (ValueError, AttributeError, TypeError):
        pass
    return out


class InvalidActorAction(RuntimeError):
    """Completed model response cannot supply a valid native action."""


class BridgeContractError(RuntimeError):
    """Learner bridge violated its declared interface."""
SYSTEM_PROMPT = (
    "Complete the task using its provided action interface. Return exactly one "
    "JSON action matching the supplied schema. Use ordinary feedback and any "
    "available experience, and check whether earlier knowledge still applies."
)


def verify_upstream(source: str | Path) -> Path:
    path = Path(source).expanduser().resolve()
    result = subprocess.run(
        ["git", "-C", str(path), "rev-parse", "HEAD"],
        text=True, capture_output=True, check=True,
    )
    if result.stdout.strip() != UPSTREAM_COMMIT:
        raise ValueError(f"CL-Bench HEAD must be pinned to {UPSTREAM_COMMIT}")
    # Ignore untracked local system adapters, but reject changes to graded code.
    dirty = subprocess.run(
        ["git", "-C", str(path), "diff", "HEAD", "--", "src", "data"],
        text=True, capture_output=True, check=True,
    )
    if dirty.stdout:
        raise ValueError("upstream tasks/interface/runner/data have tracked modifications")
    return path


def validate_identity(project: str, model: str, location: str, lineage: str) -> None:
    for label, value in (("project", project), ("model", model),
                         ("location", location), ("environment lineage", lineage)):
        if not value or not re.fullmatch(r"[A-Za-z0-9_.:-]+", value):
            raise ValueError(f"explicit valid {label} required")


def token_count(raw: dict[str, Any], field: str, *, omitted_zero: bool = False) -> int | None:
    value = raw.get(field)
    if value is None:
        return 0 if omitted_zero else None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"invalid provider usage field {field}")
    return value


def normalize_usage(payload: dict[str, Any], model: str,
                    pricing: dict[str, Any] | None = None) -> dict[str, Any]:
    raw = payload.get("usageMetadata") or {}
    prompt = token_count(raw, "promptTokenCount")
    candidates = token_count(raw, "candidatesTokenCount")
    # These are optional usage categories, not estimates of unknown base usage.
    thoughts = token_count(raw, "thoughtsTokenCount", omitted_zero=True)
    cached = token_count(raw, "cachedContentTokenCount", omitted_zero=True)
    total = token_count(raw, "totalTokenCount")
    billed_output = None if candidates is None else candidates + thoughts
    uncached = None if prompt is None else prompt - cached
    if uncached is not None and uncached < 0:
        raise ValueError("cached prompt usage exceeds prompt usage")
    cost = None
    price_error = "explicit pricing quote not supplied"
    if pricing is not None:
        if prompt is None or billed_output is None:
            price_error = "provider token usage missing"
        elif pricing.get("max_prompt_tokens") is not None and prompt > pricing["max_prompt_tokens"]:
            price_error = "prompt exceeds declared pricing tier; cost unknown"
        elif cached and pricing.get("cached_input_per_million") is None:
            price_error = "cached-input pricing missing"
        else:
            cost = (uncached * pricing["input_per_million"]
                    + cached * (pricing.get("cached_input_per_million") or 0)
                    + billed_output * pricing["output_per_million"]) / 1_000_000
            price_error = None
    return {
        "call_type": "completion", "model": model, "provider": "vertex_ai",
        "input_tokens": prompt, "output_tokens": billed_output,
        "reasoning_tokens": thoughts, "cached_input_tokens": cached,
        "cache_creation_input_tokens": None, "total_tokens": total,
        "cost_usd": cost,
        "pricing_source": None if pricing is None else f"estimate:{pricing['source']}",
        "pricing_error": price_error, "response_id": payload.get("responseId"),
        "raw_usage": raw,
        "metadata": {
            "candidate_output_tokens": candidates, "billed_output_tokens": billed_output,
            "uncached_input_tokens": uncached, "cached_input_tokens": cached,
            "cost_is_estimate": cost is not None,
            "pricing_quote": pricing,
            "usage_documentation": (
                "https://cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/"
                "GenerateContentResponse"
            ),
        },
    }


def validate_pricing(pricing: dict[str, Any] | None) -> None:
    if pricing is None:
        return
    if not pricing.get("source"):
        raise ValueError("pricing quote needs a source and date/version description")
    for key in ("input_per_million", "output_per_million"):
        value = pricing.get(key)
        if isinstance(value, bool) or not isinstance(value, (float, int)) or value < 0:
            raise ValueError(f"nonnegative pricing {key} required")
    cached = pricing.get("cached_input_per_million")
    if cached is not None and (isinstance(cached, bool)
                              or not isinstance(cached, (float, int)) or cached < 0):
        raise ValueError("nonnegative cached-input price required")
    tier = pricing.get("max_prompt_tokens")
    if tier is not None and (isinstance(tier, bool) or not isinstance(tier, int) or tier <= 0):
        raise ValueError("positive integer pricing tier limit required")


class VertexTransport:
    """ADC REST transport; never logs credentials or authorization headers."""

    def __init__(self, project: str, model: str, location: str, timeout: float):
        import google.auth
        from google.auth.transport.requests import AuthorizedSession

        credentials, _ = google.auth.default(
            scopes=["https://www.googleapis.com/auth/cloud-platform"]
        )
        self.session = AuthorizedSession(credentials)
        host = "aiplatform.googleapis.com" if location == "global" else f"{location}-aiplatform.googleapis.com"
        self.url = (f"https://{host}/v1/projects/{project}/locations/{location}/"
                    f"publishers/google/models/{model}:generateContent")
        self.timeout = timeout

    def generate(self, body: dict[str, Any]) -> dict[str, Any]:
        try:
            response = self.session.post(self.url, json=body, timeout=self.timeout)
        except Exception as exc:
            raise ProviderRequestError(f"Vertex transport failed ({type(exc).__name__}); usage unknown") from exc
        if response.status_code != 200:
            # Avoid printing arbitrary backend bodies, tokens, or credentials.
            raise ProviderRequestError(f"Vertex generation HTTP {response.status_code}; provider failure",
                                       diagnostics=provider_error_diagnostics(response))
        result = response.json()
        if not isinstance(result, dict):
            raise ProviderRequestError("Vertex returned a non-object response")
        return result


class JsonBridge:
    def __init__(self, command: list[str], store: Path, lineage: str, timeout: float = 120):
        if not command or not all(isinstance(arg, str) and arg for arg in command):
            raise ValueError("bridge command must be a nonempty JSON argv array")
        self.command, self.store, self.lineage, self.timeout = command, store, lineage, timeout

    def call(self, operation: str, **fields: Any) -> dict[str, Any]:
        payload = dict(fields, op=operation, store_path=str(self.store),
                       environment_lineage=self.lineage)
        try:
            result = subprocess.run(
                self.command, input=json.dumps(payload), text=True, capture_output=True,
                timeout=self.timeout, check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise BridgeContractError(f"Twice bridge {operation} transport failed") from exc
        if result.returncode:
            raise BridgeContractError(f"Twice bridge {operation} failed (exit {result.returncode})")
        try:
            value = json.loads(result.stdout)
        except json.JSONDecodeError as exc:
            raise BridgeContractError(f"Twice bridge {operation} returned invalid JSON") from exc
        if not isinstance(value, dict) or value.get("error"):
            raise BridgeContractError(f"Twice bridge {operation} failed its output contract")
        return value


def make_system_class(source: str | Path):
    """Import the verified native contracts without vendoring upstream code."""
    source_path = verify_upstream(source)
    if str(source_path) not in sys.path:
        sys.path.insert(0, str(source_path))
    from src.interface import ContinualLearningSystem, Response, observation_marks_instance_complete
    from src.usage import UsageEvent

    class VertexSystem(ContinualLearningSystem):
        supports_baseline = True
        parallel_safe = True

        def __init__(self, *, project: str, model: str, environment_lineage: str,
                     arm: str, output_dir: str, location: str = "global",
                     max_output_tokens: int = 2048, temperature: float = 0,
                     thinking_budget: int | None = None, timeout: float = 60,
                     pricing: dict[str, Any] | None = None,
                     bridge_command: list[str] | None = None,
                     transport: Any = None, bridge: Any = None):
            validate_identity(project, model, location, environment_lineage)
            validate_pricing(pricing)
            if arm not in ARMS:
                raise ValueError(f"arm must be one of {sorted(ARMS)}")
            if max_output_tokens <= 0 or timeout <= 0 or temperature < 0:
                raise ValueError("invalid generation limits")
            if arm in {"v2", "reset"} and bridge is None and bridge_command is None:
                raise ValueError("v2/reset arms require a real bridge; refuse empty learner")
            self.project, self.model, self.location = project, model, location
            self.lineage, self.arm, self.pricing = environment_lineage, arm, pricing
            self.generation_config = {"temperature": temperature,
                                      "maxOutputTokens": max_output_tokens,
                                      "responseMimeType": "application/json"}
            if thinking_budget is not None:
                self.generation_config["thinkingConfig"] = {"thinkingBudget": thinking_budget}
            self.output_dir = Path(output_dir).expanduser().resolve()
            self.output_dir.mkdir(parents=True, exist_ok=True)
            self.store = Path(tempfile.mkdtemp(prefix=f"{arm}-store-", dir=self.output_dir))
            self.audit_file = self.store.with_suffix(".jsonl")
            self.transport = transport
            self.transport_config = (project, model, location, timeout)
            self.bridge = bridge or (JsonBridge(bridge_command, self.store, self.lineage)
                                     if bridge_command else None)
            self.messages: list[dict[str, Any]] = []
            self.last_turn: dict[str, Any] | None = None
            self.turn = 0
            self.usage_records: list[dict[str, Any]] = []
            self.bridge_audits: list[dict[str, Any]] = []
            self._usage_events: list[Any] = []
            self.frozen = False
            self.frozen_messages: list[dict[str, Any]] = []

        @property
        def name(self) -> str:
            return f"vertex_{self.arm}"

        def _audit(self, record: dict[str, Any]) -> None:
            with self.audit_file.open("a") as out:
                out.write(json.dumps(record, default=str) + "\n")

        def _bridge(self, operation: str, **fields: Any) -> dict[str, Any]:
            if self.bridge is None:
                return {}
            started = time.perf_counter()
            result = self.bridge.call(operation, **fields)
            events = result.get("usage_events", [])
            if not isinstance(events, list):
                raise BridgeContractError("bridge usage_events must be a list")
            for event in events:
                parsed = UsageEvent(**event)
                self.record_usage_event(parsed)
                self.usage_records.append(parsed.to_dict())
            audit = {"operation": operation, "seconds": time.perf_counter() - started,
                     "audit": result.get("audit"), "usage_events": events}
            self.bridge_audits.append(audit)
            self._audit(dict(type="bridge", **audit))
            return result

        def reset(self) -> None:
            if self.frozen:
                raise RuntimeError("cannot reset a frozen checkpoint; restore a fresh clone")
            self.messages = []
            self.last_turn = None
            self.turn = 0
            self._bridge("reset")
            self._audit({"type": "reset", "arm": self.arm})

        def snapshot(self) -> dict[str, Any]:
            """JSON-safe learned state only; audits, usage and episode scratch are excluded.

            The bridge closes its SQLite connection before returning. No database
            handle is copied live. ICL history is the learned state of that arm.
            """
            files = {}
            for path in sorted(self.store.rglob("*")):
                if path.is_file():
                    files[str(path.relative_to(self.store))] = base64.b64encode(path.read_bytes()).decode("ascii")
            return {"version": 1, "upstream_commit": UPSTREAM_COMMIT,
                    "arm": self.arm, "environment_lineage": self.lineage,
                    "files": files,
                    "messages": copy.deepcopy(self.frozen_messages if self.frozen
                                               else self.messages if self.arm == "icl" else [])}

        def fingerprint(self) -> str:
            return hashlib.sha256(json.dumps(self.snapshot(), sort_keys=True,
                                              separators=(",", ":")).encode()).hexdigest()

        def restore(self, snapshot: dict[str, Any], *, frozen: bool = True) -> None:
            if (snapshot.get("version") != 1 or snapshot.get("upstream_commit") != UPSTREAM_COMMIT
                    or snapshot.get("arm") != self.arm
                    or snapshot.get("environment_lineage") != self.lineage):
                raise ValueError("checkpoint identity/version does not match this actor")
            # Validate all paths and payloads before changing state.
            decoded = {}
            for name, encoded in snapshot.get("files", {}).items():
                target = (self.store / name).resolve()
                if not target.is_relative_to(self.store) or target == self.store:
                    raise ValueError("invalid checkpoint file path")
                decoded[target] = base64.b64decode(encoded, validate=True)
            for path in sorted(self.store.rglob("*"), reverse=True):
                if path.is_file():
                    path.unlink()
                elif path.is_dir():
                    path.rmdir()
            for path, data in decoded.items():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            history = copy.deepcopy(snapshot.get("messages", []))
            self.frozen = frozen
            self.frozen_messages = history if frozen else []
            self.messages = [] if frozen else history
            self.last_turn = None
            self._audit({"type": "restore", "frozen": frozen,
                         "state_sha256": self.fingerprint()})

        def respond(self, query):
            if query.instance_id is None or query.instance_index is None:
                raise ValueError("native stable instance identity required")
            self.turn += 1
            context = ""
            if self.arm in {"v2", "reset"}:
                retrieved = self._bridge("retrieve", prompt=query.prompt,
                                         instance_id=query.instance_id,
                                         instance_index=query.instance_index,
                                         frozen=self.frozen)
                context = retrieved.get("context", "")
                if not isinstance(context, str):
                    raise BridgeContractError("bridge context must be a string")
            prompt = (f"Available experience:\n{context}\n\n{query.prompt}"
                      if context else query.prompt)
            self.messages.append({"role": "user", "parts": [{"text": prompt}]})
            # responseJsonSchema preserves Pydantic refs/unions; full schema remains
            # identical for every arm. Actor never sees hidden query metadata.
            body = {
                "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
                "contents": self.frozen_messages + self.messages,
                "generationConfig": dict(self.generation_config,
                                         responseJsonSchema=query.response_schema.model_json_schema()),
            }
            if self.transport is None:
                self.transport = VertexTransport(*self.transport_config)
            started = time.perf_counter()
            try:
                payload = self.transport.generate(body)
            except Exception as exc:
                unknown = {"call_type": "completion", "model": self.model, "provider": "vertex_ai",
                           "input_tokens": None, "output_tokens": None, "cached_input_tokens": None,
                           "cache_creation_input_tokens": None, "reasoning_tokens": None,
                           "total_tokens": None, "cost_usd": None,
                           "pricing_error": "provider request failed; billable usage unknown",
                           "metadata": {"exception_type": type(exc).__name__, "phase": "acting",
                                        "provider_error": getattr(exc, "diagnostics", {})}}
                self.record_usage_event(UsageEvent(**unknown))
                self.usage_records.append(unknown)
                self._audit({"type": "provider_failure", "turn": self.turn,
                             "instance_id": query.instance_id,
                             "exception_type": type(exc).__name__,
                             "seconds": time.perf_counter() - started,
                             "usage_known": False})
                raise ProviderRequestError(f"provider request failed ({type(exc).__name__}); usage retained as unknown",
                                           diagnostics=getattr(exc, "diagnostics", {})) from exc
            usage = normalize_usage(payload, self.model, self.pricing)
            self.record_usage_event(UsageEvent(**usage))
            self.usage_records.append(usage)
            self._audit({"type": "provider_usage", "turn": self.turn,
                         "instance_id": query.instance_id,
                         "seconds": time.perf_counter() - started, "usage": usage})
            candidates = payload.get("candidates") or []
            if not candidates:
                raise InvalidActorAction("Vertex returned no action candidate; usage retained")
            candidate = candidates[0]
            parts = candidate.get("content", {}).get("parts", [])
            text = "".join(part.get("text", "") for part in parts if not part.get("thought"))
            try:
                action = query.response_schema.model_validate_json(text)
            except Exception as exc:
                self._audit({"type": "invalid_action", "turn": self.turn,
                             "finish_reason": candidate.get("finishReason")})
                raise InvalidActorAction("Vertex action failed native schema validation; usage retained") from exc
            action_record = action.model_dump(mode="json")
            self.messages.append({"role": "model", "parts": [{"text": action.model_dump_json()}]})
            self.last_turn = {"prompt": query.prompt, "action": action_record,
                              "instance_id": query.instance_id, "instance_index": query.instance_index}
            self._audit({"type": "action", "turn": self.turn, **self.last_turn})
            return Response(action=action, metadata={"arm": self.arm,
                            "model": self.model, "context_injected": bool(context),
                            "usage_known": usage["input_tokens"] is not None,
                            "model_version": payload.get("modelVersion")})

        def observe(self, observation, next_query=None) -> None:
            # Deliberately ignore future queries and hidden observation metadata.
            complete = observation_marks_instance_complete(observation)
            content = observation.content
            if content:
                self.messages.append({"role": "user", "parts": [{"text": f"FEEDBACK: {content}"}]})
            if self.last_turn is not None:
                self._audit({"type": "observation", "turn": self.turn,
                             "content": content, "instance_complete": complete,
                             "instance_id": self.last_turn["instance_id"]})
                if self.arm in {"v2", "reset"} and not self.frozen:
                    self._bridge("observe", **self.last_turn,
                                 observation={"content": content, "instance_complete": complete})
            if complete and (self.arm != "icl" or self.frozen):
                self.messages = []
                self.last_turn = None
                if self.arm == "reset" and not self.frozen:
                    self._bridge("reset")

        def get_run_artifacts(self):
            return {"artifact_type": "twice_vertex", "arm": self.arm,
                    "upstream_commit": UPSTREAM_COMMIT, "model": self.model,
                    "environment_lineage": self.lineage, "audit_path": str(self.audit_file),
                    "usage_events": self.usage_records, "bridge_audits": self.bridge_audits,
                    "message_count": len(self.messages),
                    "cost_is_estimate": self.pricing is not None,
                    "snapshot_restore_supported": True, "frozen": self.frozen,
                    "state_sha256": self.fingerprint()}

    return VertexSystem


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["run", "inspect"])
    parser.add_argument("--upstream", required=True)
    parser.add_argument("--project", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--environment-lineage", required=True)
    parser.add_argument("--location", default="global")
    parser.add_argument("--task", required=True)
    parser.add_argument("--schedule", default="default")
    parser.add_argument("--task-params", default="{}", help="JSON overrides; changes must be labeled derived")
    parser.add_argument("--arm", choices=sorted(ARMS), default="none")
    parser.add_argument("--output", required=True, help="private output directory outside git checkout")
    parser.add_argument("--run-index", type=int, default=0)
    parser.add_argument("--include-baseline", action="store_true")
    parser.add_argument("--max-output-tokens", type=int, default=2048)
    parser.add_argument("--temperature", type=float, default=0)
    parser.add_argument("--thinking-budget", type=int)
    parser.add_argument("--timeout", type=float, default=60)
    parser.add_argument("--pricing", help="JSON input/output/cache rates per million and source/date")
    parser.add_argument("--bridge-command", help="JSON argv array for the real Node bridge")
    args = parser.parse_args(argv)
    source = verify_upstream(args.upstream)
    validate_identity(args.project, args.model, args.location, args.environment_lineage)
    output = Path(args.output).expanduser().resolve()
    repo_root = Path(__file__).resolve().parent.parent
    if output.is_relative_to(repo_root) or output.is_relative_to(source):
        parser.error("output must be outside both git source checkouts")
    output.mkdir(parents=True, exist_ok=True)
    system_class = make_system_class(source)
    from src.registry import get_task_class
    task_class = get_task_class(args.task)
    task_params = json.loads(args.task_params)
    if not isinstance(task_params, dict):
        parser.error("task-params must be a JSON object")
    task_params = dict(task_params, schedule=args.schedule)
    pricing = json.loads(args.pricing) if args.pricing else None
    validate_pricing(pricing)
    bridge_command = json.loads(args.bridge_command) if args.bridge_command else None
    config = dict(project=args.project, model=args.model, environment_lineage=args.environment_lineage,
                  arm=args.arm, output_dir=str(output), location=args.location,
                  max_output_tokens=args.max_output_tokens, temperature=args.temperature,
                  thinking_budget=args.thinking_budget, timeout=args.timeout,
                  pricing=pricing, bridge_command=bridge_command)
    if args.arm in {"v2", "reset"} and not bridge_command:
        parser.error("v2/reset require --bridge-command")
    manifest = {"upstream_commit": UPSTREAM_COMMIT, "task": args.task,
                "task_params": task_params, "system_config": config,
                "run_index": args.run_index, "include_baseline": args.include_baseline,
                "status": "inspect" if args.command == "inspect" else "running",
                "claim_scope": "exploratory native schedule; not a full confirmatory score",
                "pricing": "unknown" if pricing is None else "explicit estimate"}
    manifest_path = output / "manifest.json"
    if manifest_path.exists():
        parser.error("output already has a manifest; use a fresh private directory")
    manifest_path.write_text(json.dumps(manifest, indent=2))
    if args.command == "inspect":
        print(json.dumps({"task": args.task, "upstream_commit": UPSTREAM_COMMIT,
                          "model": args.model, "paid_calls": 0, "manifest": str(manifest_path)}))
        return 0
    from src.interface import run_task
    from src.trace_storage import TraceRecorder
    started = time.perf_counter()
    results = []
    try:
        # Explicitly sequential: no hidden five-rollout/twelve-worker default spend.
        if args.include_baseline:
            from src.runs.common import get_task_num_instances
            count = get_task_num_instances(task_class, task_params)
            for index in range(count):
                task = task_class(**task_params)
                initial = task.reset_baseline_instance(index)
                system = system_class(**config)
                trace = TraceRecorder(system_name=system.name, task_name=args.task,
                                      system_params=config, task_params=task_params,
                                      run_group_id=output.name, run_index=index,
                                      task_brief=task.get_agent_brief(),
                                      phase="baseline", live_trace_path=output / f"baseline-{index}.json")
                result = run_task(task, system, trace_recorder=trace, show_progress=False,
                                  phase="baseline", initial_query=initial)
                (output / f"baseline-{index}.json").write_text(json.dumps(trace.finalize(result), indent=2))
                results.append({"phase": "baseline", "index": index, "result": asdict(result)})
        task = task_class(**task_params)
        task.prepare_run(args.run_index)
        system = system_class(**config)
        trace = TraceRecorder(system_name=system.name, task_name=args.task,
                              system_params=config, task_params=task_params,
                              run_group_id=output.name, run_index=args.run_index,
                              task_brief=task.get_agent_brief(),
                              phase="rollout", live_trace_path=output / "rollout.json")
        result = run_task(task, system, trace_recorder=trace, show_progress=False)
        (output / "rollout.json").write_text(json.dumps(trace.finalize(result), indent=2))
        results.append({"phase": "rollout", "index": args.run_index, "result": asdict(result)})
        manifest["status"] = "completed"
    except Exception as exc:
        manifest["status"] = "failed"
        manifest["failure_type"] = type(exc).__name__
        raise
    finally:
        manifest["all_in_seconds"] = time.perf_counter() - started
        manifest_path.write_text(json.dumps(manifest, indent=2))
        (output / "results.json").write_text(json.dumps(results, indent=2))
    print(json.dumps({"status": "completed", "output": str(output),
                      "reward": result.score, "instances": len(result.instance_outcomes),
                      "all_in_seconds": manifest["all_in_seconds"],
                      "cost_status": manifest["pricing"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
