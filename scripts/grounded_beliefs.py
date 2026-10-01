"""Experimental evidence-indexed beliefs; no enforcement or success inference.

Unknown-outcome episodes are useful evidence. A quote verifies a source reference,
not the truth of a model's interpretation. All synthesized entries remain hypotheses.
This module is separate from the frozen H2/v2 study and makes no model calls.
"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json
import math
import re


class BeliefContractError(ValueError):
    pass


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False)


def terms(text):
    return set(re.findall(r"[a-z][a-z0-9_.-]*|\d+(?:\.\d+)?", text.lower())) - {
        "the", "a", "an", "and", "or", "of", "to", "in", "for", "with", "is", "on"}


KINDS = {"world_model", "procedure", "strategy", "caution"}
ENTRY_FIELDS = {"operation", "id", "kind", "applicability", "text", "evidence", "steps"}


class GroundedBeliefs:
    """Bounded working beliefs plus an immutable revision/evidence archive.

    Caps bound proposals and injected context, not the total provenance archive.
    Retirement/update is model-proposed, never a causally verified refutation.
    """
    def __init__(self, lineage, max_entries=24, context_chars=6000, max_updates=8):
        if not isinstance(lineage, str) or not lineage.strip():
            raise BeliefContractError("explicit environment lineage required")
        if (type(max_entries) is not int or not 1 <= max_entries <= 64
                or type(context_chars) is not int or not 256 <= context_chars <= 100000
                or type(max_updates) is not int or not 1 <= max_updates <= 24):
            raise BeliefContractError("invalid fixed memory budget")
        self.config = {"lineage": lineage, "max_entries": max_entries,
                       "context_chars": context_chars, "max_updates": max_updates}
        self.turns, self.entries, self.revisions, self.instances = [], {}, [], []
        self.current = None
        self.frozen = False

    def writable(self):
        if self.frozen:
            raise BeliefContractError("frozen beliefs permit retrieval only")

    def begin(self, instance_id):
        self.writable()
        if (not isinstance(instance_id, str) or not instance_id
                or self.current is not None or instance_id in self.instances):
            raise BeliefContractError("unique complete episodes required")
        self.current = instance_id
        self.instances.append(instance_id)

    def observe(self, turn_id, prompt, action, observation, *, complete=False):
        self.writable()
        if (self.current is None or not isinstance(turn_id, str) or not turn_id
                or any(t["id"] == turn_id for t in self.turns)
                or not isinstance(prompt, str) or not isinstance(observation, str)
                or type(complete) is not bool):
            raise BeliefContractError("current episode and unique ordinary text source required")
        # JSON-only action data; arbitrary objects cannot smuggle hidden host fields.
        action = json.loads(canonical(action))
        self.turns.append({"id": turn_id, "instance_id": self.current,
                           "ordinal": len(self.turns), "prompt": prompt,
                           "action": action, "observation": observation,
                           "complete": complete})

    def payload(self):
        if self.current is None or not self.turns or not self.turns[-1]["complete"]:
            raise BeliefContractError("proposal requires ordinary episode completion")
        return deepcopy({"current_instance_id": self.current,
            "current_turns": [dict(t, action_source_text=canonical(t["action"]))
                              for t in self.turns if t["instance_id"] == self.current],
            "active_beliefs": [e for e in self.entries.values() if e["state"] == "active"],
            "budget": self.config})

    def _entry(self, proposal):
        if not isinstance(proposal, dict) or set(proposal) != ENTRY_FIELDS:
            raise BeliefContractError("exact belief update schema required")
        p = deepcopy(proposal)
        if p["operation"] not in {"upsert", "retire"}:
            raise BeliefContractError("only explicit upsert/retire operations")
        if not isinstance(p["id"], str) or not re.fullmatch(r"[\w.-]{1,128}", p["id"]):
            raise BeliefContractError("stable valid belief identity required")
        if p["kind"] not in KINDS:
            raise BeliefContractError("unknown belief kind")
        for key in ("applicability", "text"):
            if not isinstance(p[key], str) or not p[key].strip():
                raise BeliefContractError("explicit applicability and interpretation required")
        if not isinstance(p["evidence"], list) or not 1 <= len(p["evidence"]) <= 12:
            raise BeliefContractError("one to twelve ordinary source references required")
        turns = {t["id"]: t for t in self.turns}
        current_cited, cited = False, set()
        for ref in p["evidence"]:
            if not isinstance(ref, dict) or set(ref) != {"turn_id", "field", "quote"}:
                raise BeliefContractError("evidence requires exact source/field/quote")
            turn = turns.get(ref["turn_id"])
            if turn is None or ref["field"] not in {"prompt", "action", "observation"}:
                raise BeliefContractError("unknown/future source or privileged evidence field")
            text = canonical(turn["action"]) if ref["field"] == "action" else turn[ref["field"]]
            quote = ref["quote"]
            if not isinstance(quote, str) or not 3 <= len(quote) <= 1000 or quote not in text:
                raise BeliefContractError("source quote absent or outside fixed budget")
            cited.add(ref["turn_id"])
            current_cited |= turn["instance_id"] == self.current
        if not current_cited:
            raise BeliefContractError("updates require evidence from the current episode")
        if not isinstance(p["steps"], list) or len(p["steps"]) > 12:
            raise BeliefContractError("bounded observed steps required")
        if p["kind"] == "procedure" and not p["steps"]:
            raise BeliefContractError("a procedure requires executed step references")
        order = []
        for step in p["steps"]:
            if (not isinstance(step, dict) or set(step) != {"action_ref", "instruction"}
                    or step["action_ref"] not in cited
                    or not isinstance(step["instruction"], str) or not step["instruction"].strip()):
                raise BeliefContractError("steps require cited executed actions and instructions")
            order.append(turns[step["action_ref"]]["ordinal"])
        if order != sorted(set(order)):
            raise BeliefContractError("executed steps must preserve strict observed order")
        if len(p["applicability"] + p["text"] + canonical(p["steps"])) > 2000:
            raise BeliefContractError("belief interpretation exceeds fixed body budget")
        prior = self.entries.get(p["id"])
        if p["operation"] == "retire" and (prior is None or prior["state"] != "active"):
            raise BeliefContractError("retirement requires an active existing belief")
        if prior and prior["kind"] != p["kind"]:
            raise BeliefContractError("belief kind cannot silently change")
        if p["operation"] == "upsert" and (prior is None or prior["state"] != "active"):
            if sum(e["state"] == "active" for e in self.entries.values()) >= self.config["max_entries"]:
                raise BeliefContractError("active budget full; retire explicitly, never evict silently")
        return p

    def finish(self, proposal):
        """Validate each proposed change; rejected changes leave prior knowledge intact."""
        self.writable()
        self.payload()
        if (not isinstance(proposal, dict) or set(proposal) != {"updates"}
                or not isinstance(proposal["updates"], list)
                or len(proposal["updates"]) > self.config["max_updates"]):
            raise BeliefContractError("fixed complete proposal contract required")
        report = {"accepted": [], "rejected": []}
        seen = set()
        for raw in proposal["updates"]:
            try:
                p = self._entry(raw)
                if p["id"] in seen:
                    raise BeliefContractError("one proposed operation per identity per episode")
                seen.add(p["id"])
                revision = len(self.revisions)
                entry = dict(p, state="active" if p["operation"] == "upsert" else "retired",
                    label="source-linked-hypothesis", revision=revision,
                    created_through_ordinal=len(self.turns) - 1,
                    supersedes_revision=self.entries.get(p["id"], {}).get("revision"))
                self.revisions.append(deepcopy(entry))
                self.entries[p["id"]] = entry
                report["accepted"].append({"id": p["id"], "operation": p["operation"]})
            except (BeliefContractError, TypeError, KeyError) as exc:
                report["rejected"].append({"reason": str(exc)})
        self.current = None
        return report

    def retrieve(self, prompt):
        if not isinstance(prompt, str):
            raise BeliefContractError("current query must be ordinary text")
        active = [e for e in self.entries.values() if e["state"] == "active"]
        query = terms(prompt)
        termsets = {e["id"]: terms(e["applicability"] + " " + e["text"]) for e in active}
        def score(entry):
            return sum(math.log(1 + len(active) / (1 + sum(t in ts for ts in termsets.values())))
                       for t in query & termsets[entry["id"]])
        ranked = sorted(active, key=lambda e: (-score(e), -e["revision"], e["id"]))
        lines, delivered = [], []
        header = ("Experience hypotheses from ordinary observations. Source linkage does not "
                  "verify interpretation, success or causality. Check current applicability.")
        used = len(header)
        for entry in ranked:
            if score(entry) <= 0:
                continue
            line = f"[{entry['kind']} {entry['id']} r{entry['revision']}] When: {entry['applicability']}\n{entry['text']}"
            if entry["steps"]:
                line += "\nObserved procedure: " + " -> ".join(s["instruction"] for s in entry["steps"])
            if used + len(line) + 2 > self.config["context_chars"]:
                continue
            lines.append(line)
            delivered.append(entry["id"])
            used += len(line) + 2
        return {"context": header + "\n\n" + "\n\n".join(lines) if lines else "",
                "delivered_ids": delivered}

    def snapshot(self):
        if self.current is not None:
            raise BeliefContractError("snapshot requires a finished episode")
        return deepcopy({"version": 1, "config": self.config, "turns": self.turns,
                         "entries": self.entries, "revisions": self.revisions,
                         "instances": self.instances})

    def fingerprint(self):
        return hashlib.sha256(canonical(self.snapshot()).encode()).hexdigest()

    def restore(self, state, *, frozen=True):
        state = deepcopy(state)
        if (set(state) != {"version", "config", "turns", "entries", "revisions", "instances"}
                or state["version"] != 1 or state["config"] != self.config):
            raise BeliefContractError("checkpoint configuration/version mismatch")
        # Revalidate the archive chronologically rather than trusting its labels or
        # allowing a future turn to retroactively ground an earlier interpretation.
        replay = GroundedBeliefs(**self.config)
        revisions = {}
        for revision in state["revisions"]:
            revisions.setdefault(revision["created_through_ordinal"], []).append(revision)
        for turn in state["turns"]:
            if replay.current is None:
                replay.begin(turn["instance_id"])
            replay.observe(turn["id"], turn["prompt"], turn["action"], turn["observation"], complete=turn["complete"])
            if turn["complete"]:
                proposed = [{k: revision[k] for k in ENTRY_FIELDS}
                            for revision in revisions.get(turn["ordinal"], [])]
                result = replay.finish({"updates": proposed})
                if result["rejected"]:
                    raise BeliefContractError("checkpoint contains invalid historical revisions")
        if replay.snapshot() != state:
            raise BeliefContractError("checkpoint archive/active state/chronology disagreement")
        self.turns, self.entries, self.revisions, self.instances = (
            state["turns"], state["entries"], state["revisions"], state["instances"])
        self.current, self.frozen = None, frozen
