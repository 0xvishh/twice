"""Experimental H2 experience cards on the actual pinned Vertex actor.

Factory/imports/tests are offline. Paid execution occurs only if the host explicitly
calls respond/observe with a real transport. This arm is separate from Twice v2.
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict
import json
from pathlib import Path
import re
import time
from typing import Any

try:
    from scripts import clbench_vertex as actor
    from scripts.experience_memory import ExperienceMemory, MemoryContractError, canonical_json
except ModuleNotFoundError:
    import clbench_vertex as actor
    from experience_memory import ExperienceMemory, MemoryContractError, canonical_json


PROPOSAL_SCHEMA = {
    "type": "object", "required": ["cards"], "additionalProperties": False,
    "properties": {"cards": {"type": "array", "maxItems": 8, "items": {
        "type": "object", "additionalProperties": False,
        "required": ["id", "applicability", "procedure", "failure_modes", "evidence_turns"],
        "properties": {
            "id": {"type": "string"}, "applicability": {"type": "string"},
            "procedure": {"type": "array", "minItems": 1, "maxItems": 12, "items": {
                "type": "object", "additionalProperties": False,
                "required": ["action_ref", "instruction"], "properties": {
                    "action_ref": {"type": "string"}, "instruction": {"type": "string"},
                },
            }},
            "failure_modes": {"type": "array", "items": {"type": "string"}},
            "evidence_turns": {"type": "array", "minItems": 1, "items": {"type": "string"}},
        },
    }}},
}

EXTRACTION_PROMPT = (
    "Propose at most eight reusable observational procedure cards grounded only in the "
    "provided ordinary training history. A procedure step must cite an existing observed "
    "action_ref and evidence_turns must exist. Preserve action order. Each card must cite "
    "its observed procedure actions AND at least one genuinely related turn whose explicit "
    "ordinary-feedback outcome is success or failure. The outcome turn belongs in evidence_turns; "
    "it need not be a procedure step. Explain what that outcome actually supports, without "
    "irrelevant or fabricated support. Failure outcomes can ground failure-informed candidate "
    "advice. Distinguish observed substep execution from overall task success: never claim "
    "that a failed task was solved or that a successful query proves a whole procedure correct. "
    "If no related outcome supports a proposed card, omit it. Do not copy task "
    "answers or instance_values into cards: use slots. Observed stable schema identifiers "
    "and necessary procedure constants can remain. State observable applicability and "
    "failure modes. Do not claim causal verification or correctness beyond the evidence. "
    "Return the requested JSON cards object, or an empty cards list if evidence is insufficient."
)


def provider_proposal_schema() -> dict[str, Any]:
    """Project the strict schema to the calibrated provider-compatible subset.

    The bundled removal was calibrated, not its individual keywords. All omitted
    constraints remain enforced by _proposal_shape and ExperienceMemory locally.
    Return a fresh tree so request serialization cannot mutate the host contract.
    """
    unsupported = {"additionalProperties", "maxItems", "minItems"}

    def project(value):
        if isinstance(value, dict):
            return {key: project(item) for key, item in value.items() if key not in unsupported}
        if isinstance(value, list):
            return [project(item) for item in value]
        return deepcopy(value)

    return project(PROPOSAL_SCHEMA)


def database_feedback(content: str, action: dict[str, Any]) -> tuple[str, tuple[str, ...]]:
    """Pinned ordinary database feedback only; no metadata/terminal-success inference."""
    outcome = "unknown"
    if re.match(r"^Question \d+: CORRECT!\n", content):
        outcome = "success"
    elif re.match(r"^Question \d+: (?:INCORRECT\.|TIMED OUT|Query budget exceeded)", content):
        outcome = "failure"
    values = []
    if str(action.get("action", "")).upper() == "ANSWER":
        value = action.get("content")
        if isinstance(value, str) and value.strip():
            values.append(value.strip())
    for match in re.finditer(
        r"(?m)^(?:Your answer|Correct answer|The correct answer was): ([^\n]+)$", content,
    ):
        value = match.group(1).strip()
        if value:
            values.append(value)
    return outcome, tuple(dict.fromkeys(values))


def _proposal_shape(value: Any) -> bool:
    if not isinstance(value, dict) or set(value) != {"cards"} or not isinstance(value["cards"], list):
        return False
    if len(value["cards"]) > 8:
        return False
    for card in value["cards"]:
        if not isinstance(card, dict) or set(card) != {
            "id", "applicability", "procedure", "failure_modes", "evidence_turns",
        }:
            return False
        if not isinstance(card["id"], str) or not isinstance(card["applicability"], str):
            return False
        if not isinstance(card["procedure"], list) or not 1 <= len(card["procedure"]) <= 12:
            return False
        for step in card["procedure"]:
            if not isinstance(step, dict) or set(step) != {"action_ref", "instruction"} or any(
                not isinstance(item, str) for item in step.values()
            ):
                return False
        for field in ("failure_modes", "evidence_turns"):
            if not isinstance(card[field], list) or any(not isinstance(item, str) for item in card[field]):
                return False
        if not card["evidence_turns"]:
            return False
    return True


class _ExperienceBridge:
    def __init__(self, owner):
        self.owner = owner

    def call(self, operation: str, **fields: Any) -> dict[str, Any]:
        owner = self.owner
        if operation == "reset":
            if owner.frozen:
                raise RuntimeError("cannot reset frozen experience memory")
            owner.memory = ExperienceMemory(owner.lineage, max_cards=8, context_chars=6000)
            owner._current_instance = None
            owner._save_memory()
            return {"audit": {"experience_reset": True}, "usage_events": []}
        if operation == "retrieve":
            if not owner.frozen:
                instance = fields["instance_id"]
                if owner._current_instance is None:
                    owner.memory.begin_instance(instance)
                    owner._current_instance = instance
                elif instance != owner._current_instance:
                    raise MemoryContractError("new instance before ordinary completion")
            context = owner.memory.context(fields["prompt"])
            return {"context": context, "usage_events": [], "audit": {
                "arm": "experience", "context_chars": len(context),
                "candidate_count": len(owner.memory.cards), "frozen": owner.frozen,
            }}
        if operation == "observe":
            if owner.frozen:
                raise RuntimeError("frozen experience bridge must never observe training feedback")
            return owner._observe_experience(fields)
        raise ValueError("unsupported experience bridge operation")


def make_experience_system_class(source: str | Path):
    Base = actor.make_system_class(source)
    from src.usage import UsageEvent

    class ExperienceSystem(Base):
        """Same actor model/transport plus one measured extraction at training boundaries."""

        def __init__(self, *, arm: str = "experience", proposer_max_output_tokens: int = 8192, **config):
            if arm != "experience":
                raise ValueError("this factory implements only the distinct experience arm")
            if (isinstance(proposer_max_output_tokens, bool)
                    or not isinstance(proposer_max_output_tokens, int) or proposer_max_output_tokens <= 0):
                raise ValueError("proposer output token limit must be a positive integer")
            self.proposer_max_output_tokens = proposer_max_output_tokens
            if config.get("bridge") is not None or config.get("bridge_command") is not None:
                raise ValueError("experience arm supplies its own in-process bridge")
            self.learning_events: list[dict[str, Any]] = []
            self.learning_usage_records: list[dict[str, Any]] = []
            self.learning_seconds = 0.0
            self.proposal_reports: list[dict[str, Any]] = []
            self._current_instance: str | None = None
            self.memory = ExperienceMemory(config["environment_lineage"], max_cards=8, context_chars=6000)
            # Preserve the unchanged base actor retrieval/observe path. Its private arm
            # selector is v2; all externally exported identity is explicitly experience.
            super().__init__(arm="v2", bridge=_ExperienceBridge(self), **config)
            self._save_memory()

        @property
        def name(self) -> str:
            return "vertex_experience"

        def _audit(self, record):
            record = dict(record)
            if "arm" in record:
                record["arm"] = "experience"
            super()._audit(record)

        def respond(self, query):
            response = super().respond(query)
            response.metadata = dict(response.metadata or {}, arm="experience")
            return response

        def _save_memory(self):
            if self._current_instance is None:
                (self.store / "experience.json").write_text(canonical_json(self.memory.snapshot()))

        def _record_unknown_learning(self, status):
            unknown = {
                "call_type": "learning", "model": self.model, "provider": "vertex_ai",
                "input_tokens": None, "output_tokens": None, "reasoning_tokens": None,
                "cached_input_tokens": None, "cache_creation_input_tokens": None,
                "total_tokens": None, "cost_usd": None, "pricing_source": None,
                "pricing_error": f"{status}; billable usage unknown",
                "metadata": {"phase": "learning", "status": status},
            }
            self.learning_usage_records.append(unknown)
            self.record_usage_event(UsageEvent(**unknown))

        def _propose(self, training_payload):
            body = {
                "systemInstruction": {"parts": [{"text": EXTRACTION_PROMPT}]},
                "contents": [{"role": "user", "parts": [{"text": canonical_json(training_payload)}]}],
                "generationConfig": dict(self.generation_config,
                                         maxOutputTokens=self.proposer_max_output_tokens,
                                         responseJsonSchema=provider_proposal_schema()),
            }
            if self.transport is None:
                self.transport = actor.VertexTransport(*self.transport_config)
            started = time.perf_counter()
            try:
                payload = self.transport.generate(body)
            except Exception as exc:
                seconds = time.perf_counter() - started
                event = {"phase": "learning", "status": "provider_failure",
                         "exception_type": type(exc).__name__, "usage_known": False,
                         "model_requests": 1, "seconds": seconds,
                         "input_tokens": None, "output_tokens": None, "cost_usd": None}
                self.learning_events.append(event)
                self._record_unknown_learning("provider_failure")
                self._audit(dict(type="learning_provider_failure", **event))
                raise
            seconds = time.perf_counter() - started
            try:
                usage = actor.normalize_usage(payload, self.model, self.pricing)
            except Exception as exc:
                self.learning_events.append({
                    "phase": "learning", "status": "usage_validation_failure",
                    "exception_type": type(exc).__name__, "usage_known": False,
                    "model_requests": 1, "seconds": seconds, "raw_usage": payload.get("usageMetadata"),
                    "input_tokens": None, "output_tokens": None, "cost_usd": None,
                })
                self._record_unknown_learning("usage_validation_failure")
                raise
            usage["call_type"] = "learning"
            usage["metadata"] = dict(usage["metadata"], phase="learning", arm="experience")
            self.record_usage_event(UsageEvent(**usage))
            # Base actor usage_records remains acting-only for the checkpoint runner;
            # native consume_usage_events includes BOTH via the public recorder above.
            self.learning_usage_records.append(usage)
            self.learning_events.append(dict(usage, status="completed", model_requests=1,
                                             seconds=seconds, phase="learning"))
            self._audit({"type": "learning_usage", "seconds": seconds, "usage": usage})
            candidates = payload.get("candidates") or []
            diagnostic = None
            details = {"finish_reason": None, "candidate_text_chars": None,
                       "parse_type": "no_candidate", "parse_error": None}
            text = None
            proposal = {"cards": []}
            if not candidates:
                diagnostic = "no_proposal_candidate"
            else:
                try:
                    details["finish_reason"] = candidates[0].get("finishReason")
                    parts = candidates[0].get("content", {}).get("parts", [])
                    text = "".join(part.get("text", "") for part in parts if not part.get("thought"))
                    details["candidate_text_chars"] = len(text)
                    parsed = json.loads(text)
                    if _proposal_shape(parsed):
                        proposal = parsed
                        details["parse_type"] = "valid_json_shape"
                    else:
                        diagnostic = "invalid_proposal_schema"
                        details["parse_type"] = "host_schema_rejection"
                except json.JSONDecodeError as exc:
                    diagnostic = "invalid_proposal_json"
                    details["parse_type"] = type(exc).__name__
                    details["parse_error"] = {"message": exc.msg, "position": exc.pos,
                                              "line": exc.lineno, "column": exc.colno}
                except (AttributeError, TypeError):
                    diagnostic = "invalid_proposal_envelope"
                    details["parse_type"] = "invalid_envelope"
            # This audit is a private run artifact: never commit it or expose trajectory
            # text in public summaries. Preserve malformed bytes without a repair call.
            self._audit({"type": "private_proposal_diagnostic", "diagnostic": diagnostic,
                         **details, "candidate_text": text})
            self._last_proposal_details = details
            if diagnostic is not None:
                self._audit({"type": "proposal_rejected", "diagnostic": diagnostic})
            # No schema repair or selective rerun: one paid extraction call per completed
            # training instance. All billed usage is retained even for malformed output.
            self._last_proposal_diagnostic = diagnostic
            return dict(proposal, usage=dict(usage, model_requests=1))

        def _observe_experience(self, fields):
            started = time.perf_counter()
            try:
                return self._observe_experience_inner(fields)
            finally:
                self.learning_seconds += time.perf_counter() - started

        def _observe_experience_inner(self, fields):
            observation = fields["observation"]
            outcome, values = database_feedback(observation["content"], fields["action"])
            if fields["instance_id"] != self._current_instance:
                raise MemoryContractError("observation does not match current training instance")
            self.memory.record_turn(
                f"turn-{self.turn}", fields["prompt"], fields["action"], observation["content"],
                outcome=outcome, instance_complete=observation["instance_complete"],
                instance_values=values,
            )
            audit = {"ordinary_outcome": outcome, "instance_complete": observation["instance_complete"],
                     "task_outcome_coverage": "database ordinary feedback only"}
            if observation["instance_complete"]:
                self._last_proposal_diagnostic = None
                try:
                    report = self.memory.end_instance(self._propose)
                    record = dict(asdict(report), instance_id=fields["instance_id"],
                                  diagnostic=self._last_proposal_diagnostic,
                                  response_diagnostic=deepcopy(getattr(self, "_last_proposal_details", None)))
                    self.proposal_reports.append(record)
                    audit["proposal"] = record
                finally:
                    self._current_instance = None
                    self._save_memory()
            return {"audit": audit, "usage_events": []}

        def snapshot(self):
            # No actor messages, provider usage, audits or evaluation scratch are learned
            # state. Freeze only the checked JSON memory and matched actor configuration.
            return {"version": 2, "upstream_commit": actor.UPSTREAM_COMMIT,
                    "arm": "experience", "environment_lineage": self.lineage,
                    "model": self.model, "project": self.project, "location": self.location,
                    "generation_config": deepcopy(self.generation_config),
                    "proposer_max_output_tokens": self.proposer_max_output_tokens,
                    "memory": self.memory.snapshot()}

        def restore(self, snapshot, *, frozen=True):
            if (snapshot.get("version") != 2 or snapshot.get("upstream_commit") != actor.UPSTREAM_COMMIT
                    or snapshot.get("arm") != "experience"
                    or snapshot.get("environment_lineage") != self.lineage
                    or snapshot.get("model") != self.model
                    or snapshot.get("project") != self.project
                    or snapshot.get("location") != self.location
                    or snapshot.get("proposer_max_output_tokens") != self.proposer_max_output_tokens
                    or snapshot.get("generation_config") != self.generation_config):
                raise ValueError("experience checkpoint configuration/identity mismatch")
            restored = ExperienceMemory.restore(snapshot["memory"], frozen=frozen)
            if restored.lineage != self.lineage or restored.max_cards != 8 or restored.context_chars != 6000:
                raise ValueError("experience checkpoint memory configuration mismatch")
            self.memory = restored
            self.frozen = frozen
            self.frozen_messages = []
            self.messages = []
            self.last_turn = None
            self._current_instance = None
            self.turn = len(snapshot["memory"]["turns"])
            # Ephemeral actor scratch/audits are not copied to the snapshot.
            self._save_memory()
            self._audit({"type": "restore", "frozen": frozen, "state_sha256": self.fingerprint()})

        def get_learning_usage(self):
            return {"events": deepcopy(self.learning_events), "seconds": self.learning_seconds,
                    "usage_records": deepcopy(self.learning_usage_records),
                    "extraction_requests": len(self.learning_events)}

        def get_run_artifacts(self):
            result = super().get_run_artifacts()
            result.update(arm="experience", learning=self.get_learning_usage(),
                          proposal_reports=deepcopy(self.proposal_reports),
                          experimental_hypothesis="H2 observational task-outcome cards",
                          task_outcome_coverage="database ordinary feedback only")
            return result

    return ExperienceSystem
