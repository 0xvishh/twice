#!/usr/bin/env python3
"""Separate derived database drift/retention study. `plan` never calls a model."""
from __future__ import annotations

import argparse
from contextlib import closing
from dataclasses import asdict
import hashlib
import importlib
import json
import os
from pathlib import Path
import random
import re
import shutil
import sqlite3
import sys
import sysconfig
import time

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
import clbench_vertex as actor
from clbench_checkpoints import usage_summary

ARMS = {"none", "icl", "v2", "reset", "experience", "mem0_fact", "mem0_procedural"}
PERSISTENT = {"icl", "v2", "experience", "mem0_fact", "mem0_procedural"}
PINNED_DB = {"pre": "edf8ee80ff125de0bfd6c37a1d185efa9e3037ce28eb1bd1d32ae0829bd264a6",
             "post": "a53d523f70604be0e4328f3722417895250ac35e1127cc504b609576aee70fad"}
ARTIFACTS = {"pre": ("products.db", "questions.json"),
             "post": ("products_drifted.db", "questions_post_drift.json")}
NOTICE = ("NOTICE: The live database schema or contents may have changed since your earlier "
          "exploration. Inspect current metadata and data before relying on prior assumptions.")


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def file_hash(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def schema_hash(connection):
    return digest(connection.execute("SELECT type,name,tbl_name,sql FROM sqlite_master "
                                     "WHERE type IN ('table','view') ORDER BY type,name").fetchall())


def solution_group(question):
    """Evaluator-side exclusion only; never actor/proposer input."""
    sql = re.sub(r"'[^']*'|\b\d+(?:\.\d+)?\b", "?", question["sql"].lower())
    return digest(re.sub(r"\s+", " ", sql).strip())


def protected_ids(paths):
    ids = {"1", "2"}  # Development fixtures stay protected whether runs completed or not.
    hashes = {}
    for value in paths:
        path = Path(value).resolve()
        document = json.loads(path.read_text())
        hashes[str(path)] = file_hash(path)
        if "streams" in document:
            for stream in document["streams"]:
                ids.update(str(item["id"]) for item in stream["learn"])
                for panel in stream["panels"].values():
                    ids.update(str(item["id"]) for item in panel)
        elif document.get("kind") == "twice-derived-drift-v1":
            for partition in document["partitions"].values():
                ids.update(str(item["id"]) for item in partition)
        else:
            raise ValueError("unsupported protection manifest; do not silently ignore its IDs")
    return ids, hashes


def choose_partitions(pre, post, protected, seed, rollback=False):
    """Lock distinct IDs and independent solution groups for all learning/panels."""
    rng = random.Random(seed)
    pools = {}
    for stage, questions in (("pre", pre), ("post", post)):
        pool = [{"id": str(q["question_id"]), "index": i, "database": stage,
                 "content_sha256": digest(q), "split_group": solution_group(q)}
                for i, q in enumerate(questions) if str(q["question_id"]) not in protected]
        if len({q["id"] for q in pool}) != len(pool):
            raise ValueError("duplicate native IDs within artifact")
        rng.shuffle(pool)
        pools[stage] = pool
    if {q["id"] for q in pools["pre"]} & {q["id"] for q in pools["post"]}:
        raise ValueError("cross-artifact native ID collision needs explicit identity handling")
    # Panel groups are protected from every training stage, including optional rollback.
    specs = [("A_learn", "pre", 6), ("B_learn", "post", 10)]
    if rollback:
        specs.append(("A_return_learn", "pre", 2))
    result, learning_groups = {}, set()
    for name, stage, count in specs:
        if len(pools[stage]) < count:
            raise ValueError("insufficient unprotected experience IDs")
        result[name], pools[stage] = pools[stage][:count], pools[stage][count:]
        learning_groups.update(q["split_group"] for q in result[name])
    panel_groups = set()
    for name, stage in (("old_retention", "pre"), ("pre_transfer", "pre"), ("post_transfer", "post")):
        selected = []
        for q in list(pools[stage]):
            if q["split_group"] not in learning_groups | panel_groups:
                selected.append(q)
                panel_groups.add(q["split_group"])
                pools[stage].remove(q)
                if len(selected) == 3:
                    break
        if len(selected) != 3:
            raise ValueError("insufficient fresh disjoint solution-group panels; no task substitution")
        result[name] = selected
    result["pre_reserve"], result["post_reserve"] = pools["pre"], pools["post"]
    return result


def archive_paths(output, paths):
    """Private byte archives of source/dependencies; never store credentials/transcripts."""
    records = []
    seen = set()
    for label, value in paths:
        root = Path(value).resolve()
        if not root.exists():
            raise ValueError("required code/dependency artifact is missing")
        files = [root] if root.is_file() else []
        if root.is_dir():
            visited = set()
            for directory, directories, names in os.walk(root, followlinks=True):
                current = Path(directory).resolve()
                if current in visited:
                    directories[:] = []
                    continue
                visited.add(current)
                directories[:] = sorted(n for n in directories if n not in {".git", "__pycache__", ".aws", ".config"})
                files.extend(Path(directory)/name for name in sorted(names)
                             if name != ".env" and not name.startswith(".env.")
                             and name not in {"application_default_credentials.json", "credentials"})
        for original in files:
            if any(part in {".git", "__pycache__"} for part in original.parts) or original.suffix == ".pyc":
                continue
            relative = Path(original.name) if root.is_file() else original.relative_to(root)
            lexical_path = original.absolute()
            original = original.resolve()
            if original in seen:
                continue
            seen.add(original)
            archive = Path("source-frozen") / label / relative
            target = output / archive
            target.parent.mkdir(parents=True, exist_ok=True)
            before = file_hash(original)
            shutil.copyfile(original, target)
            if file_hash(original) != before or file_hash(target) != before:
                raise ValueError("source changed while freezing")
            records.append({"path": str(original), "archive": str(archive), "sha256": before,
                            "declared_path": str(lexical_path)})
    return records


def make_plan(source, output, *, project, model, arms, prior_manifests, pricing,
              bridge_command=None, mem0_config=None, runtime_roots=(), dependency_artifacts=(),
              seed=48017, rollback=False):
    source = actor.verify_upstream(source)
    actor.validate_identity(project, model, "global", "clbench-products-derived-drift-v1")
    actor.validate_pricing(pricing)
    if not prior_manifests or not runtime_roots:
        raise ValueError("explicit prior protection manifests and complete runtime code roots required")
    if not {"none", "icl"} <= set(arms) or len(set(arms)) != len(arms) or set(arms) - ARMS:
        raise ValueError("distinct supported arms must include genuine none and ICL controls")
    if {"v2", "reset"} & set(arms) and not bridge_command:
        raise ValueError("real Twice bridge required; no placeholder learner")
    if any(arm.startswith("mem0_") for arm in arms) and not mem0_config:
        raise ValueError("real SDK configuration required; no simulated competitor")
    if mem0_config and (not isinstance(mem0_config, dict) or set(mem0_config) - {
            "sdk_python", "sdk_cache", "embedding_model", "embedding_pricing", "sdk_rpc_timeout"}):
        raise ValueError("SDK configuration has unsupported or credential fields")
    protected, protection_hashes = protected_ids(prior_manifests)
    data = source / "data/database_exploration"
    artifacts = {}
    questions = {}
    for stage, (db_name, questions_name) in ARTIFACTS.items():
        db, question_file = data / db_name, data / questions_name
        if file_hash(db) != PINNED_DB[stage]:
            raise ValueError("database differs from pinned native fixture")
        with closing(sqlite3.connect(f"file:{db}?mode=ro", uri=True)) as connection:
            schema = schema_hash(connection)
        artifacts[stage] = {"db_path": str(db), "questions_path": str(question_file),
                            "db_sha256": file_hash(db), "questions_sha256": file_hash(question_file),
                            "schema_sha256": schema}
        questions[stage] = json.loads(question_file.read_text())
    partitions = choose_partitions(questions["pre"], questions["post"], protected, seed, rollback)
    output = Path(output).resolve()
    if output.exists():
        raise ValueError("new private plan directory required; no overwrite")
    output.mkdir(parents=True)
    code = [("adapters", SCRIPTS / name) for name in (
        "clbench_drift.py", "clbench_checkpoints.py", "clbench_vertex.py", "clbench_bridge.mjs",
        "continual_bench.py", "clbench_experience.py", "experience_memory.py", "clbench_mem0.py",
        "clbench_mem0_system.py", "clbench_mem0_worker.py", "requirements/memory-sdk.lock.txt")]
    # Distinct labels avoid same-named adapter collisions.
    code = [(f"adapter-{i}", path) for i, (_, path) in enumerate(code)]
    code += [("upstream-src", source / "src")]
    for stage, (db_name, question_name) in ARTIFACTS.items():
        code += [(f"data-{stage}-{name}", data / name) for name in (db_name, question_name)]
    if bridge_command:
        if "--twice" not in bridge_command:
            raise ValueError("bridge must declare its actual --twice source")
        twice = Path(bridge_command[bridge_command.index("--twice") + 1]).resolve()
        code += [("twice-src", twice / "src"), ("twice-lock", twice / "pnpm-lock.yaml"),
                 ("twice-package", twice / "package.json")]
        package = json.loads((twice / "package.json").read_text())
        if package.get("dependencies") or (twice / "node_modules").exists():
            code.append(("twice-node-dependencies", twice / "node_modules"))
        executable = shutil.which(bridge_command[0])
        if not executable or Path(executable).name != "node":
            raise ValueError("declare a direct Node bridge; shell indirection cannot be frozen")
        code.append(("node-interpreter", Path(executable)))
    code += [(f"runtime-{i}", path) for i, path in enumerate(runtime_roots)]
    code += [(f"dependency-{i}", path) for i, path in enumerate(dependency_artifacts)]
    shared = SCRIPTS.parent / "docs/research/CONTINUAL_PROTOCOL.md"
    protocol = SCRIPTS.parent / "docs/research/DRIFT_RETENTION_PROTOCOL.md"
    code += [("shared-protocol", shared), ("drift-protocol", protocol)]
    # Prime imports only: no ADC/session, memory worker or generation is constructed.
    actor.make_system_class(source)
    from src.registry import get_task_class
    get_task_class("database_exploration")
    importlib.import_module("src.trace_storage")
    importlib.import_module("google.auth.transport.requests")
    if "experience" in arms:
        importlib.import_module("clbench_experience")
    if any(arm.startswith("mem0_") for arm in arms):
        importlib.import_module("clbench_mem0_system")
        # Interpreter may be a symlink into the base runtime; use the declared venv
        # location, matching the native SDK wrapper's path repair.
        sdk_site = Path(mem0_config["sdk_python"]).absolute().parent.parent / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages"
        if not sdk_site.is_dir() or not any(sdk_site.is_relative_to(Path(p).resolve()) for p in runtime_roots):
            raise ValueError("runtime roots must cover the actual SDK site's entire imported code")
        cache = Path(mem0_config["sdk_cache"]).resolve()
        if not any(cache.is_relative_to(Path(p).resolve()) for p in dependency_artifacts):
            raise ValueError("dependency artifacts must archive the approved SDK model/tokenizer cache")
    # Whole stdlib plus loaded third-party package roots cover lazy submodules.
    stdlib = Path(sysconfig.get_path("stdlib"))
    code += [(f"stdlib-{i}", p) for i, p in enumerate(sorted(stdlib.iterdir()))
             if p.name not in {"site-packages", "__pycache__"} and (p.is_dir() or p.suffix in {".py", ".so"})]
    code.append(("python-interpreter", Path(sys.executable).resolve()))
    library = Path(sysconfig.get_config_var("LIBDIR")) / sysconfig.get_config_var("LDLIBRARY")
    if library.is_file():
        code.append(("python-library", library))
    for name, module in list(sys.modules.items()):
        for package in getattr(module, "__path__", ()) if "." not in name else ():
            package = Path(package)
            if "site-packages" in package.parts:
                code.append(("package-" + name, package))
        origin = getattr(module, "__file__", None)
        if origin and Path(origin).is_file():
            code.append(("module-" + name, Path(origin)))
    frozen = archive_paths(output, code)
    links = {}
    for _, value in code:
        root = Path(value).absolute()
        for path in ([root] + list(root.rglob("*")) if root.is_dir() else [root]):
            if path.is_symlink():
                links[str(path)] = str(path.resolve())
    configuration = {"project": project, "model": model, "location": "global",
                     "environment_lineage": "clbench-products-derived-drift-v1", "max_output_tokens": 8192,
                     "temperature": 0, "timeout": 120, "pricing": pricing, "bridge_command": bridge_command}
    stages = [{"id": "A", "database": "pre", "learn": "A_learn", "checkpoints": [0, 1, 2, 5, 6],
               "panels": ["old_retention", "pre_transfer"], "prior_experiences": 0},
              {"id": "B", "database": "post", "learn": "B_learn", "checkpoints": [0, 1, 2, 5, 10],
               "panels": ["old_retention", "post_transfer"], "prior_experiences": 6}]
    if rollback:
        stages.append({"id": "A_return", "database": "pre", "learn": "A_return_learn",
                       "checkpoints": [0, 1, 2], "panels": ["old_retention", "pre_transfer"],
                       "prior_experiences": 16})
    plan = {"kind": "twice-derived-drift-v1", "version": 1, "track": "derived",
            "inference_scope": "exploratory one catalog/environment/order; no official score or cross-domain claim",
            "upstream_commit": actor.UPSTREAM_COMMIT, "seed": seed, "arms": arms,
            "configuration": configuration, "mem0_configuration": mem0_config or {},
            "proposer_max_output_tokens": 8192, "artifacts": artifacts, "partitions": partitions,
            "stages": stages, "protected_manifest_hashes": protection_hashes,
            "source_archive": frozen, "runtime_symlinks": links,
            "runtime_code_roots": [str(Path(p).resolve()) for p in runtime_roots],
            "controls": {"none": "stateless native actor", "icl": "actual persistent prior training conversation",
                         "reset": "actual Twice store erased each completed episode if selected",
                         "transition_reset": sorted(set(arms) & PERSISTENT),
                         "memory_removed": "empty native learned-state clone at A end and B end for carry learners"},
            "native_rules": {"query_budget": 15, "answer_counts_toward_query_budget": False,
                             "schedule": "", "native_grading": True, "database_copy_per_trial": True},
            "notice_policy": "native ordinary migration notice on first B/return learning episode and every frozen post panel; old panels unchanged",
            "failure_policy": "halt on any provider/harness/learning contract failure; no retry or selective replacement",
            "output_privacy": "archives, snapshots and native traces private; no credentials/answers in public docs"}
    plan["expected_trials"] = expected_trials(plan)
    plan["plan_sha256"] = digest(plan)
    (output / "manifest.json").write_text(json.dumps(plan, indent=2))
    return plan


def expected_trials(plan):
    records = []
    branches = [(arm, "carry") for arm in plan["arms"]]
    def add(stage, k, instance, phase, panel, arm, branch):
        records.append({"trial": f"{stage['id']}-{branch}-{arm}-{phase}-k{k}-{panel}-i{instance['id']}",
                        "stage": stage["id"], "arm": arm, "branch": branch,
                        "phase": phase, "stage_exposures": k, "panel": panel, "instance": instance["id"]})
    for stage in plan["stages"]:
        if stage["id"] == "B":
            branches += [(arm, "transition_reset") for arm in plan["controls"]["transition_reset"]]
        learning = plan["partitions"][stage["learn"]]
        for k in range(len(learning)+1):
            if k:
                for arm, branch in branches:
                    add(stage, k, learning[k-1], "learn", "learn", arm, branch)
            if k in stage["checkpoints"]:
                for arm, branch in branches:
                    for panel in stage["panels"]:
                        for instance in plan["partitions"][panel]:
                            add(stage, k, instance, "eval", panel, arm, branch)
                    if branch == "carry" and arm in PERSISTENT and k == len(learning) and stage["id"] in {"A", "B"}:
                        for panel in stage["panels"]:
                            for instance in plan["partitions"][panel]:
                                add(stage, k, instance, "eval", panel, arm, "memory_removed")
    return records


def verify_imported_code(plan):
    frozen = {entry["path"]: entry["sha256"] for entry in plan["source_archive"]}
    for module in list(sys.modules.values()):
        origin = getattr(module, "__file__", None)
        if not origin or not Path(origin).is_file():
            continue
        path = Path(origin).resolve()
        if path.suffix == ".pyc":
            try:
                path = Path(importlib.util.source_from_cache(str(path)))
            except ValueError:
                raise ValueError("imported bytecode source cannot be verified")
        if str(path) not in frozen or file_hash(path) != frozen[str(path)]:
            raise ValueError("imported runtime code absent from frozen source archive")


def verify_runtime_artifacts(plan, output, cache):
    """Recheck subprocess dependencies too; stat cache avoids repeated giant SDK hashes."""
    for path, target in plan.get("runtime_symlinks", {}).items():
        if not Path(path).is_symlink() or str(Path(path).resolve()) != target:
            raise ValueError("frozen runtime symlink resolution changed")
    for entry in plan["source_archive"]:
        if str(Path(entry.get("declared_path", entry["path"])).resolve()) != entry["path"]:
            raise ValueError("frozen runtime symlink resolution changed")
        for path in (Path(entry["path"]), Path(output)/entry["archive"]):
            stat = path.stat()
            identity = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            if cache.get(str(path)) != identity:
                if file_hash(path) != entry["sha256"]:
                    raise ValueError("frozen runtime artifact changed before trial")
                cache[str(path)] = identity


def verify_plan(plan, source, output):
    claimed = plan["plan_sha256"]
    if digest({k: v for k, v in plan.items() if k != "plan_sha256"}) != claimed:
        raise ValueError("immutable drift plan changed")
    if plan["kind"] != "twice-derived-drift-v1" or plan["upstream_commit"] != actor.UPSTREAM_COMMIT:
        raise ValueError("unsupported drift plan identity")
    actor.verify_upstream(source)
    if plan["expected_trials"] != expected_trials(plan):
        raise ValueError("planned trial schedule does not match stage/control declarations")
    for path, target in plan.get("runtime_symlinks", {}).items():
        if not Path(path).is_symlink() or str(Path(path).resolve()) != target:
            raise ValueError("frozen runtime symlink resolution changed")
    for entry in plan["source_archive"]:
        if str(Path(entry.get("declared_path", entry["path"])).resolve()) != entry["path"]:
            raise ValueError("frozen runtime symlink resolution changed")
        if file_hash(entry["path"]) != entry["sha256"] or file_hash(Path(output) / entry["archive"]) != entry["sha256"]:
            raise ValueError("frozen source/artifact changed; register a new study")
    for path, expected in plan["protected_manifest_hashes"].items():
        if file_hash(path) != expected:
            raise ValueError("protection manifest changed after selection")
    all_items = [item for partition in plan["partitions"].values() for item in partition]
    if len({item["id"] for item in all_items}) != len(all_items):
        raise ValueError("split IDs overlap")
    protected, _ = protected_ids(plan["protected_manifest_hashes"])
    if any(item["id"] in protected for item in all_items):
        raise ValueError("protected instance entered drift study")
    training = {item["split_group"] for name, partition in plan["partitions"].items()
                if name.endswith("learn") for item in partition}
    panels = [item for name in ("old_retention", "pre_transfer", "post_transfer") for item in plan["partitions"][name]]
    if any(item["split_group"] in training for item in panels):
        raise ValueError("training/evaluation solution groups overlap")
    if len({item["split_group"] for item in panels}) != len(panels):
        raise ValueError("evaluation solution groups overlap")
    for item in all_items:
        q = json.loads(Path(plan["artifacts"][item["database"]]["questions_path"]).read_text())[item["index"]]
        if str(q["question_id"]) != item["id"] or digest(q) != item["content_sha256"] or solution_group(q) != item["split_group"]:
            raise ValueError("split content identity changed")


def select_native_instance(source, artifact, instance, private_dir, *, notice=False):
    """Use the explicitly correct native DB; never post-select the default drift schedule."""
    actor.make_system_class(source)  # Loads actual pinned interface and registry, no provider call.
    from src.registry import get_task_class
    private_dir = Path(private_dir)
    private_dir.mkdir(parents=True, exist_ok=False)
    db = private_dir / "episode.db"
    if file_hash(artifact["db_path"]) != artifact["db_sha256"] or file_hash(artifact["questions_path"]) != artifact["questions_sha256"]:
        raise ValueError("native artifact bytes changed before selection")
    shutil.copyfile(artifact["db_path"], db)
    if file_hash(db) != artifact["db_sha256"]:
        raise ValueError("private fixture copy changed")
    questions = json.loads(Path(artifact["questions_path"]).read_text())
    if digest(questions[instance["index"]]) != instance["content_sha256"]:
        raise ValueError("question does not match frozen instance")
    task = get_task_class("database_exploration")(
        schedule="", db_path=str(db), questions_path=artifact["questions_path"],
        num_instances=len(questions), max_queries_per_question=15)
    query = task.reset_baseline_instance(instance["index"])
    if query.instance_id != instance["id"] or schema_hash(task._conn) != artifact["schema_sha256"]:
        task._conn.close()
        raise ValueError("native ID/schema differs from declared stage")
    if notice:
        query.prompt = NOTICE + "\n\n" + query.prompt
    return task, query


def system_factory(source, plan, arm, output):
    config = dict(plan["configuration"], output_dir=str(output))
    if arm in {"none", "icl"}:
        # Declaring another arm's bridge must not give controls any memory RPCs.
        config.pop("bridge_command")
    if arm == "experience":
        from clbench_experience import make_experience_system_class
        config.pop("bridge_command")
        return make_experience_system_class(source)(**config, proposer_max_output_tokens=plan["proposer_max_output_tokens"])
    if arm.startswith("mem0_"):
        from clbench_mem0 import make_mem0_system_class
        config.pop("bridge_command")
        return make_mem0_system_class(source)(**config, **plan["mem0_configuration"], arm=arm)
    return actor.make_system_class(source)(**config, arm=arm)


def counters(system):
    return (len(system.usage_records), len(getattr(system, "acting_aux_usage_records", [])),
            len(getattr(system, "learning_usage_records", [])),
            getattr(system, "learning_seconds", None),
            sum(a["seconds"] for a in system.bridge_audits if a["operation"] in {"observe", "reset"}))


def trial_usage(system, before, elapsed):
    acting, aux, learning, seconds, bridge = before
    learning_s = ((system.learning_seconds - seconds) if seconds is not None else
                  sum(a["seconds"] for a in system.bridge_audits if a["operation"] in {"observe", "reset"}) - bridge)
    records = {"acting": system.usage_records[acting:],
               "retrieval": getattr(system, "acting_aux_usage_records", [])[aux:],
               "learning": getattr(system, "learning_usage_records", [])[learning:]}
    return records, learning_s


def assert_frozen(system, fingerprint, usage, learning_s):
    if system.fingerprint() != fingerprint or usage["learning"] or learning_s != 0:
        raise ValueError("evaluation changed learned state or performed learning")


def behavior_diagnostics(trace):
    """Ordinary trace proxies; errors/repeated SQL alone do not establish memory harm."""
    queries, errors, delivered = [], 0, 0
    for interaction in trace["interactions"]:
        response = interaction["response"]
        delivered += bool((response.get("metadata") or {}).get("context_injected"))
        action = response["action"]
        if isinstance(action, dict) and action.get("action", "").strip().upper() == "QUERY":
            queries.append(action["content"].strip().rstrip(";").strip())
            errors += bool(re.search(r"(?m)^ERROR:", interaction["observation"]["content"]))
    return {"sql_error_query_actions": errors,
            "repeated_identical_query_actions": len(queries)-len(set(queries)),
            "native_actions_with_context": delivered,
            "scope": "ordinary trace proxies, not causal attribution or semantic rediscovery"}


def run_plan(source, output, *, factory=system_factory):
    """Explicit run command only. Tests inject offline transports, never paid defaults."""
    output = Path(output).resolve()
    plan = json.loads((output / "manifest.json").read_text())
    verify_plan(plan, source, output)
    marker = output / "started.json"
    if marker.exists():
        raise ValueError("study already started; preserve partial run, no silent restart")
    marker.write_text(json.dumps({"plan_sha256": plan["plan_sha256"], "status": "started"}))
    from src.interface import run_task
    from src.trace_storage import TraceRecorder
    systems, opened = {}, []
    records, attempted = [], []
    expected = {entry["trial"] for entry in plan["expected_trials"]}
    runtime_cache = {}
    started = time.perf_counter()
    rng = random.Random(plan["seed"])
    def new(arm, label):
        system = factory(source, plan, arm, output / "systems" / label)
        opened.append((label, system))
        system.reset()
        return system
    def execute(arm, system, stage, local_k, instance, phase, panel, branch, state=None):
        tag = f"{stage['id']}-{branch}-{arm}-{phase}-k{local_k}-{panel}-i{instance['id']}"
        if tag not in expected or tag in attempted:
            raise ValueError("trial absent from immutable schedule or duplicated")
        attempted.append(tag)
        verify_runtime_artifacts(plan, output, runtime_cache)
        verify_imported_code(plan)
        before_usage = counters(system)
        before_state = system.fingerprint()
        trace_path = output / "traces" / f"{tag}.json"
        trace_path.parent.mkdir(exist_ok=True)
        task, initial = select_native_instance(source, plan["artifacts"][instance["database"]], instance,
                                               output / "fixtures" / tag,
                                               notice=(panel == "post_transfer" or (phase == "learn" and stage["id"] != "A" and local_k == 1)))
        executed = {"total": 0, "QUERY": 0, "ANSWER": 0}
        native_step = task.step
        def counted(response):
            executed["total"] += 1
            action = getattr(response.action, "action", "").strip().upper()
            if action in executed:
                executed[action] += 1
            return native_step(response)
        task.step = counted
        trace = TraceRecorder(system_name=system.name, task_name="database_exploration",
                              system_params={"arm": arm, "branch": branch},
                              task_params={"schedule": "", "database_stage": instance["database"]},
                              run_group_id=output.name, run_index=0, task_brief=task.get_agent_brief(),
                              phase=phase, live_trace_path=trace_path)
        begin = time.perf_counter()
        try:
            result = run_task(task, system, trace_recorder=trace, reset_system=False,
                              show_progress=False, phase=phase, initial_query=initial)
            elapsed = time.perf_counter() - begin
            usage, learning_s = trial_usage(system, before_usage, elapsed)
            if phase == "eval":
                assert_frozen(system, before_state, usage, learning_s)
            outcome, = result.instance_outcomes
            if outcome.instance_id != instance["id"]:
                raise ValueError("native outcome ID mismatch")
            data = trace.finalize(result)
            trace_path.write_text(json.dumps(data, indent=2))
            record = {"trial": tag, "plan_sha256": plan["plan_sha256"], "arm": arm, "branch": branch,
                      "stage": stage["id"], "phase": phase, "panel": panel, "instance": instance["id"],
                      "stage_exposures": local_k, "prior_experiences": (stage["prior_experiences"] if branch == "carry" else
                                                                          10 if stage["id"] == "A_return" else 0),
                      "database": instance["database"], "success": outcome.success, "reward": outcome.reward,
                      "status": "ok" if outcome.success else "task_failed", "native_outcome": asdict(outcome),
                      "executed_native_actions": executed,
                      "behavior_diagnostics": behavior_diagnostics(data),
                      "acting": usage_summary(usage["acting"] + usage["retrieval"], executed["total"], max(0, elapsed-learning_s)),
                      "learning": usage_summary(usage["learning"], 0, learning_s), "raw_usage": usage,
                      "state_before_sha256": before_state, "state_after_sha256": system.fingerprint(),
                      "snapshot_sha256": digest(state) if state is not None else None,
                      "trace_sha256": file_hash(trace_path), "cost_is_estimate": True,
                      "wall_total_s": elapsed}
            records.append(record)
            with (output / "records.jsonl").open("a") as stream:
                stream.write(json.dumps(record) + "\n")
        except Exception as exc:
            usage, learning_s = trial_usage(system, before_usage, time.perf_counter()-begin)
            (output / "failure.json").write_text(json.dumps({
                "trial": tag, "exception_type": type(exc).__name__, "provider_error": getattr(exc, "diagnostics", {}),
                "status": "incomplete", "raw_usage": usage, "learning_seconds": learning_s,
                "executed_native_actions": executed, "native_reward": None, "retry": False}, indent=2))
            raise
        finally:
            if task._conn is not None:
                task._conn.close()
    try:
        for arm in plan["arms"]:
            systems[(arm, "carry")] = new(arm, f"{arm}-carry")
        for stage in plan["stages"]:
            if stage["id"] == "B":
                for arm in plan["controls"]["transition_reset"]:
                    systems[(arm, "transition_reset")] = new(arm, f"{arm}-transition-reset")
            learning = plan["partitions"][stage["learn"]]
            for k in range(len(learning)+1):
                if k:
                    order = list(systems)
                    rng.shuffle(order)
                    for arm, branch in order:
                        execute(arm, systems[(arm, branch)], stage, k, learning[k-1], "learn", "learn", branch)
                if k not in stage["checkpoints"]:
                    continue
                evaluation = []
                for arm, branch in sorted(systems):
                    state = systems[(arm, branch)].snapshot()
                    path = output / "snapshots" / f"{stage['id']}-{branch}-{arm}-k{k}.json"
                    path.parent.mkdir(exist_ok=True)
                    path.write_text(json.dumps(state))
                    for panel in stage["panels"]:
                        for instance in plan["partitions"][panel]:
                            evaluation.append((arm, branch, panel, instance, state))
                    if branch == "carry" and arm in PERSISTENT and k == len(learning) and stage["id"] in {"A", "B"}:
                        empty = new(arm, f"empty-{stage['id']}-{arm}")
                        empty_state = empty.snapshot()
                        for panel in stage["panels"]:
                            for instance in plan["partitions"][panel]:
                                evaluation.append((arm, "memory_removed", panel, instance, empty_state))
                # Interleave arms on each exact question; serialize all calls.
                for panel in stage["panels"]:
                    for instance in plan["partitions"][panel]:
                        block = [item for item in evaluation if item[2] == panel and item[3]["id"] == instance["id"]]
                        rng.shuffle(block)
                        for arm, branch, _, _, state in block:
                            clone = new(arm, f"eval-{stage['id']}-{branch}-{arm}-k{k}-{panel}-{instance['id']}")
                            clone.restore(state, frozen=True)
                            execute(arm, clone, stage, k, instance, "eval", panel, branch, state)
                            if hasattr(clone, "close"):
                                clone.close()
        completion = {"status": "completed", "plan_sha256": plan["plan_sha256"],
                      "observed_trials": len(records), "expected_trials": len(expected),
                      "trial_ids_sha256": digest(sorted(expected)), "scope": plan["inference_scope"]}
        if {r["trial"] for r in records} != expected or len({r["trial"] for r in records}) != len(records):
            raise ValueError("incomplete/duplicate trial set")
        (output / "completion.json").write_text(json.dumps(completion, indent=2))
    except Exception as exc:
        if not (output / "failure.json").exists():
            (output / "failure.json").write_text(json.dumps({
                "status": "incomplete", "exception_type": type(exc).__name__,
                "provider_error": getattr(exc, "diagnostics", {}), "native_reward": None,
                "completed_trials": len(records), "retry": False,
                "scope": "setup/selection/snapshot/guard failure; full partial usage retained in all-usage.json"}, indent=2))
        raise
    finally:
        cleanup = []
        for label, system in opened:
            try:
                if hasattr(system, "close"):
                    system.close()
            except Exception as exc:
                cleanup.append({"system": label, "exception_type": type(exc).__name__})
        (output / "all-usage.json").write_text(json.dumps({label: {
            "acting": system.usage_records, "retrieval": getattr(system, "acting_aux_usage_records", []),
            "learning": getattr(system, "learning_usage_records", [])} for label, system in opened}, indent=2))
        (output / "run-lifecycle.json").write_text(json.dumps({"all_in_seconds": time.perf_counter()-started,
                                                             "cleanup_errors": cleanup}, indent=2))
        if cleanup and sys.exc_info()[0] is None:
            (output / "completion.json").unlink(missing_ok=True)
            (output / "failure.json").write_text(json.dumps({"status": "incomplete", "retry": False,
                                                              "exception_type": "CleanupError", "native_reward": None,
                                                              "cleanup_errors": cleanup}, indent=2))
            raise RuntimeError("native memory cleanup failed; study incomplete")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("command", choices=("plan", "run"))
    p.add_argument("--upstream", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--project")
    p.add_argument("--model")
    p.add_argument("--arms", default="none,icl,v2,reset,experience,mem0_fact,mem0_procedural")
    p.add_argument("--protect-manifest", action="append", default=[])
    p.add_argument("--runtime-code-root", action="append", default=[])
    p.add_argument("--dependency-artifact", action="append", default=[])
    p.add_argument("--bridge-command")
    p.add_argument("--mem0-config")
    p.add_argument("--pricing")
    p.add_argument("--seed", type=int, default=48017)
    p.add_argument("--rollback", action="store_true")
    args = p.parse_args()
    if args.command == "plan":
        if not args.project or not args.model or not args.pricing:
            p.error("plan requires explicit project/model/pricing; no provider defaults invented")
        plan = make_plan(Path(args.upstream), Path(args.output), project=args.project, model=args.model,
                         arms=args.arms.split(","), prior_manifests=args.protect_manifest,
                         pricing=json.loads(args.pricing), bridge_command=json.loads(args.bridge_command) if args.bridge_command else None,
                         mem0_config=json.loads(args.mem0_config) if args.mem0_config else None,
                         runtime_roots=args.runtime_code_root, dependency_artifacts=args.dependency_artifact,
                         seed=args.seed, rollback=args.rollback)
        print(json.dumps({"planned": str(Path(args.output)/"manifest.json"), "plan_sha256": plan["plan_sha256"],
                          "paid_calls": 0, "partition_counts": {k: len(v) for k, v in plan["partitions"].items()}}))
    else:
        actor.make_system_class(args.upstream)
        run_plan(Path(args.upstream), Path(args.output))


if __name__ == "__main__":
    main()
