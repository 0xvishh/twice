"""Benchmark-only outcome-grounded card hypothesis; not Twice's production core.

Cards are observational candidates, never verified causal procedures. The host supplies
explicit outcomes from ordinary feedback; completion alone supplies no success evidence.
Extraction is an injected, measured callback. No provider or hidden grader is used here.
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict, dataclass, field, replace
import hashlib
import json
import re
from typing import Any, Callable


class MemoryContractError(ValueError):
    pass


@dataclass(frozen=True)
class Turn:
    id: str
    instance_id: str
    ordinal: int
    prompt: str
    action: Any
    observation: str
    outcome: str = "unknown"
    outcome_source: str = "ordinary-feedback"
    instance_complete: bool = False
    instance_values: tuple[str, ...] = ()
    values_classified: bool = False


@dataclass(frozen=True)
class ProcedureStep:
    action_ref: str
    instruction: str


@dataclass(frozen=True)
class Card:
    id: str
    applicability: str
    procedure: tuple[ProcedureStep, ...]
    failure_modes: tuple[str, ...]
    evidence_turns: tuple[str, ...]
    created_through_ordinal: int
    label: str = "observational-candidate"
    retired_by: str | None = None
    contradiction: str | None = None


@dataclass
class ProposalReport:
    accepted_card_ids: list[str] = field(default_factory=list)
    rejected: list[dict[str, str]] = field(default_factory=list)
    usage: dict[str, Any] | None = None
    proposer_calls: int = 0
    model_calls: int | None = 0


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False)


def _tokens(text: str) -> set[str]:
    stop = {"a", "an", "the", "and", "or", "of", "to", "in", "for", "with", "is", "on"}
    return set(re.findall(r"[a-z]{3,}", text.lower())) - stop


def _reusable_text(card: Card) -> str:
    return "\n".join([card.applicability, *(step.instruction for step in card.procedure),
                      *card.failure_modes])


class ExperienceMemory:
    def __init__(self, lineage: str, max_cards: int = 8, context_chars: int = 6000):
        if not isinstance(lineage, str) or not lineage.strip():
            raise MemoryContractError("explicit environment lineage required")
        if not 1 <= max_cards <= 64 or not 128 <= context_chars <= 100_000:
            raise MemoryContractError("invalid card/context cap")
        self.lineage, self.max_cards, self.context_chars = lineage, max_cards, context_chars
        self._turns: list[Turn] = []
        self._instances: list[str] = []
        self._current: str | None = None
        self._cards: list[Card] = []
        self._frozen = False

    @property
    def cards(self) -> tuple[Card, ...]:
        return tuple(self._cards)

    def _writable(self) -> None:
        if self._frozen:
            raise MemoryContractError("frozen memory accepts retrieval only")

    def begin_instance(self, instance_id: str) -> None:
        self._writable()
        if self._current is not None or not instance_id or instance_id in self._instances:
            raise MemoryContractError("instance must be fresh; finish current instance first")
        self._current = instance_id
        self._instances.append(instance_id)

    def record_turn(
        self, turn_id: str, prompt: str, action: Any, observation: str,
        outcome: str = "unknown", instance_complete: bool = False,
        outcome_source: str = "ordinary-feedback", instance_values: tuple[str, ...] | None = None,
    ) -> None:
        self._writable()
        if self._current is None or not turn_id or any(turn.id == turn_id for turn in self._turns):
            raise MemoryContractError("turn requires a current instance and a unique source id")
        if outcome not in {"success", "failure", "unknown"}:
            raise MemoryContractError("outcome must be explicitly success, failure or unknown")
        if outcome_source != "ordinary-feedback":
            raise MemoryContractError("hidden/evaluation outcomes are never training evidence")
        if not isinstance(prompt, str) or not isinstance(observation, str):
            raise MemoryContractError("ordinary prompt and observation must be text")
        if not isinstance(instance_complete, bool):
            raise MemoryContractError("instance_complete must be boolean")
        values_classified = instance_values is not None
        instance_values = instance_values or ()
        if any(not isinstance(value, str) or not value for value in instance_values):
            raise MemoryContractError("instance values must come from ordinary text")
        ordinary = prompt + "\n" + observation + "\n" + canonical_json(action)
        if any(value not in ordinary for value in instance_values):
            raise MemoryContractError("instance value absent from ordinary current experience")
        self._turns.append(Turn(
            id=turn_id, instance_id=self._current, ordinal=len(self._turns), prompt=prompt,
            action=deepcopy(action), observation=observation, outcome=outcome,
            outcome_source=outcome_source, instance_complete=instance_complete,
            instance_values=tuple(instance_values),
            values_classified=values_classified,
        ))

    def end_instance(self, proposer: Callable[[dict[str, Any]], dict[str, Any]] | None = None) -> ProposalReport:
        self._writable()
        if self._current is None:
            raise MemoryContractError("no current training instance")
        current = self._current
        self._current = None
        report = ProposalReport()
        experience = [turn for turn in self._turns if turn.instance_id == current]
        if not experience or not experience[-1].instance_complete:
            self._current = current
            raise MemoryContractError("host must explicitly finish the current instance")
        if proposer is None or not any(turn.outcome != "unknown" for turn in experience):
            return report
        # This copied payload has no next_query, held-out trajectory or grader metadata field.
        # All arms must be fed this SAME ordinary history and extraction/context budget.
        payload = {
            "lineage": self.lineage, "current_instance_id": current,
            "training_turns": [asdict(turn) for turn in self._turns],
            "existing_cards": [asdict(card) for card in self._cards],
            "max_cards": self.max_cards,
            "instructions": (
                "Propose reusable observational procedure candidates, not answers. Return cards "
                "with id, applicability, procedure=[{action_ref,instruction}], failure_modes, "
                "evidence_turns. References must name existing turns in chronological order. "
                "Use named slots instead of the host-declared instance_values; retain observed "
                "stable schema names and procedure constants where needed. "
                "No hidden tests, future tasks, causal verification or success inferred from completion."
            ),
        }
        proposed = proposer(deepcopy(payload))
        report.proposer_calls = 1
        report.model_calls = None
        if not isinstance(proposed, dict) or not isinstance(proposed.get("cards"), list):
            raise MemoryContractError("proposer must return cards list and measured usage")
        usage = proposed.get("usage")
        if usage is not None and not isinstance(usage, dict):
            raise MemoryContractError("usage must preserve provider measurements or be unknown")
        report.usage = deepcopy(usage)
        if usage is not None and "model_requests" in usage:
            count = usage["model_requests"]
            if not isinstance(count, int) or isinstance(count, bool) or count < 0:
                raise MemoryContractError("measured model_requests must be a nonnegative integer")
            report.model_calls = count
        if len(proposed["cards"]) > self.max_cards:
            raise MemoryContractError("proposal exceeds fixed card budget")
        for candidate in proposed["cards"]:
            card_id = str(candidate.get("id", "unknown")) if isinstance(candidate, dict) else "unknown"
            try:
                card = self._validate_card(candidate)
                if len(self._cards) >= self.max_cards:
                    raise MemoryContractError("stored card cap reached; no silent replacement")
                self._cards.append(card)
                report.accepted_card_ids.append(card.id)
            except (MemoryContractError, TypeError, KeyError) as exc:
                report.rejected.append({"card_id": card_id, "reason": str(exc)})
        return report

    def _validate_card(self, data: Any, created_through_ordinal: int | None = None) -> Card:
        if not isinstance(data, dict) or set(data) != {
            "id", "applicability", "procedure", "failure_modes", "evidence_turns",
        }:
            raise MemoryContractError("card fields must match declared observational schema")
        if not isinstance(data["id"], str) or not re.fullmatch(r"[\w.-]{1,128}", data["id"]):
            raise MemoryContractError("invalid card id")
        if any(card.id == data["id"] for card in self._cards):
            raise MemoryContractError("duplicate card id")
        if not isinstance(data["applicability"], str) or not data["applicability"].strip():
            raise MemoryContractError("observable applicability text required")
        evidence, procedure, modes = data["evidence_turns"], data["procedure"], data["failure_modes"]
        if not isinstance(evidence, list) or not evidence or len(set(evidence)) != len(evidence):
            raise MemoryContractError("unique evidence source ids required")
        turns = {turn.id: turn for turn in self._turns}
        cutoff = len(self._turns) - 1 if created_through_ordinal is None else created_through_ordinal
        if type(cutoff) is not int or not 0 <= cutoff < len(self._turns):
            raise MemoryContractError("invalid card creation chronology")
        if any(not isinstance(ref, str) or ref not in turns for ref in evidence):
            raise MemoryContractError("missing evidence turn; future references forbidden")
        if any(turns[ref].ordinal > cutoff for ref in evidence):
            raise MemoryContractError("card source occurs after creation")
        if not any(turns[ref].outcome != "unknown" for ref in evidence):
            raise MemoryContractError("explicit observed outcome required; completion is insufficient")
        if not isinstance(procedure, list) or not 1 <= len(procedure) <= 12:
            raise MemoryContractError("one to twelve ordered action steps required")
        steps = []
        for step in procedure:
            if not isinstance(step, dict) or set(step) != {"action_ref", "instruction"}:
                raise MemoryContractError("step must name action_ref and generic instruction")
            if step["action_ref"] not in evidence or not isinstance(step["instruction"], str) or not step["instruction"].strip():
                raise MemoryContractError("step must reference its observed evidence action")
            steps.append(ProcedureStep(step["action_ref"], step["instruction"]))
        order = [turns[step.action_ref].ordinal for step in steps]
        if order != sorted(set(order)):
            raise MemoryContractError("action references must preserve strict observed order")
        if not isinstance(modes, list) or any(not isinstance(mode, str) for mode in modes):
            raise MemoryContractError("failure_modes must be text list")
        card = Card(data["id"], data["applicability"], tuple(steps), tuple(modes), tuple(evidence), cutoff)
        text = _reusable_text(card)
        if len(text) > 2000:
            raise MemoryContractError("card text exceeds fixed reusable body cap")
        # The host classifies ordinary instance literals explicitly. Blanket number/string
        # bans would remove reusable SQL/schema/units knowledge. Unclassified values fail
        # closed; even classified cards remain observational, not proven generalizations.
        for ref in evidence:
            turn = turns[ref]
            if not turn.values_classified:
                raise MemoryContractError("instance values not classified by host; candidate uncertain")
        # The callback sees past history too: values from an unreferenced past answer must
        # not escape the guard merely by omitting that source id from the proposed card.
        literals = {value for turn in self._turns if turn.ordinal <= cutoff for value in turn.instance_values}
        for literal in literals:
            if re.search(r"(?<!\w)" + re.escape(literal) + r"(?!\w)", text, re.IGNORECASE):
                raise MemoryContractError("instance-specific action/answer literal in reusable card")
        return card

    def refute(self, card_id: str, observation_turn: str, contradiction_quote: str) -> None:
        """Host-declared ordinary contradiction; never a causal verification claim."""
        self._writable()
        turn = next((turn for turn in self._turns if turn.id == observation_turn), None)
        if turn is None or turn.outcome != "failure" or turn.outcome_source != "ordinary-feedback":
            raise MemoryContractError("refutation requires a known ordinary-feedback failure")
        if not contradiction_quote or contradiction_quote not in turn.observation:
            raise MemoryContractError("contradiction must quote actual ordinary feedback")
        for index, card in enumerate(self._cards):
            if card.id == card_id:
                if observation_turn in card.evidence_turns:
                    raise MemoryContractError("refutation must use later contradictory experience")
                evidence_ordinals = [item.ordinal for item in self._turns if item.id in card.evidence_turns]
                if turn.ordinal <= max(evidence_ordinals):
                    raise MemoryContractError("refutation must follow supporting evidence")
                self._cards[index] = replace(card, retired_by=observation_turn, contradiction=contradiction_quote)
                return
        raise MemoryContractError("unknown card id")

    def context(self, prompt: str) -> str:
        """Prompt lexical retrieval; read-only even in frozen evaluation."""
        tokens = _tokens(prompt)
        candidates = sorted(
            ((len(tokens & _tokens(card.applicability)), card.id, card)
             for card in self._cards if card.retired_by is None),
            key=lambda item: (-item[0], item[1]),
        )
        rendered = []
        for score, _, card in candidates:
            if score == 0:
                continue
            body = "\n".join([
                f"[observational candidate {card.id}] Applies when: {card.applicability}",
                *(f"- {step.instruction}" for step in card.procedure),
                *(f"Caution: {mode}" for mode in card.failure_modes),
            ])
            if len("\n\n".join([*rendered, body])) <= self.context_chars:
                rendered.append(body)
        return "\n\n".join(rendered)

    def snapshot(self) -> dict[str, Any]:
        if self._current is not None:
            raise MemoryContractError("snapshot only at completed instance boundaries")
        return deepcopy({
            "schema_version": 1, "lineage": self.lineage, "max_cards": self.max_cards,
            "context_chars": self.context_chars, "instances": self._instances,
            "turns": [asdict(turn) for turn in self._turns],
            "cards": [asdict(card) for card in self._cards],
        })

    def fingerprint(self) -> str:
        return hashlib.sha256(canonical_json(self.snapshot()).encode()).hexdigest()

    @classmethod
    def restore(cls, snapshot: dict[str, Any], frozen: bool = True) -> "ExperienceMemory":
        state = deepcopy(snapshot)
        if state.get("schema_version") != 1:
            raise MemoryContractError("unsupported snapshot schema")
        memory = cls(state["lineage"], state["max_cards"], state["context_chars"])
        memory._instances = list(state["instances"])
        if len(set(memory._instances)) != len(memory._instances):
            raise MemoryContractError("duplicate snapshot instances")
        for index, raw in enumerate(state["turns"]):
            raw["instance_values"] = tuple(raw["instance_values"])
            turn = Turn(**raw)
            if turn.ordinal != index or turn.instance_id not in memory._instances:
                raise MemoryContractError("invalid snapshot source chronology")
            if turn.id in {prior.id for prior in memory._turns} or turn.outcome not in {"success", "failure", "unknown"} or turn.outcome_source != "ordinary-feedback":
                raise MemoryContractError("invalid snapshot observation provenance")
            memory._turns.append(turn)
        for raw in state["cards"]:
            proposed = {key: raw[key] for key in ("id", "applicability", "procedure", "failure_modes", "evidence_turns")}
            proposed["failure_modes"] = list(proposed["failure_modes"])
            proposed["evidence_turns"] = list(proposed["evidence_turns"])
            proposed["procedure"] = list(proposed["procedure"])
            card = memory._validate_card(proposed, raw["created_through_ordinal"])
            memory._cards.append(card)
            if raw["retired_by"] is not None:
                memory.refute(card.id, raw["retired_by"], raw["contradiction"])
            if raw["label"] != "observational-candidate":
                raise MemoryContractError("snapshot must not promote observational cards")
        if len(memory._cards) > memory.max_cards:
            raise MemoryContractError("snapshot exceeds fixed card cap")
        memory._frozen = frozen
        return memory
