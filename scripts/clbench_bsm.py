#!/usr/bin/env python3
"""Derived native BSM checkpoint runner. Planning and verification never call models."""
from __future__ import annotations

import argparse
from dataclasses import asdict
import importlib
import json
from pathlib import Path
import random
import sys
import sysconfig
import time

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
import clbench_vertex as actor
from clbench_checkpoints import usage_summary
from clbench_drift import (archive_paths, assert_frozen, counters, digest, file_hash,
                           trial_usage, verify_imported_code, verify_runtime_artifacts)

ARMS = {"none", "icl", "notes", "beliefs", "mem0_fact", "mem0_procedural"}
PARAMS = {"schedule": "default", "repeat_instructions": True, "probe_mode": False}
CHECKPOINTS = [0, 1, 2, 5, 10]


def native_task(source):
    actor.make_system_class(source)
    from src.registry import get_task_class
    return get_task_class("blind_spectrum_monitoring")(**PARAMS)


def identities(source):
    """Evaluator-side IDs/query fingerprints only; never score or inspect a report."""
    task = native_task(source)
    task.reset()
    if len(task.instances) != 90 or len(task._schedule_stages) != 3:
        raise ValueError("pinned native default is not the expected 90-scan three-stage corpus")
    target = digest([asdict(x) for x in task._get_all_latent_channel_defs()])
    corpus = task._resolved_dataset_path
    if corpus is None:
        raise ValueError("canonical frozen corpus required; no regenerated fallback")
    result = []
    for index in range(90):
        query = task.reset_baseline_instance(index)
        result.append({"id": query.instance_id, "index": index,
                       "stage": task._get_stage_for_scan(0),
                       "scan_id": query.metadata["scan_id"],
                       "prompt_sha256": digest(query.prompt)})
        if digest([asdict(x) for x in task._get_all_latent_channel_defs()]) != target:
            raise ValueError("singleton selection changed native all-latent-union target")
    return result, {"path": str(corpus), "sha256": file_hash(corpus),
                    "metadata_path": str(corpus.with_name(corpus.stem + "_metadata.json")),
                    "metadata_sha256": file_hash(corpus.with_name(corpus.stem + "_metadata.json")),
                    "latent_union_sha256": target}


def protected_instances(paths, explicit_ids=()):
    """Protect recorded BSM identities regardless of run completion; ignore other domains."""
    protected, hashes = set(explicit_ids), {}
    for value in paths:
        path = Path(value).resolve()
        doc = json.loads(path.read_text())
        hashes[str(path)] = file_hash(path)
        recognized = False
        if "partitions" in doc:
            recognized = True
            for items in doc["partitions"].values():
                protected.update(str(item["id"]) for item in items
                                 if str(item["id"]).startswith("blind_spectrum_monitoring:"))
        if "streams" in doc:
            recognized = True
            for stream in doc["streams"]:
                items = stream.get("learn", []) + [x for p in stream.get("panels", {}).values() for x in p]
                protected.update(str(item["id"]) for item in items
                                 if str(item["id"]).startswith("blind_spectrum_monitoring:"))
        if "protected_bsm_ids" in doc:
            recognized = True
            protected.update(doc["protected_bsm_ids"])
        if not recognized:
            raise ValueError("unsupported protection manifest; cannot infer safe unused IDs")
    if any(not isinstance(x, str) or not x.startswith("blind_spectrum_monitoring:") for x in protected):
        raise ValueError("explicit protection requires canonical BSM identities")
    return protected, hashes


def choose_partitions(items, protected):
    if len({x["id"] for x in items}) != len(items) or len({x["scan_id"] for x in items}) != len(items):
        raise ValueError("canonical native scan identity collision")
    protected = set(protected) | {x["id"] for x in items if x["index"] == 0}
    lookup = {x["index"]: x for x in items}
    fixed = list(range(1,17))
    if any(i not in lookup or lookup[i]["stage"] != 0 or lookup[i]["id"] in protected for i in fixed):
        raise ValueError("fixed preregistered first-stage IDs unavailable/protected; no replacement selection")
    learn = [lookup[i] for i in range(1,11)]
    panel = [lookup[i] for i in range(11,14)]
    reserve = [lookup[i] for i in range(14,17)]
    return {"learn": learn, "frozen_panel": panel, "final_reserve": reserve}


