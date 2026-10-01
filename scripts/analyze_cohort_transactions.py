"""Terminal, safe accounting for the separately registered transaction study.

Assigned opportunities, native grades and committed learner updates are distinct.
No patient data, action bodies, prompts, checkpoints or provider payloads are read.
Historical collect_costs is reused unchanged for actual-send accounting only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import statistics

try:
    from .analyze_cohort import collect_costs, digest, expected_tag, finite
except ImportError:  # Standalone CLI: the scripts directory is on sys.path.
    from analyze_cohort import collect_costs, digest, expected_tag, finite


COUNT_FIELDS = ("assigned_learning_opportunities", "task_completed_learning_exposures",
                "committed_learning_exposures")
STATUSES = {"ok", "task_failed", "actor_contract_failure", "learner_contract_failure"}


def state_hash(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise ValueError("exact state SHA-256 required")
    return value


def counts(value):
    result = {field: value.get(field) for field in COUNT_FIELDS}
    if any(type(n) is not int or n < 0 for n in result.values()):
        raise ValueError("exposure counts must be nonnegative integers, not booleans")
    assigned, task_completed, committed = result.values()
    if not 0 <= committed <= task_completed <= assigned:
        raise ValueError("committed <= task-completed <= assigned exposures required")
    return result


def _usage(value):
    if (not isinstance(value, dict) or set(value) != {"acting", "retrieval", "learning"}
            or any(not isinstance(rows, list) for rows in value.values())):
        raise ValueError("separate acting/retrieval/learning event collections required")
    for rows in value.values():
        for event in rows:
            if (not isinstance(event, dict) or event.get("call_type") not in
                    {"completion", "embedding", "memory_operation"}
                    or event.get("metadata") is not None and not isinstance(event["metadata"], dict)):
                raise ValueError("recognized provider-send or unknown-memory-operation usage required")
            for field in ("input_tokens", "output_tokens", "total_tokens", "reasoning_tokens", "cached_input_tokens"):
                n = event.get(field)
                if n is not None and (type(n) is not int or n < 0):
                    raise ValueError("measured token counts must be integer or explicitly unknown")


def validate_grade(record):
    if not {"status", "task_status", "native_reward", "reward", "success"} <= record.keys():
        raise ValueError("explicit native grade fields required even when unknown")
    status, task_status = record.get("status"), record.get("task_status")
    if status not in STATUSES or task_status not in {"completed", "failed"}:
        raise ValueError("registered classified task/learner status required")
    if task_status == "completed":
        if (not finite(record.get("native_reward")) or type(record.get("success")) is not bool
                or record.get("reward") != record["native_reward"]
                or not finite(record.get("reward"))):
            raise ValueError("completed native grade must have finite matching reward and bool success")
        if status == "actor_contract_failure" or (status == "ok" and not record["success"]
                or status == "task_failed" and record["success"]):
            raise ValueError("native status contradicts the observed grade")
    elif (status != "actor_contract_failure" or any(record.get(k) is not None
            for k in ("native_reward", "reward", "success"))):
        raise ValueError("actor contract failure must retain null native grade, not a zero")
    if status == "learner_contract_failure" and record.get("phase") != "learn":
        raise ValueError("frozen evaluation cannot have a writer contract failure")


def _checkpoint_table(plan, receipt):
    table = receipt.get("checkpoint_counts")
    if not isinstance(table, dict) or set(table) - set(plan["arms"]):
        raise ValueError("terminal receipt requires checkpoint exposure/state evidence")
    result = {}
    for arm, checkpoints in table.items():
        if not isinstance(checkpoints, dict):
            raise ValueError("checkpoint counts must be keyed by decimal assigned opportunity")
        result[arm] = {}
        for key, entry in checkpoints.items():
            if (not isinstance(key, str) or not re.fullmatch(r"0|[1-9][0-9]*", key)
                    or int(key) not in plan["checkpoints"] or not isinstance(entry, dict)):
                raise ValueError("unregistered checkpoint identity")
            c = counts(entry)
            if c[COUNT_FIELDS[0]] != int(key):
                raise ValueError("checkpoint k must count assigned opportunities, not successful updates")
            result[arm][key] = {**c, "state_sha256": state_hash(entry.get("state_sha256")),
                               "fingerprint_sha256": state_hash(entry.get("fingerprint_sha256"))}
    return result


def transaction_costs(records, failure):
    """Reuse immutable totals; do not infer actor/writer purpose after lost correlation."""
    result = collect_costs(records, failure)
    collections = [row["usage_events"] for row in records]
    collections.extend((failure or {}).get("usage", {}).values())
    events = {}
    for collection in collections:
        for rows in collection.values():
            for event in rows:
                meta = event.get("metadata") or {}
                identity = meta.get("transport_attempt_id") or meta.get("attempt_id")
                if identity is not None:
                    events[event.get("provider"), identity] = event
    purposes, phases = {}, {}
    for event in events.values():
        meta = event.get("metadata") or {}
        phase = meta.get("phase") if meta.get("phase") in {"acting", "learning", "setup"} else "unknown"
        purpose = ("native_sdk_embedding" if event["call_type"] == "embedding" else
                   "native_sdk_writer" if meta.get("sdk_role") == "extraction" else
                   "actor_writer" if phase == "learning" else
                   "actor_generation" if phase == "acting" else "unknown_generation_purpose")
        purposes.setdefault(purpose, []).append(event)
        phases.setdefault(phase, []).append(event)
    def safe_counts(rows):
        return {"sends": len(rows),
                "known_usd_subtotal": sum(row["cost_usd"] for row in rows if row.get("cost_usd") is not None),
                "unknown_usd_sends": sum(row.get("cost_usd") is None for row in rows)}
    result["by_purpose"] = {name: safe_counts(rows) for name, rows in purposes.items()}
    result["by_measured_phase"] = {name: safe_counts(rows) for name, rows in phases.items()}
    result["purpose_scope"] = "missing/unavailable attempt phase is not inferred from an uncorrelated fallback collection"
    return result


def summarize(plan, records, *, failure=None, completion=None):
    if ((failure is None) == (completion is None) or failure is not None
            and failure.get("status") != "failed" or completion is not None
            and completion.get("status") != "completed"):
        raise ValueError("one valid terminal receipt required")
    if plan.get("kind") != "twice-derived-cohort-transactions-v1":
        raise ValueError("separately registered transaction study required")
    if digest({k: v for k, v in plan.items() if k != "plan_sha256"}) != plan["plan_sha256"]:
        raise ValueError("canonical registration differs")
    arms, checkpoints = plan["arms"], plan["checkpoints"]
    if (not isinstance(arms, list) or not arms or len(set(arms)) != len(arms)
            or any(not isinstance(a, str) for a in arms)
            or not isinstance(checkpoints, list) or not checkpoints or 0 not in checkpoints
            or len(set(checkpoints)) != len(checkpoints)
            or any(type(k) is not int or k < 0 for k in checkpoints)):
        raise ValueError("unique registered arms and integer checkpoints including cold start required")
    specs = plan["expected_trials"]
    expected = {expected_tag(i, spec): spec for i, spec in enumerate(specs)}
    if (len(expected) != len(specs) or [r.get("trial") for r in records]
            != list(expected)[:len(records)]):
        raise ValueError("recorded assignments must be the unique registered sequential prefix")
    receipt = failure if failure is not None else completion
    if (receipt.get("plan_sha256") != plan["plan_sha256"]
            or type(receipt.get("completed_trials")) is not int
            or receipt["completed_trials"] != len(records)):
        raise ValueError("terminal receipt plan/recorded-assignment count differs")
    complete = completion is not None
    if complete and (len(records) != len(specs) or receipt.get("full_declared_schedule") is not True):
        raise ValueError("completion must cover the entire assigned schedule, including classified failures")
    terminal_tag = receipt.get("trial") if failure is not None else None
    if terminal_tag in expected and terminal_tag != next(iter(list(expected)[len(records):]), None):
        raise ValueError("terminal active unrecorded trial must be next in the declared prefix")
    if failure is not None:
        for value in failure.get("usage", {}).values():
            _usage(value)
    captured = _checkpoint_table(plan, receipt)
    cumulative = {a: {field: 0 for field in COUNT_FIELDS} for a in arms}
    state, capture_seen, lookup = {}, set(), {}
    for record in records:
        spec, arm = expected[record["trial"]], record.get("arm")
        if (record.get("plan_sha256") != plan["plan_sha256"] or arm not in arms
                or any(record.get(k) != spec[k]
                       for k in ("arm", "phase", "branch", "exposures", "instance"))):
            raise ValueError("recorded assignment identity differs from registration")
        if (record["phase"] not in {"learn", "eval"} or record["branch"] not in {"carry", "memory_removed"}
                or type(record["exposures"]) is not int or record["exposures"] < 0):
            raise ValueError("invalid registered phase/branch/assigned opportunity")
        validate_grade(record)
        _usage(record.get("usage_events"))
        state_hash(record.get("trace_sha256"))
        before, after = state_hash(record.get("state_before_sha256")), state_hash(record.get("state_after_sha256"))
        if type(record.get("learner_commit")) is not bool:
            raise ValueError("explicit learner transaction commit required")
        if record.get("evaluator_outcomes_supplied_to_learner") is not False:
            raise ValueError("hidden evaluator outcomes must never train a learner")
        if record["phase"] == "learn":
            if record["branch"] != "carry" or record["exposures"] != cumulative[arm][COUNT_FIELDS[0]] + 1:
                raise ValueError("each training opportunity increments assigned k exactly once")
            if arm in state and state[arm] != before:
                raise ValueError("training starts from uncommitted or wrong previous state")
            committed = record["learner_commit"]
            if committed:
                if (record["task_status"] != "completed" or record["status"] not in {"ok", "task_failed"}
                        or record.get("learning_rollback") is not False):
                    raise ValueError("only fully completed task and learner transaction may commit")
                if record.get("candidate_after_sha256") is not None and record["candidate_after_sha256"] != after:
                    raise ValueError("committed candidate differs from the installed state")
            elif (record["status"] not in {"actor_contract_failure", "learner_contract_failure"}
                    or record.get("learning_rollback") is not True or record.get("rollback_verified") is not True
                    or record.get("candidate_after_sha256") is not None or before != after):
                raise ValueError("failed transaction must prove exact rollback, never leak candidate state")
            cumulative[arm][COUNT_FIELDS[0]] += 1
            cumulative[arm][COUNT_FIELDS[1]] += int(record["task_status"] == "completed")
            cumulative[arm][COUNT_FIELDS[2]] += int(committed)
            state[arm] = after
        else:
            if (record["exposures"] not in checkpoints
                    or record["exposures"] != cumulative[arm][COUNT_FIELDS[0]]
                    or record["learner_commit"] or before != after
                    or record["usage_events"]["learning"]
                    or record.get("learning", {}).get("wall_s") != 0):
                raise ValueError("frozen evaluation must retain state and perform zero learning")
            key = (arm, str(record["exposures"]))
            checkpoint = captured.get(arm, {}).get(key[1])
            if checkpoint is None or counts(checkpoint) != cumulative[arm]:
                raise ValueError("checkpoint exposure counts differ from recorded training history")
            if key not in capture_seen:
                if arm in state and state[arm] != checkpoint["fingerprint_sha256"]:
                    raise ValueError("checkpoint captured a failed or uncommitted learner state")
                state[arm] = checkpoint["fingerprint_sha256"]
                capture_seen.add(key)
            selected = captured.get(arm, {}).get("0" if record["branch"] == "memory_removed" else key[1])
            if (selected is None or before != selected["fingerprint_sha256"]
                    or record.get("checkpoint_state_sha256") != selected["state_sha256"]):
                raise ValueError("frozen probe does not match its selected checkpoint")
        if counts(record) != cumulative[arm]:
            raise ValueError("per-arm cumulative exposure counters contradict recorded transactions")
        lookup[record["trial"]] = record
    # A checkpoint may precede an unrecorded terminal evaluation failure. Its
    # counters can still be checked, without inventing a completed outcome.
    for arm, entries in captured.items():
        for key, checkpoint in entries.items():
            if (arm, key) in capture_seen:
                continue
            spec = expected.get(terminal_tag)
            if (spec is None or spec["phase"] != "eval" or spec["arm"] != arm
                    or str(spec["exposures"]) != key or counts(checkpoint) != cumulative[arm]
                    or arm in state and state[arm] != checkpoint["fingerprint_sha256"]):
                raise ValueError("unexplained checkpoint without a registered captured evaluation")
    terminal_counts = receipt.get("learning_counts")
    if terminal_counts is not None:
        if (not isinstance(terminal_counts, dict) or set(terminal_counts) != set(arms)
                or any(counts(terminal_counts[arm]) != cumulative[arm] for arm in arms)):
            raise ValueError("terminal exposure counts are not the committed recorded prefix")
    panels, panel_ids = {}, {}
    for arm in arms:
        for k in checkpoints:
            for branch in ("carry", "memory_removed"):
                tags = [tag for tag, spec in expected.items() if spec["phase"] == "eval"
                        and (spec["arm"], spec["exposures"], spec["branch"]) == (arm, k, branch)]
                if not tags:
                    continue
                ids = {expected[tag]["instance"]["id"] for tag in tags}
                if len(ids) != len(tags):
                    raise ValueError("duplicate instance in registered panel")
                panel_ids[arm, k, branch] = ids
                rows = [lookup[tag] for tag in tags if tag in lookup]
                full = len(rows) == len(tags)
                graded = [r for r in rows if r["task_status"] == "completed"]
                all_graded = full and len(graded) == len(tags)
                failures = {name: sum(r["status"] == name for r in rows)
                            for name in ("actor_contract_failure", "learner_contract_failure", "task_failed")}
                panels[arm, k, branch] = {"arm": arm, "assigned_learning_opportunities": k,
                    "branch": branch, "planned_assignments": len(tags), "recorded_assignments": len(rows),
                    "native_graded_assignments": len(graded), "native_successes": sum(r["success"] for r in graded),
                    "null_native_grades": len(rows)-len(graded), "unrecorded_assignments": len(tags)-len(rows),
                    "complete_assignment_panel": full, "complete_native_grade_panel": all_graded,
                    "mean_native_information_gain_bits": statistics.mean(r["native_reward"] for r in graded) if all_graded else None,
                    "native_success_rate": statistics.mean(r["success"] for r in graded) if all_graded else None,
                    "task_completion_rate": len(graded)/len(tags) if full else None,
                    "status_counts": failures,
                    "actor_contract_failure_rate": failures["actor_contract_failure"]/len(tags) if full else None}
    contrasts = []
    for arm in arms:
        for k in checkpoints:
            keys = [(arm, k, "carry"), ("none", k, "carry"), (arm, 0, "carry"), ("none", 0, "carry")]
            identities = [panel_ids[key] for key in keys if key in panel_ids]
            if identities and any(ids != identities[0] for ids in identities):
                raise ValueError("contrasts require the exact same registered instance panel")
            rows = [panels.get(key) for key in keys]
            ready = all(r is not None and r["complete_native_grade_panel"] for r in rows)
            value = lambda row: row["mean_native_information_gain_bits"]
            removed, carry = panels.get((arm, k, "memory_removed")), panels.get((arm, k, "carry"))
            if removed and panel_ids[arm, k, "memory_removed"] != panel_ids[arm, k, "carry"]:
                raise ValueError("memory-removal panel identities differ")
            contrasts.append({"arm": arm, "assigned_learning_opportunities": k,
                "vs_none_mean_bits": value(rows[0])-value(rows[1]) if ready else None,
                "own_cold_change_bits": value(rows[0])-value(rows[2]) if ready else None,
                "none_adjusted_cold_change_bits": (value(rows[0])-value(rows[2]))-(value(rows[1])-value(rows[3])) if ready else None,
                "memory_removal_difference_bits": value(carry)-value(removed) if carry and removed
                    and carry["complete_native_grade_panel"] and removed["complete_native_grade_panel"] else None,
                "scope": "full registered native-grade panels only; no available-case or causal generalization"})
    costs = transaction_costs(records, failure)
    missing_terminal_trial = int(terminal_tag in expected and terminal_tag not in lookup)
    execution = {}
    for field in ("native_task_actions", "completed_actor_provider_responses",
                  "actor_transport_invocations", "actor_actual_generation_sends"):
        values = [row.get(field) for row in records]
        if any(v is not None and (type(v) is not int or v < 0) for v in values):
            raise ValueError("native actions and provider invocation/send counters must be measured integers")
        known = [v for v in values if v is not None]
        execution[field] = {"known_record_subtotal": sum(known),
            "unknown_record_count": len(values)-len(known),
            "terminal_unrecorded_trial_count": missing_terminal_trial,
            "complete_recorded_total": sum(known) if len(known) == len(values)
                and not missing_terminal_trial else None}
    arm_coverage = []
    for arm in arms:
        planned = [spec for spec in specs if spec["arm"] == arm]
        rows = [r for r in records if r["arm"] == arm]
        graded = [r for r in rows if r["task_status"] == "completed"]
        all_graded = len(rows) == len(planned) and len(graded) == len(planned)
        arm_coverage.append({"arm": arm, "recorded_assignments": len(rows),
            "planned_assignments": len(planned), "native_graded_assignments": len(graded),
            "null_native_grades": len(rows)-len(graded), "native_successes": sum(r["success"] for r in graded),
            "native_success_rate": statistics.mean(r["success"] for r in graded) if all_graded else None,
            "status_counts": {name: sum(r["status"] == name for r in rows) for name in sorted(STATUSES)},
            "planned_learning_opportunities": sum(spec["phase"] == "learn" for spec in planned)})
    return {"kind": "twice-cohort-transactions-safe-aggregate-v1", "plan_sha256": plan["plan_sha256"],
        "model": plan["configuration"]["model"], "full_declared_schedule": complete,
        "coverage": {"recorded_assignments": len(records), "planned_assignments": len(expected),
            "native_graded_assignments": sum(r["task_status"] == "completed" for r in records),
            "actor_contract_failures": sum(r["status"] == "actor_contract_failure" for r in records),
            "learner_contract_failures": sum(r["status"] == "learner_contract_failure" for r in records),
            "terminal_unrecorded_trial": missing_terminal_trial,
            "unattempted_assignments": len(expected)-len(records)-missing_terminal_trial},
        "arm_coverage": arm_coverage, "exposure_counts": cumulative, "checkpoint_counts": captured,
        "panels": list(panels.values()), "contrasts": contrasts, "costs": costs,
        "execution_counts": execution,
        "confidence_intervals": None, "behavior_metrics": None, "scope": plan["inference_scope"],
        "grade_scope": "writer failure preserves a completed native grade but rolls back the learner; actor failure grade stays null",
        "exposure_scope": "verified recorded prefix only; k counts assigned opportunities, not useful cards; unrecorded fatal trial exposure/outcome is not invented",
        "behavior_scope": "delivery/provenance capture alone does not establish behavioral improvement or absence of harm"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("study", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    names = ("manifest.json", "records.jsonl", "failure.json", "completion.json")
    inputs = {name: (args.study/name).read_bytes() for name in names if (args.study/name).exists()}
    if not {"failure.json", "completion.json"} & inputs.keys():
        raise ValueError("terminal receipt required; no in-flight aggregate")
    result = summarize(json.loads(inputs["manifest.json"]),
        [json.loads(line) for line in inputs.get("records.jsonl", b"").splitlines()],
        failure=json.loads(inputs["failure.json"]) if "failure.json" in inputs else None,
        completion=json.loads(inputs["completion.json"]) if "completion.json" in inputs else None)
    result["input_byte_hashes"] = {name: hashlib.sha256(raw).hexdigest() for name, raw in inputs.items()}
    result["analyzer_source_sha256"] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    if any((args.study/name).read_bytes() != raw for name, raw in inputs.items()):
        raise ValueError("study inputs changed during analysis")
    if args.output.resolve().is_relative_to(args.study.resolve()) or args.output.exists():
        raise ValueError("fresh aggregate path outside preserved study required")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as output:
        output.write(json.dumps(result, indent=2, allow_nan=False)+"\n")
    print(json.dumps({"output": str(args.output), "coverage": result["coverage"]}))


if __name__ == "__main__":
    main()
