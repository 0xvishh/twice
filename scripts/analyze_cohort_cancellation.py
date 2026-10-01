"""Read-only aggregate of an externally cancelled, frozen cohort prefix.

Cancellation is an external control receipt, never a runner failure/completion.
The existing analyzer's terminal contract is adapted only in memory for prefix
validation. No task content, captures, checkpoint bytes or action bodies export.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path

try:
    from .analyze_cohort_transactions import COUNT_FIELDS, digest, expected_tag, summarize
except ImportError:
    from analyze_cohort_transactions import COUNT_FIELDS, digest, expected_tag, summarize


def byte_hash(raw):
    return hashlib.sha256(raw).hexdigest()


def within(root, name):
    path = (root/name).resolve()
    if not path.is_relative_to(root) or path == root:
        raise ValueError("preserved relative input path required")
    return path


def attempt_event(receipt, model):
    if receipt.get("actual_send_started") is not True:
        raise ValueError("only durably finalized actual sends enter the additive ledger")
    normalized = receipt.get("normalized_usage") or {}
    event = {name: normalized.get(name) for name in
             ("input_tokens", "output_tokens", "total_tokens", "reasoning_tokens",
              "cached_input_tokens", "cache_creation_input_tokens", "cost_usd")}
    event.update(call_type="completion", model=model, provider="vertex_ai")
    metadata = dict(normalized.get("operation_metadata") or {})
    metadata.update(transport_attempt_id=receipt["id"], phase="acting",
                    http_status=receipt.get("http_status"),
                    raw_usage_counts=receipt.get("raw_usage_counts") or {},
                    accounting_scope="finalized interrupted frozen actor send")
    event["metadata"] = metadata
    unknown_failed_absence(event)
    return event


def unknown_failed_absence(event):
    """Default zeros cannot measure quantities on a failed response without usage."""
    meta = event.get("metadata") or {}
    if (event.get("call_type") == "completion" and "http_status" in meta and meta.get("http_status") != 200
            and not meta.get("raw_usage_counts")):
        for field in ("input_tokens", "output_tokens", "total_tokens", "reasoning_tokens",
                      "cached_input_tokens", "cache_creation_input_tokens", "cost_usd"):
            event[field] = None
        meta["failed_usage_absence_kept_unknown"] = True
        return True
    return False


def summarize_cancelled(plan, records, cancellation, checkpoints, attempts):
    """Validate a frozen-only cancelled prefix without claiming a runner terminal.

    This deliberately excludes interrupted training: its state/grade needs a
    different reviewed cancellation policy. The unresolved captured invocation
    adds no assumed wire send or token quantity.
    """
    if (cancellation.get("kind") != "twice-external-user-cancellation-v1"
            or cancellation.get("status") != "cancelled_by_user"
            or cancellation.get("producer") != "root external controller, not cohort runner"
            or cancellation.get("signal") != "SIGINT"
            or cancellation.get("observed_exit_code") != 130
            or cancellation.get("canonical_plan_sha256") != plan.get("plan_sha256")):
        raise ValueError("explicit externally produced user cancellation required")
    if (cancellation.get("completed_record_prefix_count") != len(records)
            or cancellation.get("completed_trial_tags") != [r["trial"] for r in records]
            or any(r["phase"] != "eval" or r["exposures"] != 0 for r in records)):
        raise ValueError("exact frozen cold-start recorded prefix required")
    number = len(records)
    if number >= len(plan["expected_trials"]):
        raise ValueError("cancellation requires an unrecorded active assignment")
    spec = plan["expected_trials"][number]
    active = expected_tag(number, spec)
    if (cancellation.get("active_unrecorded_trial") != active or spec["phase"] != "eval"
            or spec["exposures"] != 0 or cancellation.get("active_trial_native_grade") is not None
            or cancellation.get("active_trace_instance_outcomes_count") != 0
            or cancellation.get("new_native_learning_trials") != 0):
        raise ValueError("ungraded interrupted frozen cold-start assignment required")
    requests = cancellation.get("active_captured_request_count")
    responses = cancellation.get("active_captured_response_count")
    if (type(requests) is not int or type(responses) is not int or not 0 <= responses <= requests
            or cancellation.get("unresolved_captured_invocations") != requests-responses
            or requests-responses != 1
            or len(attempts) != cancellation.get("active_known_finished_generation_attempts")
            or len({a["id"] for a in attempts}) != len(attempts)
            or sum(a.get("http_status") == 200 for a in attempts) != responses):
        raise ValueError("finished sends and unresolved capture counts contradict cancellation")
    events = [attempt_event(a, plan["configuration"]["model"]) for a in attempts]
    # This is a quantity-unknown invocation remainder, NOT an actual-send row.
    events.append({"call_type": "memory_operation", "model": plan["configuration"]["model"],
        "provider": "vertex_ai", "input_tokens": None, "output_tokens": None, "cost_usd": None,
        "metadata": {"phase": "acting", "model_requests": None,
            "accounting_remainder_unknown": True,
            "scope": "external cancellation; captured invocation has no durable send/usage receipt"}})
    validation_view = {"status": "failed", "plan_sha256": plan["plan_sha256"],
        "trial": active, "completed_trials": number, "checkpoint_counts": checkpoints,
        "learning_counts": {arm: dict.fromkeys(COUNT_FIELDS, 0) for arm in plan["arms"]},
        "usage": {"active_unrecorded_trial": {"acting": events, "retrieval": [], "learning": []}}}
    analysis_records = copy.deepcopy(records)
    adjustments = 0
    for row in analysis_records:
        for collection in row["usage_events"].values():
            for event in collection:
                adjustments += int(unknown_failed_absence(event))
    adjustments += sum(bool(e.get("metadata", {}).get("failed_usage_absence_kept_unknown")) for e in events)
    result = summarize(plan, analysis_records, failure=validation_view)
    if any(p["mean_native_information_gain_bits"] is not None for p in result["panels"]):
        raise ValueError("cancelled incomplete panels cannot yield complete native means")
    expected_unattempted = len(plan["expected_trials"])-number-1
    if cancellation.get("planned_unattempted_trials") != expected_unattempted:
        raise ValueError("unattempted schedule count differs")
    result.update(kind="twice-cohort-user-cancelled-safe-aggregate-v1",
        status="cancelled_by_user", runner_terminal_receipt_generated=False,
        validation_adapter={"kind": "in_memory_terminal_contract_adapter_only",
            "scope": "uses failure-shaped fields solely to validate preserved prefix; no failure file or runner failure claim"},
        cancellation={"producer": cancellation["producer"], "signal": cancellation["signal"],
            "observed_exit_code": cancellation["observed_exit_code"], "active_unrecorded_trial": active,
            "active_native_grade": None, "unresolved_captured_invocations": requests-responses,
            "unresolved_actual_wire_send_started": None,
            "unresolved_billable_usage": None},
        completed_cold_start_observations=[{k: r[k] for k in
            ("trial", "arm", "exposures", "status", "native_reward", "success",
             "state_before_sha256", "state_after_sha256")} for r in records],
        evidence_scope="three or fewer preserved cold-start observations; no learning curve, ranking, transfer or behavior effect",
        grade_scope="completed prefix preserves native grades; interrupted frozen assignment has no native outcome",
        exposure_scope="no training was assigned or completed before user cancellation")
    result["usage_absence_normalization"] = {
        "failed_response_events": adjustments,
        "scope": "analytical copy only: failed responses with no raw provider usage retain unknown quantities rather than normalizer default zero; original rows/receipts untouched"}
    result["costs"]["all_in_rate_estimate_usd"] = None
    result["costs"]["unresolved_cancelled_invocations"] = requests-responses
    result["costs"]["unknown_remainder_scope"] = "generic analyzer unknown-memory-operation counter includes a cancellation invocation remainder; this does not imply native extraction or an extra proven send"
    return result


def load_cancelled(study):
    root = Path(study).resolve()
    if any((root/name).exists() for name in ("failure.json", "completion.json")):
        raise ValueError("distinct external cancellation only; do not overwrite runner terminal status")
    inputs = {}

    def read(name):
        path = within(root, name)
        raw = path.read_bytes()
        inputs[name] = raw
        return raw

    raw_cancel = read("cancellation-receipt.json")
    cancellation = json.loads(raw_cancel)
    for name, expected in {**cancellation["preserved_core_byte_hashes"],
                           **cancellation["active_preserved_file_hashes"]}.items():
        if byte_hash(read(name)) != expected:
            raise ValueError("externally sealed original input changed")
    plan = json.loads(inputs["manifest.json"])
    if byte_hash(inputs["manifest.json"]) != cancellation["manifest_byte_sha256"]:
        raise ValueError("manifest byte provenance differs")
    records = [json.loads(line) for line in inputs["records.jsonl"].splitlines()]
    checkpoints = json.loads(inputs["checkpoint-counts.json"])
    for row in records:
        data = json.loads(read(row["trial"]+".json"))
        traced = data["instance_outcomes"]
        if (digest(data) != row["trace_sha256"] or len(traced) != 1
                or set(traced[0])-set(row["native_outcome"]) != {"cost_usd", "latency_seconds"}
                or any(traced[0].get(k) != value for k, value in row["native_outcome"].items())
                or row["native_outcome"]["reward"] != row["native_reward"]
                or row["native_outcome"]["success"] != row["success"]):
            raise ValueError("completed trace or native outcome provenance differs")
        state = json.loads(read(f"checkpoint-{row['arm']}-k0.json"))
        if digest(state) != row["checkpoint_state_sha256"]:
            raise ValueError("checkpoint content differs")
        if row["arm"].startswith("mem0_"):
            identity = {k: value for k, value in state.items() if k not in {"version", "memory"}}
            fingerprint = digest({"identity": identity, "memory": state["memory"]["fingerprint"]})
        else:
            fingerprint = digest(state)
        if fingerprint != row["state_before_sha256"] or fingerprint != row["state_after_sha256"]:
            raise ValueError("cold checkpoint logical fingerprint differs")
        audit = json.loads(read(row["provider_invocation_audit"]))
        sends = [a for invocation in audit["invocations"] for a in invocation["attempts"]
                 if a["actual_send_started"]]
        ids = {a["id"] for a in sends}
        events = row["usage_events"]["acting"]
        if (len(sends) != row["actor_actual_generation_sends"]
                or ids != {(e.get("metadata") or {}).get("transport_attempt_id") for e in events}):
            raise ValueError("completed actor additive ledger differs from actual send audit")
        if row["arm"].startswith("mem0_"):
            journals = sorted(within(root, "frozen/"+row["trial"]).glob("*.resilient-attempts.jsonl"))
            sdk_sends = [a for path in journals for line in read(str(path.relative_to(root))).splitlines()
                         if (a := json.loads(line)).get("type") == "provider_attempt"]
            sdk_events = row["usage_events"]["retrieval"]+row["usage_events"]["learning"]
            if (len({a["id"] for a in sdk_sends}) != len(sdk_sends)
                    or any(a["actual_send_started"] is not True for a in sdk_sends)
                    or {a["id"] for a in sdk_sends} != {(e.get("metadata") or {}).get("attempt_id") for e in sdk_events}):
                raise ValueError("completed native SDK additive ledger differs")
    active = cancellation["active_unrecorded_trial"]
    data = json.loads(inputs[active+".json"])
    if len(data["instance_outcomes"]) != cancellation["active_trace_instance_outcomes_count"]:
        raise ValueError("active trace outcome count differs")
    directory = within(root, "frozen/"+active+"/captures")
    captured = {"request": sorted(directory.glob("request-*.json")),
                "response": sorted(directory.glob("response-*.json"))}
    for kind, paths in captured.items():
        if len(paths) != cancellation[f"active_captured_{kind}_count"]:
            raise ValueError("active capture count changed")
        if any(str(p.relative_to(root)) not in cancellation["active_preserved_file_hashes"] for p in paths):
            raise ValueError("unsealed active capture file")
    requests = [json.loads(inputs[str(p.relative_to(root))]) for p in captured["request"]]
    if any(r["kind"] != "acting" for r in requests):
        raise ValueError("interrupted frozen capture has non-actor operation")
    attempts = [json.loads(line) for line in inputs[f"frozen/{active}/actor-attempts.jsonl"].splitlines()]
    request_hashes = {r["request_body_sha256"] for r in requests}
    if any(a["payload_sha256"] not in request_hashes for a in attempts):
        raise ValueError("finished interrupted send not bound to captured request")
    result = summarize_cancelled(plan, records, cancellation, checkpoints, attempts)
    required_sources = set(plan["provider_runtime_registration"]["source_files"])
    checked_sources = {}
    for item in plan["source_archive"]:
        if item["path"] in required_sources:
            archived = within(root, item["archive"])
            if byte_hash(archived.read_bytes()) != item["sha256"] or byte_hash(Path(item["path"]).read_bytes()) != item["sha256"]:
                raise ValueError("frozen runner/projection changed")
            checked_sources[item["path"]] = item["sha256"]
    if checked_sources.keys() != required_sources:
        raise ValueError("explicit frozen runtime source archive incomplete")
    if any(within(root, name).read_bytes() != raw for name, raw in inputs.items()):
        raise ValueError("preserved cancellation inputs changed during audit")
    result["input_byte_hashes"] = {name: byte_hash(raw) for name, raw in inputs.items()}
    result["cancellation_receipt_sha256"] = byte_hash(raw_cancel)
    result["analyzer_source_sha256"] = byte_hash(Path(__file__).read_bytes())
    result["verified_runtime_source_hashes"] = checked_sources
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("study", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if args.output.exists() or args.output.resolve().is_relative_to(args.study.resolve()):
        raise ValueError("new aggregate outside preserved study required")
    result = load_cancelled(args.study)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as stream:
        stream.write(json.dumps(result, indent=2, allow_nan=False)+"\n")
    print(json.dumps({"output": str(args.output), "status": result["status"], "coverage": result["coverage"]}))


if __name__ == "__main__":
    main()