def select_native_instance(source, item, corpus):
    task = native_task(source)
    if (file_hash(corpus["path"]) != corpus["sha256"]
            or file_hash(corpus["metadata_path"]) != corpus["metadata_sha256"]):
        raise ValueError("native corpus changed before selection")
    query = task.reset_baseline_instance(item["index"])
    actual = {"id": query.instance_id, "index": query.instance_index,
              "stage": task._get_stage_for_scan(0), "scan_id": query.metadata["scan_id"],
              "prompt_sha256": digest(query.prompt)}
    if actual != item or digest([asdict(x) for x in task._get_all_latent_channel_defs()]) != corpus["latent_union_sha256"]:
        raise ValueError("native canonical ID/stage/prompt/latent-union target mismatch")
    return task, query


def expected_trials(plan):
    result, rng = [], random.Random(plan["seed"])
    for k in range(11):
        if k:
            arms = list(plan["arms"])
            rng.shuffle(arms)
            for arm in arms:
                result.append({"arm": arm, "branch": "carry", "phase": "learn", "exposures": k,
                               "instance": plan["partitions"]["learn"][k-1]})
        if k in CHECKPOINTS:
            for item in plan["partitions"]["frozen_panel"]:
                arms = list(plan["arms"])
                rng.shuffle(arms)
                for arm in arms:
                    result.append({"arm": arm, "branch": "carry", "phase": "eval", "exposures": k, "instance": item})
            if k == 10:
                for item in plan["partitions"]["frozen_panel"]:
                    arms = [a for a in plan["arms"] if a != "none"]
                    rng.shuffle(arms)
                    for arm in arms:
                        result.append({"arm":arm,"branch":"memory_removed","phase":"eval",
                                       "exposures":k,"instance":item})
    return result


