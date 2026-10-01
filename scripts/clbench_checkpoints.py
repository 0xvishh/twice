#!/usr/bin/env python3
"""Derived frozen-panel study using untouched native CL-Bench grading.

`plan` freezes splits/configuration without model calls; `run` consumes that plan.
One database environment/order is exploratory, never population evidence.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import random
import re
import shutil
import sys
import time

from clbench_vertex import UPSTREAM_COMMIT, make_system_class, verify_upstream
from continual_bench import METRICS, digest, validate_manifest, validate_records

DATA_REVISION = "a0cc57eeb9a54f01c0490a1b46cb705b4e05aa19"
DB_SHA256 = "edf8ee80ff125de0bfd6c37a1d185efa9e3037ce28eb1bd1d32ae0829bd264a6"
PRICING = {"input_per_million": .75, "output_per_million": 3.75,
           "cached_input_per_million": .075,
           "max_prompt_tokens": 200000,
           "source": "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing (2026-10-01 introductory Gemini 3.8 Flash quote; estimate, not invoice)"}


def file_hash(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def solution_group(question):
    # Evaluator-side grouping only. Never passed to actor/proposer.
    sql = re.sub(r"'[^']*'|\b\d+(?:\.\d+)?\b", "?", question["sql"].lower())
    return digest(re.sub(r"\s+", " ", sql).strip())


def create_plan(args, source, output):
    arms = args.arms.split(",")
    supported = {"none", "icl", "v2", "reset", "experience", "mem0_fact", "mem0_procedural"}
    if not arms or len(arms) != len(set(arms)) or set(arms) - supported:
        raise ValueError("study arms must be distinct supported implementations")
    mem0_config = json.loads(getattr(args, "mem0_config", None) or "{}")
    if not isinstance(mem0_config, dict):
        raise ValueError("Mem0 SDK configuration must be an object")
    if any(a.startswith("mem0_") for a in arms) and not mem0_config:
        raise ValueError("real Mem0 arms require an explicit isolated SDK configuration")
    questions_path = source / "data/database_exploration/questions.json"
    db_path = source / "data/database_exploration/products.db"
    if file_hash(db_path) != DB_SHA256:
        raise ValueError("native database hash differs from pinned source")
    questions = json.loads(questions_path.read_text())
    train_indices = list(range(2, 12))  # First two reserved for feasibility only.
    groups = {solution_group(questions[i]) for i in train_indices}
    panel_indices = []
    for i in range(12, len(questions)):
        group = solution_group(questions[i])
        if group not in groups:
            panel_indices.append(i)
            groups.add(group)
        if len(panel_indices) == args.panel_size:
            break
    if len(panel_indices) != args.panel_size:
        raise ValueError("not enough disjoint solution-group panel instances")
    config = dict(project=args.project, model=args.model, location="global",
                  environment_lineage="clbench-products-pinned-v1",
                  max_output_tokens=8192, temperature=0, timeout=120, pricing=PRICING,
                  bridge_command=json.loads(args.bridge_command) if args.bridge_command else None)
    protocol = Path(__file__).resolve().parent.parent / "docs/research/CONTINUAL_PROTOCOL.md"
    actor_hashes = {name: file_hash(Path(__file__).parent / name) for name in
                    ("clbench_vertex.py", "clbench_bridge.mjs", "clbench_checkpoints.py", "continual_bench.py")}
    external_hashes = {}
    external_archive_hashes = {}
    dependency_manifests = {str(Path(p).resolve()): file_hash(p)
                            for p in (getattr(args, "dependency_manifest", None) or [])}
    bridge_argv = config["bridge_command"] or []
    if "--twice" in bridge_argv:
        twice_source = Path(bridge_argv[bridge_argv.index("--twice") + 1]).resolve()
        external_hashes = {str(path): file_hash(path) for path in sorted((twice_source / "src").rglob("*.ts"))}
    if "experience" in arms:
        actor_hashes.update({name: file_hash(Path(__file__).parent / name) for name in
                             ("clbench_experience.py", "experience_memory.py")})
    if any(a.startswith("mem0_") for a in arms):
        actor_hashes.update({name: file_hash(Path(__file__).parent / name) for name in
                             ("clbench_mem0.py", "clbench_mem0_worker.py", "clbench_mem0_system.py",
                              "requirements/memory-sdk.lock.txt")})
    (output / "protocol.md").write_bytes(protocol.read_bytes())
    for name in actor_hashes:
        target = output / "source-frozen" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(Path(__file__).parent / name, target)
    if external_hashes:
        # Preserve the uncommitted imported core, not only its revision/hash.
        for path in external_hashes:
            relative = Path(path).relative_to(twice_source)
            target = output / "twice-source-frozen" / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
            external_archive_hashes[str(relative)] = external_hashes[path]
    for index, path in enumerate(dependency_manifests):
        target = output / "dependency-manifests" / f"{index}-{Path(path).name}"
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
    def instance(i):
        q = questions[i]
        return {"id": str(q["question_id"]), "index": i,
                "content_sha256": digest(q), "split_group": solution_group(q)}
    m = {"version": 1, "track": "derived", "title": "Gemini native database frozen-panel pilot",
         "model": args.model, "harness_revision": UPSTREAM_COMMIT,
         "dataset_revision": DATA_REVISION, "protocol_sha256": file_hash(protocol),
         "actor_config_sha256": digest(config), "budget_usd": None,
         "inference_scope": "One fixed database environment, one order, one repeat; development pilot only",
         "checkpoints": [0, 1, 2, 5, 10], "repeats": 1, "baseline": "none",
         "secondary_baselines": ["icl"] if "icl" in arms else [],
         "arms": [{"id": a, "persistent": a in {"icl", "v2", "experience", "mem0_fact", "mem0_procedural"},
                   "implementation": "measured native Vertex actor + actual learner" if a != "none" else "stateless native Vertex actor",
                   "config_sha256": digest({"arm": a, "config": config, "source_hashes": actor_hashes,
                                            "mem0_configuration": mem0_config if a.startswith("mem0_") else None})}
                  for a in arms],
         "streams": [{"id": "products-order0", "cluster": "products", "environment": "products",
                      "family": "native-database-exploration", "order": 0,
                      "learn": [instance(i) for i in train_indices],
                      "panels": {"same_environment": [instance(i) for i in panel_indices]}}],
         "native_task_params": {"schedule": "", "num_instances": 30},
         "configuration": config, "mem0_configuration": mem0_config,
         "source_hashes": actor_hashes, "external_source_hashes": external_hashes,
         "external_source_archive_hashes": external_archive_hashes,
         "dependency_manifests": dependency_manifests,
         "question_file_sha256": file_hash(questions_path), "db_sha256": DB_SHA256,
         "execution_order_seed": 7321,
         "cache_policy": "No explicit cache resources; implicit provider caching is recorded and may cross arms. Randomized interleaving reduces order bias but does not remove this interference.",
         "limitations": ["No untouched developer-final panel or cross-domain transfer yet",
                         "Supermemory and RELAI are not included in this study",
                         "Mem0 SDK extraction preserves its native top_p=0.1; the actor uses the provider default",
                         "Mem0 embedding costs remain unknown until an applicable billing unit/rate is verified",
                         "Costs are rate-based estimates from measured usage, not invoices"]}
    validate_manifest(m, frozen=False)
    m["manifest_sha256"] = digest(m)
    (output / "manifest.json").write_text(json.dumps(m, indent=2))
    print(json.dumps({"planned": str(output / "manifest.json"), "manifest_sha256": m["manifest_sha256"],
                      "paid_calls": 0, "learning_ids": [x["id"] for x in m["streams"][0]["learn"]],
                      "panel_ids": [x["id"] for x in m["streams"][0]["panels"]["same_environment"]]}))


def usage_summary(events, calls, wall_s):
    def summed(field):
        values = [e.get(field) for e in events]
        return sum(values) if all(v is not None for v in values) else None
    return {"input_tokens": summed("input_tokens"), "output_tokens": summed("output_tokens"),
            "cache_read_tokens": summed("cached_input_tokens"),
            "cache_write_tokens": summed("cache_creation_input_tokens"),
            "model_calls": len(events), "tool_calls": calls,
            "wall_s": wall_s, "cost_usd": summed("cost_usd")}


def run_plan(source, output):
    study_started = time.perf_counter()
    from src.interface import run_task
    from src.registry import get_task_class
    from src.trace_storage import TraceRecorder
    m = json.loads((output / "manifest.json").read_text())
    validate_manifest(m)
    if file_hash(output / "protocol.md") != m["protocol_sha256"]:
        raise ValueError("frozen protocol copy changed after preregistration")
    for name, expected in m["source_hashes"].items():
        if file_hash(Path(__file__).parent / name) != expected:
            raise ValueError(f"source changed after plan: {name}; freeze a new study, do not alter this one")
        if file_hash(output / "source-frozen" / name) != expected:
            raise ValueError("archived implementation changed after preregistration")
    for path, expected in m["external_source_hashes"].items():
        if file_hash(path) != expected:
            raise ValueError("Twice source changed after plan")
    for path, expected in m.get("external_source_archive_hashes", {}).items():
        if file_hash(output / "twice-source-frozen" / path) != expected:
            raise ValueError("archived Twice implementation changed after preregistration")
    for path, expected in m.get("dependency_manifests", {}).items():
        if file_hash(path) != expected:
            raise ValueError("dependency artifact manifest changed after preregistration")
    data = source / "data/database_exploration"
    if file_hash(data / "products.db") != m["db_sha256"] or file_hash(data / "questions.json") != m["question_file_sha256"]:
        raise ValueError("dataset changed after plan")
    destination = output / "records.jsonl"
    if destination.exists() or (output / "study-started.json").exists():
        raise ValueError("study already started; no silent overwrite/restart")
    (output / "study-started.json").write_text(json.dumps({
        "manifest_sha256": m["manifest_sha256"], "policy": "fresh namespace required after terminal failure"}))
    cls = make_system_class(source)
    task_cls = get_task_class("database_exploration")
    stream = m["streams"][0]
    arm_map = {a["id"]: a for a in m["arms"]}
    systems = {}
    try:
        for arm in arm_map:
            if arm.startswith("mem0_"):
                from clbench_mem0 import make_mem0_system_class
                arm_cls = make_mem0_system_class(source)
                sdk_config = dict(m["configuration"])
                sdk_config.pop("bridge_command", None)
                systems[arm] = arm_cls(**sdk_config, **m["mem0_configuration"], arm=arm,
                                      output_dir=str(output / arm))
            elif arm == "experience":
                from clbench_experience import make_experience_system_class
                arm_cls = make_experience_system_class(source)
                experience_config = dict(m["configuration"])
                experience_config.pop("bridge_command", None)
                systems[arm] = arm_cls(**experience_config, output_dir=str(output / arm))
            else:
                systems[arm] = cls(**m["configuration"], arm=arm, output_dir=str(output / arm))
            systems[arm].reset()
    except Exception as exc:
        cleanup_errors = []
        for system in systems.values():
            try:
                if hasattr(system, "close"):
                    system.close()
            except Exception as cleanup:
                cleanup_errors.append(type(cleanup).__name__)
        (output / "failure.json").write_text(json.dumps({"stage": "initialization",
            "exception_type": type(exc).__name__, "cleanup_errors": cleanup_errors,
            "usage": {arm: system.usage_records for arm, system in systems.items()},
            "policy": "terminal setup failure; no selective restart"}, indent=2))
        raise
    rng = random.Random(m["execution_order_seed"])
    records = []
    def trial(arm, system, instance, phase, k):
        task = task_cls(**m["native_task_params"])
        initial = task.reset_baseline_instance(instance["index"])
        if initial.instance_id != instance["id"]:
            raise ValueError("native instance does not match frozen split")
        tag = f"{arm}-{phase}-k{k}-i{instance['id']}"
        trace = TraceRecorder(system_name=system.name, task_name="database_exploration",
                              system_params={"arm": arm}, task_params=m["native_task_params"],
                              run_group_id=output.name, run_index=0, task_brief=task.get_agent_brief(),
                              phase=phase, live_trace_path=output / f"{tag}.json")
        before = system.fingerprint()
        usage_start = len(system.usage_records)
        auxiliary_start = len(getattr(system, "acting_aux_usage_records", []))
        learning_start = len(getattr(system, "learning_usage_records", []))
        learning_time_start = getattr(system, "learning_seconds", 0)
        bridge_audit_start = len(system.bridge_audits)
        bridge_learning_start = sum(x["seconds"] for x in system.bridge_audits
                                    if x["operation"] in {"observe", "reset"})
        started = time.perf_counter()
        try:
            result = run_task(task, system, trace_recorder=trace, reset_system=False,
                              show_progress=False, phase=phase, initial_query=initial)
        except Exception as exc:
            # Partial provider usage is preserved; infrastructure failures halt comparison.
            category = "harness_error"
            if type(exc).__name__ == "ProviderRequestError":
                category = "provider_error"
            elif type(exc).__name__ == "InvalidActorAction":
                category = "actor_error"
            elif type(exc).__name__ in {"MemoryContractError", "BridgeContractError"}:
                category = "learner_contract_error"
            failure = {"trial": tag, "exception_type": type(exc).__name__, "status": category,
                       "provider_error": getattr(exc, "diagnostics", {}),
                       "policy": "halt incomplete study; retain billable usage, no selective retry or fabricated native reward",
                       "usage": system.usage_records[usage_start:],
                       "acting_aux_usage": getattr(system, "acting_aux_usage_records", [])[auxiliary_start:],
                       "learning_usage": getattr(system, "learning_usage_records", [])[learning_start:],
                       "elapsed_s": time.perf_counter() - started}
            (output / "failure.json").write_text(json.dumps(failure, indent=2))
            raise
        elapsed = time.perf_counter() - started
        learning_s = getattr(system, "learning_seconds", 0) - learning_time_start
        if not hasattr(system, "learning_seconds"):
            learning_s = sum(x["seconds"] for x in system.bridge_audits
                             if x["operation"] in {"observe", "reset"})
            learning_s -= bridge_learning_start
        learning_events = getattr(system, "learning_usage_records", [])[learning_start:]
        outcome, = result.instance_outcomes
        if outcome.instance_id != instance["id"]:
            raise ValueError("native outcome identity differs from frozen instance")
        acting_events = system.usage_records[usage_start:]
        auxiliary_events = getattr(system, "acting_aux_usage_records", [])[auxiliary_start:]
        retrieval_audits = [entry.get("audit") or {} for entry in system.bridge_audits[bridge_audit_start:]
                            if entry["operation"] == "retrieve"]
        # Experimental extraction has a separate usage collection by contract.
        trace_data = trace.finalize(result)
        record = {"arm": arm, "stream": stream["id"], "cluster": stream["cluster"],
                  "phase": phase, "exposures": k, "panel": "learn" if phase == "learn" else "same_environment",
                  "instance": instance["id"], "repeat": 0, "manifest_sha256": m["manifest_sha256"],
                  "actor_config_sha256": m["actor_config_sha256"], "arm_config_sha256": arm_map[arm]["config_sha256"],
                  "dataset_revision": m["dataset_revision"], "status": "ok" if outcome.success else "task_failed",
                  "success": outcome.success, "reward": outcome.reward, "measurement": "observed",
                  "acting": usage_summary(acting_events + auxiliary_events, len(acting_events), max(0, elapsed - learning_s)),
                  "acting_provider_calls": {"actor": len(acting_events), "retrieval": len(auxiliary_events)},
                  "delivery": {"native_actions_with_context": sum(bool((x.get("response") or {}).get("metadata", {}).get("context_injected"))
                                      for x in trace_data["interactions"]),
                               "retrieval_operations": len(retrieval_audits),
                               "context_chars": sum(a["context_chars"] for a in retrieval_audits)
                                  if retrieval_audits and all("context_chars" in a for a in retrieval_audits) else None,
                               "cards_delivered": sum(a["delivered"] for a in retrieval_audits)
                                  if retrieval_audits and all("delivered" in a for a in retrieval_audits) else None},
                  "learning": usage_summary(learning_events, 0, learning_s) if phase == "learn" else {x: 0 for x in METRICS},
                  "state_before_sha256": before, "state_after_sha256": system.fingerprint(),
                  "trace_sha256": digest(trace_data),
                  "native_outcome": asdict(outcome), "cost_is_estimate": True}
        if phase == "eval" and before != record["state_after_sha256"]:
            raise ValueError("frozen state changed during evaluation")
        (output / f"{tag}.json").write_text(json.dumps(trace_data, indent=2))
        records.append(record)
        with destination.open("a") as f:
            f.write(json.dumps(record) + "\n")
        print(json.dumps({"trial": tag, "reward": outcome.reward, "success": outcome.success,
                          "calls": len(acting_events), "learning_calls": len(learning_events),
                          "cost_usd": record["acting"]["cost_usd"], "frozen": phase == "eval"}), flush=True)
    try:
        for k in range(m["checkpoints"][-1] + 1):
            if k:
                order = list(arm_map)
                rng.shuffle(order)
                for arm in order:
                    trial(arm, systems[arm], stream["learn"][k-1], "learn", k)
            if k in m["checkpoints"]:
                snapshots = {arm: sys.snapshot() for arm, sys in systems.items()}
                for arm, state in snapshots.items():
                    (output / f"checkpoint-{arm}-k{k}.json").write_text(json.dumps(state))
                for instance in stream["panels"]["same_environment"]:
                    order = list(arm_map)
                    rng.shuffle(order)
                    for arm in order:
                        original = systems[arm]
                        original.restore(snapshots[arm], frozen=True)
                        trial(arm, original, instance, "eval", k)
                        original.restore(snapshots[arm], frozen=False)
    except Exception as exc:
        if not (output / "failure.json").exists():
            (output / "failure.json").write_text(json.dumps({"stage": "checkpoint_or_restore",
                "exception_type": type(exc).__name__, "completed_trials": len(records),
                "usage": {arm: system.usage_records for arm, system in systems.items()},
                "acting_aux_usage": {arm: getattr(system, "acting_aux_usage_records", []) for arm, system in systems.items()},
                "learning_usage": {arm: getattr(system, "learning_usage_records", []) for arm, system in systems.items()},
                "policy": "terminal checkpoint failure; no selective restart"}, indent=2))
        raise
    finally:
        cleanup_errors = []
        for arm, system in systems.items():
            close = getattr(system, "close", None)
            if close:
                try:
                    close()
                except Exception as exc:
                    cleanup_errors.append({"arm": arm, "exception_type": type(exc).__name__})
        if cleanup_errors:
            (output / "cleanup-failures.json").write_text(json.dumps(cleanup_errors, indent=2))
            if sys.exc_info()[0] is None:
                raise RuntimeError("native memory shutdown failed; study remains incomplete")
    audit = validate_records(m, records)
    audit["study_all_in_seconds"] = time.perf_counter() - study_started
    audit["trial_wall_scope"] = "native runner including observe/extraction; study total additionally includes setup and snapshots"
    (output / "completion.json").write_text(json.dumps(audit, indent=2))
    print(json.dumps(audit))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("command", choices=["plan", "run"])
    p.add_argument("--upstream", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--project", default="practical-now-504810-c1")
    p.add_argument("--model", default="gemini-3.8-flash")
    p.add_argument("--arms", default="none,icl,v2,reset")
    p.add_argument("--panel-size", type=int, default=3)
    p.add_argument("--bridge-command")
    p.add_argument("--mem0-config", help="JSON configuration for the real isolated Mem0 SDK worker")
    p.add_argument("--dependency-manifest", action="append", help="Pinned SDK/setup artifact manifest to archive and hash")
    args = p.parse_args()
    source = verify_upstream(args.upstream)
    output = Path(args.output).resolve()
    root = Path(__file__).resolve().parent.parent
    if output.is_relative_to(root) or output.is_relative_to(source):
        p.error("raw experiment output must be outside source checkouts")
    output.mkdir(parents=True, exist_ok=True)
    if args.command == "plan":
        if (output / "manifest.json").exists():
            p.error("manifest already exists; use a fresh output directory")
        create_plan(args, source, output)
    else:
        make_system_class(source)  # Import native contracts before local runner imports.
        run_plan(source, output)


if __name__ == "__main__":
    main()