def make_plan(source, output, *, project, model, arms, prior_manifests, runtime_roots,
              pricing, mem0_config=None, dependency_artifacts=(), protected_ids=(), seed=93531):
    source = actor.verify_upstream(source)
    actor.validate_identity(project, model, "global", "clbench-bsm-native-default-v1")
    actor.validate_pricing(pricing)
    if not prior_manifests or not runtime_roots:
        raise ValueError("explicit protection manifests and whole runtime roots required")
    if len(set(arms)) != len(arms) or set(arms) - ARMS or not {"none", "icl"} <= set(arms):
        raise ValueError("distinct actual supported arms including none/ICL required")
    mem0_config = mem0_config or {}
    if set(mem0_config) - {"sdk_python", "sdk_cache", "embedding_model", "embedding_pricing", "sdk_rpc_timeout"}:
        raise ValueError("SDK configuration may not contain credentials or unsupported fields")
    if any(a.startswith("mem0_") for a in arms) and not mem0_config:
        raise ValueError("real Mem0 arms require isolated SDK configuration")
    protected, protection_hashes = protected_instances(prior_manifests, protected_ids)
    items, corpus = identities(source)
    protected.add(items[0]["id"])
    partitions = choose_partitions(items, protected)
    output = Path(output).resolve()
    if output.exists() or output.is_relative_to(SCRIPTS.parent) or output.is_relative_to(source):
        raise ValueError("fresh private output outside source required")
    output.mkdir(parents=True)
    names = ["clbench_bsm.py", "clbench_drift.py", "clbench_checkpoints.py", "clbench_vertex.py", "continual_bench.py"]
    if "notes" in arms:
        names.append("clbench_notes.py")
        importlib.import_module("clbench_notes")
    if "beliefs" in arms:
        names += ["clbench_beliefs.py", "grounded_beliefs.py"]
        importlib.import_module("clbench_beliefs")
    if any(a.startswith("mem0_") for a in arms):
        names += ["clbench_mem0.py", "clbench_mem0_system.py", "clbench_mem0_worker.py", "requirements/memory-sdk.lock.txt"]
        importlib.import_module("clbench_mem0_system")
        sdk_site = Path(mem0_config["sdk_python"]).absolute().parent.parent / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages"
        if not sdk_site.is_dir() or not any(sdk_site.is_relative_to(Path(p).resolve()) for p in runtime_roots):
            raise ValueError("freeze actual SDK site-packages runtime root")
        if not any(Path(mem0_config["sdk_cache"]).resolve().is_relative_to(Path(p).resolve()) for p in dependency_artifacts):
            raise ValueError("freeze actual SDK model/tokenizer cache")
    importlib.import_module("src.trace_storage")
    importlib.import_module("google.auth.transport.requests")
    code = [(f"adapter-{i}", SCRIPTS/name) for i, name in enumerate(names)]
    code += [("upstream-src", source/"src"), ("corpus", Path(corpus["path"])),
             ("corpus-metadata", Path(corpus["metadata_path"])),
             ("shared-protocol", SCRIPTS.parent/"docs/research/CONTINUAL_PROTOCOL.md"),
             ("bsm-protocol", SCRIPTS.parent/"docs/research/BSM_CHECKPOINT_PROTOCOL.md")]
    code += [(f"runtime-{i}", p) for i, p in enumerate(runtime_roots)]
    code += [(f"dependency-{i}", p) for i, p in enumerate(dependency_artifacts)]
    stdlib = Path(sysconfig.get_path("stdlib"))
    code += [(f"stdlib-{i}", p) for i, p in enumerate(sorted(stdlib.iterdir()))
             if p.name not in {"site-packages", "__pycache__"} and (p.is_dir() or p.suffix in {".py", ".so"})]
    code.append(("python-interpreter", Path(sys.executable).resolve()))
    library = Path(sysconfig.get_config_var("LIBDIR"))/sysconfig.get_config_var("LDLIBRARY")
    if library.is_file():
        code.append(("python-library", library))
    for name, module in list(sys.modules.items()):
        for package in getattr(module, "__path__", ()) if "." not in name else ():
            if "site-packages" in Path(package).parts:
                code.append(("package-"+name, Path(package)))
        origin = getattr(module, "__file__", None)
        if origin and Path(origin).is_file():
            code.append(("module-"+name, Path(origin)))
    archived = archive_paths(output, code)
    links = {}
    for _, value in code:
        root = Path(value).absolute()
        for p in ([root]+list(root.rglob("*")) if root.is_dir() else [root]):
            if p.is_symlink():
                links[str(p)] = str(p.resolve())
    plan = {"kind": "twice-derived-bsm-v1", "track": "derived", "upstream_commit": actor.UPSTREAM_COMMIT,
            "configuration": {"project": project, "model": model, "location": "global",
                "environment_lineage": "clbench-bsm-native-default-v1", "max_output_tokens": 8192,
                "temperature": 0, "timeout": 120, "pricing": pricing},
            "writer_max_output_tokens": 8192, "mem0_configuration": mem0_config,
            "arms": arms, "seed": seed, "checkpoints": CHECKPOINTS, "native_task_params": PARAMS,
            "partitions": partitions, "corpus": corpus, "source_archive": archived,
            "runtime_symlinks": links, "protected_manifest_hashes": protection_hashes,
            "protected_bsm_ids": sorted(protected),
            "prior_bsm_exposure": {"paid_actor_trials": 0,
                "development": "canonical index0 only: unpaid empty-report native grading plumbing; excluded permanently",
                "provenance": "session audit and parent confirmation before this freeze"},
            "billing_scope": {"actor_and_writer":"measured provider usage with explicit rate estimate",
                "mem0_all_in_monetary_cost":None if mem0_config.get("embedding_pricing") is None else "estimate",
                "unknown_embedding_quote":"retain measured embedding counts, no all-in monetary claim"},
            "inference_scope": "exploratory one spectrum environment/order; scans share latent structure, no unseen-family or independent-world transfer claim",
            "feedback_policy": "ordinary prompt/action/acknowledgment only; evaluator grades/latent metadata never fed to learners",
            "failure_policy": "terminal on provider/harness/learner error; retain unknown costs, no retry or replacement",
            "cache_policy": "no explicit cache; record implicit provider cache and randomized sequential interleaving",
            "runtime_code_roots": [str(Path(p).resolve()) for p in runtime_roots]}
    plan["expected_trials"] = expected_trials(plan)
    plan["plan_sha256"] = digest(plan)
    (output/"manifest.json").write_text(json.dumps(plan, indent=2))
    return plan


def verify_plan(plan, source, output):
    if digest({k:v for k,v in plan.items() if k != "plan_sha256"}) != plan["plan_sha256"]:
        raise ValueError("immutable BSM plan changed")
    if (plan["kind"] != "twice-derived-bsm-v1" or plan["upstream_commit"] != actor.UPSTREAM_COMMIT
            or plan["native_task_params"] != PARAMS or plan["checkpoints"] != CHECKPOINTS):
        raise ValueError("native default/derived checkpoint contract changed")
    actor.verify_upstream(source)
    if expected_trials(plan) != plan["expected_trials"]:
        raise ValueError("interleaved trial schedule changed")
    for path, sha in plan["protected_manifest_hashes"].items():
        if file_hash(path) != sha:
            raise ValueError("protection manifest changed")
    items, corpus = identities(source)
    protected, _ = protected_instances(plan["protected_manifest_hashes"], plan["protected_bsm_ids"])
    if corpus != plan["corpus"] or choose_partitions(items, protected) != plan["partitions"]:
        raise ValueError("canonical corpus/split/protected identities changed")
    verify_runtime_artifacts(plan, output, {})


def system_factory(source, plan, arm, output):
    config = dict(plan["configuration"], output_dir=str(output))
    if arm == "notes":
        from clbench_notes import make_notes_system_class
        return make_notes_system_class(source)(**config, writer_max_output_tokens=plan["writer_max_output_tokens"])
    if arm == "beliefs":
        from clbench_beliefs import make_beliefs_system_class
        return make_beliefs_system_class(source)(**config, writer_max_output_tokens=plan["writer_max_output_tokens"])
    if arm.startswith("mem0_"):
        from clbench_mem0 import make_mem0_system_class
        return make_mem0_system_class(source)(**config, **plan["mem0_configuration"], arm=arm)
    return actor.make_system_class(source)(**config, arm=arm)


def run_plan(source, output, *, factory=system_factory):
    from src.interface import run_task
    from src.trace_storage import TraceRecorder
    output = Path(output)
    plan = json.loads((output/"manifest.json").read_text())
    verify_plan(plan, source, output)
    verify_imported_code(plan)
    if (output/"study-started.json").exists() or (output/"records.jsonl").exists():
        raise ValueError("already started: preserve terminal namespace, no selective resume")
    (output/"study-started.json").write_text(json.dumps({"plan_sha256":plan["plan_sha256"]}))
    systems, snapshots, completed, cache = {}, {}, 0, {}
    started, active, current = time.perf_counter(), None, None
    try:
        for arm in plan["arms"]:
            active = f"setup-{arm}"
            systems[arm] = factory(source, plan, arm, output/"training"/arm)
            systems[arm].reset()
        verify_imported_code(plan)
        for number, spec in enumerate(plan["expected_trials"]):
            verify_runtime_artifacts(plan, output, cache)
            verify_imported_code(plan)
            arm, phase, k, item = spec["arm"], spec["phase"], spec["exposures"], spec["instance"]
            active = f"{number:03d}-{arm}-{spec['branch']}-{phase}-k{k}-scan{item['index']}"
            # Capture each checkpoint once, after all arms finish its training step.
            if phase == "eval" and (arm, k) not in snapshots:
                snapshots[arm, k] = systems[arm].snapshot()
                (output/f"checkpoint-{arm}-k{k}.json").write_text(json.dumps(snapshots[arm,k]))
            current = systems[arm]
            if phase == "eval":
                current = factory(source, plan, arm, output/"frozen"/active)
                state = snapshots[arm,0 if spec["branch"] == "memory_removed" else k]
                current.restore(state, frozen=True)
                if current.snapshot() != state:
                    raise ValueError("frozen restore changed checkpoint identity")
            task, query = select_native_instance(source, item, plan["corpus"])
            trace = TraceRecorder(system_name=current.name, task_name="blind_spectrum_monitoring",
                system_params={"arm":arm}, task_params=PARAMS, run_group_id=output.name,
                run_index=0, task_brief=task.get_agent_brief(), phase=phase,
                live_trace_path=output/f"{active}.json")
            before, fp, trial_start = counters(current), current.fingerprint(), time.perf_counter()
            audit_before = len(current.bridge_audits)
            try:
                result = run_task(task, current, trace_recorder=trace, reset_system=False,
                    show_progress=False, phase=phase, initial_query=query)
                elapsed = time.perf_counter()-trial_start
                events, learning_s = trial_usage(current, before, elapsed)
                outcome, = result.instance_outcomes
                if outcome.instance_id != item["id"] or outcome.instance_index != item["index"]:
                    raise ValueError("native graded outcome identity mismatch")
                if phase == "eval":
                    assert_frozen(current, fp, events, learning_s)
                data = trace.finalize(result)
                record = {"trial":active, "plan_sha256":plan["plan_sha256"], **spec,
                    "status":"ok" if outcome.success else "task_failed", "measurement":"observed",
                    "reward":outcome.reward, "success":outcome.success,
                    "native_outcome":asdict(outcome),
                    "native_metrics":result.metrics,
                    "acting":usage_summary(events["acting"]+events["retrieval"], 1, max(0,elapsed-learning_s)),
                    "learning":usage_summary(events["learning"],0,learning_s), "usage_events":events,
                    "state_before_sha256":fp, "state_after_sha256":current.fingerprint(),
                    "trace_sha256":digest(data), "cost_is_estimate":True,
                    "native_actions_with_context":sum(bool((x.get("response") or {}).get("metadata",{}).get("context_injected"))
                                                      for x in data["interactions"]),
                    "memory_audits":current.bridge_audits[audit_before:],
                    "evaluator_outcomes_supplied_to_learner":False,
                    "ordinary_feedback_scope":"native acknowledgment or native timeout feedback"}
                (output/f"{active}.json").write_text(json.dumps(data,indent=2))
                with (output/"records.jsonl").open("a") as f:
                    f.write(json.dumps(record)+"\n")
                completed += 1
                print(json.dumps({"trial":active,"reward":outcome.reward,"new_provider_events":sum(map(len,events.values()))}),flush=True)
            finally:
                if phase == "eval" and hasattr(current,"close"):
                    current.close()
            current = None
    except Exception as exc:
        retained = dict(systems)
        if current is not None:
            retained["active_clone"] = current
        (output/"failure.json").write_text(json.dumps({"trial":active,"exception_type":type(exc).__name__,
            "provider_error":getattr(exc,"diagnostics",{}),"completed_trials":completed,
            "native_reward":None,"policy":plan["failure_policy"],
            "usage":{a:{"acting":s.usage_records,"retrieval":getattr(s,"acting_aux_usage_records",[]),
                        "learning":getattr(s,"learning_usage_records",[])} for a,s in retained.items()}},indent=2))
        raise
    finally:
        cleanup = []
        for arm, system in systems.items():
            if hasattr(system,"close"):
                try:
                    system.close()
                except Exception as exc:
                    cleanup.append({"arm":arm,"exception_type":type(exc).__name__})
        if cleanup:
            (output/"cleanup-failures.json").write_text(json.dumps(cleanup))
            if sys.exc_info()[0] is None:
                raise RuntimeError("memory shutdown failed; study incomplete")
    if completed != len(plan["expected_trials"]):
        raise ValueError("incomplete declared trial set")
    (output/"completion.json").write_text(json.dumps({"completed_trials":completed,
        "plan_sha256":plan["plan_sha256"],"study_all_in_seconds":time.perf_counter()-started,
        "scope":plan["inference_scope"]},indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["plan","verify","run"])
    parser.add_argument("--upstream",required=True)
    parser.add_argument("--output",required=True)
    parser.add_argument("--project")
    parser.add_argument("--model")
    parser.add_argument("--arms",default="none,icl,notes,beliefs,mem0_fact,mem0_procedural")
    parser.add_argument("--prior-manifest",action="append",default=[])
    parser.add_argument("--protected-bsm-id",action="append",default=[])
    parser.add_argument("--runtime-root",action="append",default=[])
    parser.add_argument("--dependency-artifact",action="append",default=[])
    parser.add_argument("--pricing",help="explicit JSON quote, or null for unknown cost")
    parser.add_argument("--mem0-config",default="{}")
    args = parser.parse_args()
    source = actor.verify_upstream(args.upstream)
    actor.make_system_class(source)
    output = Path(args.output).resolve()
    if output.is_relative_to(SCRIPTS.parent) or output.is_relative_to(source):
        parser.error("private output outside sources required")
    if args.command == "plan":
        if not args.project or not args.model or args.pricing is None:
            parser.error("explicit project/model/pricing required, no inferred model defaults")
        plan = make_plan(source,output,project=args.project,model=args.model,arms=args.arms.split(","),
            prior_manifests=args.prior_manifest,runtime_roots=args.runtime_root,
            dependency_artifacts=args.dependency_artifact,pricing=json.loads(args.pricing),
            mem0_config=json.loads(args.mem0_config),protected_ids=args.protected_bsm_id)
        print(json.dumps({"manifest":str(output/"manifest.json"),"plan_sha256":plan["plan_sha256"],
                          "trials":len(plan["expected_trials"]),"paid_calls":0}))
    elif args.command == "verify":
        plan=json.loads((output/"manifest.json").read_text())
        verify_plan(plan,source,output)
        print(json.dumps({"verified":plan["plan_sha256"],"paid_calls":0}))
    else:
        run_plan(source,output)


if __name__ == "__main__":
    main()
