#!/usr/bin/env python3
"""Derived native cohort checkpoint runner. Planning and verification never call models."""
from __future__ import annotations

import argparse
from dataclasses import asdict
import importlib
import json
import os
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
PARAMS = {"schedule": "default", "repeat_instructions": True, "action_budget": 20}
CHECKPOINTS = [0, 1, 2, 5, 10]
SPLITS = {"learn":[1,2,4,5,8,9,12,13,16,17],
          "frozen_panel":[3,7,11],"final_reserve":[14,15,18]}
PINNED_FILES = {
    "metadata.json": "b601401fc4acfb45aa6b35aa891aeaa344b7d688cb7c84d9cba5fdca72be25b3",
    "ground_truth.json": "29871b21e79aa204cf9bf470fcfe81bc6727bbf06c94fdab598e7648876256a6",
    "instance_references.json": "b300baf4f8e6bcba247589b855763de05b1620b1a7450535003c84306d431c15"}


def native_task(source):
    actor.make_system_class(source)
    from src.registry import get_task_class
    return get_task_class("cohort_studies")(**PARAMS)


def identities(source):
    """Fresh full task per canonical selector; evaluator hashes never enter the actor."""
    actor.make_system_class(source)
    data = Path(source)/"data/cohort_studies/default"
    artifacts = {str(p.relative_to(data)):file_hash(p) for p in sorted(data.rglob("*")) if p.is_file()}
    if any(p.is_symlink() for p in data.rglob("*")) or any(artifacts.get(p) != sha for p,sha in PINNED_FILES.items()):
        raise ValueError("native frozen cohort data/ground-truth/reference identity differs from readiness pin")
    metadata = json.loads((data/"metadata.json").read_text())
    if metadata["n_instances"] != 20 or metadata["schedule_id"] != "default":
        raise ValueError("pinned native default must contain20 canonical cohort studies")
    from src.tasks.cohort_studies.tool_schemas import ToolCallResponse, build_submission_schema
    submission = build_submission_schema()
    if len(submission.model_fields) != 108:
        raise ValueError("native108-field submission contract changed")
    tools = {s["properties"]["tool"]["const"]
             for s in ToolCallResponse.model_json_schema()["$defs"].values()
             if "tool" in s.get("properties",{})}
    if len(tools) != 6:
        raise ValueError("native six-tool exploratory schema changed")
    schemas = {"tool":digest(ToolCallResponse.model_json_schema()),
               "submission":digest(build_submission_schema().model_json_schema())}
    result = []
    for index in range(20):
        task = native_task(source)
        if len(task.instances) != 20:
            raise ValueError("fresh task failed to construct entire canonical cohort sequence")
        try:
            query = task.reset_baseline_instance(index)
            info = task.instances[0].info
            if (info != task._metadata.instances[index] or task.canonical_instance_index(0) != index
                    or query.instance_index != 0 or file_hash(task.instances[0].db_path) != info.db_sha256):
                raise ValueError("fresh singleton selected wrong canonical cohort DB/index")
            result.append({"id":query.instance_id,"index":index,"native_local_index":0,
                "stage":info.stage_index,"db_filename":info.db_filename,
                "db_sha256":info.db_sha256,"prompt_sha256":digest(query.prompt)})
        finally:
            close_task(task)
    return result, {"path":str(data),"artifacts":artifacts,"schema_sha256":schemas,
                    "population_target_sha256":artifacts["ground_truth.json"],
                    "reference_baselines_sha256":artifacts["instance_references.json"]}


def close_task(task):
    if task._executor is not None:
        task._executor.conn.close()
        task._executor = None


def protected_instances(paths, explicit_ids=()):
    """Protect recorded cohort identities regardless of run completion; ignore other domains."""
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
                                 if str(item["id"]).startswith("cohort_studies:"))
        if "streams" in doc:
            recognized = True
            for stream in doc["streams"]:
                items = stream.get("learn", []) + [x for p in stream.get("panels", {}).values() for x in p]
                protected.update(str(item["id"]) for item in items
                                 if str(item["id"]).startswith("cohort_studies:"))
        if "protected_cohort_ids" in doc:
            recognized = True
            protected.update(doc["protected_cohort_ids"])
        if not recognized:
            raise ValueError("unsupported protection manifest; cannot infer safe unused IDs")
    if any(not isinstance(x, str) or not x.startswith("cohort_studies:") for x in protected):
        raise ValueError("explicit protection requires canonical cohort identities")
    return protected, hashes


def choose_partitions(items, protected):
    if len({x["id"] for x in items}) != len(items) or len({x["db_filename"] for x in items}) != len(items):
        raise ValueError("canonical native cohort identity collision")
    protected = set(protected) | {x["id"] for x in items if x["index"] == 0}
    lookup = {x["index"]: x for x in items}
    fixed = [i for indices in SPLITS.values() for i in indices]
    if any(i not in lookup or lookup[i]["id"] in protected for i in fixed):
        raise ValueError("fixed prospective cohort IDs unavailable/protected; no replacement selection")
    return {name:[lookup[i] for i in indices] for name,indices in SPLITS.items()}


def select_native_instance(source, item, corpus):
    data = Path(corpus["path"])
    for name,sha in corpus["artifacts"].items():
        if file_hash(data/name) != sha:
            raise ValueError("native cohort corpus changed before selection")
    task = native_task(source)
    try:
        if len(task.instances) != 20 or task.dataset_dir.resolve() != data.resolve():
            raise ValueError("fresh full native cohort/default dataset required")
        query = task.reset_baseline_instance(item["index"])
        info = task.instances[0].info
        actual = {"id":query.instance_id,"index":task.canonical_instance_index(0),
            "native_local_index":query.instance_index,"stage":info.stage_index,
            "db_filename":info.db_filename,"db_sha256":file_hash(task.instances[0].db_path),
            "prompt_sha256":digest(query.prompt)}
        if actual != item:
            raise ValueError("native canonical ID/stage/DB/prompt/local index mismatch")
        return task,query
    except Exception:
        close_task(task)
        raise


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


def sdk_launch_identity(sdk_python):
    """Admit the same pinned base interpreter; reject an unarchived different runtime."""
    lexical=Path(sdk_python).expanduser().absolute()
    target=lexical.resolve()
    actor_target=Path(sys.executable).resolve()
    cfg=lexical.parent.parent/'pyvenv.cfg'
    if target!=actor_target or not cfg.is_file():
        raise ValueError('SDK must use actor pinned base interpreter with explicit venv configuration')
    values=dict(line.split('=',1) for line in cfg.read_text().splitlines() if '=' in line)
    values={key.strip():value.strip() for key,value in values.items()}
    if (values.get('include-system-site-packages')!='false' or
            values.get('version_info')!='.'.join(map(str,sys.version_info[:3])) or
            Path(values.get('home','')).resolve()!=actor_target.parent):
        raise ValueError('SDK venv does not establish isolated matching base runtime')
    library=Path(sysconfig.get_config_var('LIBDIR'))/sysconfig.get_config_var('LDLIBRARY')
    shared=bool(sysconfig.get_config_var('PY_ENABLE_SHARED'))
    if shared and not library.is_file():
        raise ValueError('shared actor/SDK Python library is missing')
    return {'lexical_python':str(lexical),'real_interpreter':str(target),
        'interpreter_sha256':file_hash(target),'venv_configuration':str(cfg),
        'venv_configuration_sha256':file_hash(cfg),'version':list(sys.version_info[:3]),
        'shared_actor_stdlib':str(Path(sysconfig.get_path('stdlib')).resolve()),
        'python_linkage':'shared' if shared else 'static embedded in pinned interpreter',
        'shared_actor_library':str(library.resolve()) if library.is_file() else None,
        'library_sha256':file_hash(library) if library.is_file() else None,
        'scope':'SDK lexical launch and isolated venv share the fully archived actor base runtime'}


def standby_link(primary_path,plan):
    primary_path=Path(primary_path).resolve()
    primary=json.loads(primary_path.read_text())
    if (primary.get('kind')!='twice-derived-cohort-v1' or
            digest({k:v for k,v in primary.items() if k!='plan_sha256'})!=primary['plan_sha256']):
        raise ValueError('canonical primary cohort registration required')
    if any((primary_path.parent/name).exists() for name in
           ('study-started.json','records.jsonl','failure.json','completion.json')):
        raise ValueError('standby same-panel reuse must be preregistered before either study starts')
    if (primary.get('planned_standby_model')!=plan['configuration']['model'] or
            primary['configuration']['model']==plan['configuration']['model'] or
            primary['configuration']['project']!=plan['configuration']['project']):
        raise ValueError('primary must declare this distinct fixed standby model/project before calls')
    shared_config=lambda configuration:{key:value for key,value in configuration.items() if key not in {'model','pricing'}}
    if shared_config(primary['configuration'])!=shared_config(plan['configuration']):
        raise ValueError('standby common actor configuration differs')
    fields=('arms','seed','checkpoints','partitions','corpus','native_task_params',
            'writer_max_output_tokens','provider_runtime_registration','mem0_configuration')
    if any(primary[field]!=plan[field] for field in fields):
        raise ValueError('standby arms/native corpus/split/order/common provider policy differ')
    primary_code={item['path']:item['sha256'] for item in primary['source_archive']}
    if primary_code!={item['path']:item['sha256'] for item in plan['source_archive']}:
        raise ValueError('standby model strata must freeze identical implementation/runtime sources')
    return {'primary_manifest':str(primary_path),'primary_manifest_sha256':file_hash(primary_path),
        'primary_plan_sha256':primary['plan_sha256'],'primary_model':primary['configuration']['model'],
        'activation':'separate fixed-model fresh-memory stratum only after reviewed primary terminal infrastructure exhaustion',
        'panel_reuse':'prospectively declared same canonical panel across fixed-model strata; not fresh to both models',
        'comparisons':'within-model matched arms only; no pooled cross-model efficacy'}


def verify_standby_activation(plan,output):
    link=plan.get('standby_of')
    if link is None:
        return
    path=Path(link['primary_manifest'])
    if file_hash(path)!=link['primary_manifest_sha256']:
        raise ValueError('standby primary registration changed')
    failure_path=path.parent/'failure.json'
    activation_path=Path(output)/'standby-activation.json'
    if not failure_path.is_file() or (path.parent/'completion.json').exists() or not activation_path.is_file():
        raise ValueError('standby requires retained primary terminal failure and reviewed infrastructure activation receipt')
    failure=json.loads(failure_path.read_text());activation=json.loads(activation_path.read_text())
    if (failure.get('status')!='failed' or failure.get('exception_type') not in {'ProviderRequestError','MemoryWorkerError'} or
            activation.get('reason')!='provider_infrastructure_exhausted' or
            activation.get('reviewed_by_root') is not True or
            activation.get('primary_failure_sha256')!=file_hash(failure_path) or
            activation.get('standby_plan_sha256')!=plan['plan_sha256'] or
            not isinstance(activation.get('infrastructure_evidence'),list) or not activation['infrastructure_evidence']):
        raise ValueError('standby activation must attest actual infrastructure evidence, never score/schema/learner failure')


def make_plan(source, output, *, project, model, arms, prior_manifests, runtime_roots,
              pricing, mem0_config=None, dependency_artifacts=(), protected_ids=(), seed=61743,
              capture_factory_name=None, execution_registration=None,
              planned_standby_model=None,standby_primary_manifest=None):
    source = actor.verify_upstream(source)
    actor.validate_identity(project, model, "global", "clbench-cohort-native-default-v1")
    if planned_standby_model is not None:
        actor.validate_identity(project,planned_standby_model,'global','clbench-cohort-native-default-v1')
        if planned_standby_model==model or standby_primary_manifest is not None:
            raise ValueError('primary may declare one distinct fixed standby; standby may not chain models')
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
    if execution_registration is None:
        raise ValueError("freeze gated pending reviewed capture plus symmetric actor/native-SDK retry registration")
    execution_registration = Path(execution_registration).resolve()
    registration = json.loads(execution_registration.read_text())
    if (registration.get("status") != "offline_verified" or
            registration.get("actor_and_native_sdk_same_retry_policy") is not True):
        raise ValueError("reviewed symmetric native-provider runtime required")
    validate_execution_registration(registration)
    from clbench_transport import policy_from_config
    policy=policy_from_config(registration['retry_policy'])
    if policy.request_timeout_s!=120 or registration['quota_project_id'] not in {None,project}:
        raise ValueError('actor timeout120 and approved project/declared quota required')
    if any(a.startswith('mem0_') for a in arms):
        if (not {'sdk_python','sdk_cache','embedding_model','sdk_rpc_timeout'}<=set(mem0_config)
                or mem0_config['sdk_rpc_timeout']<policy.admission_budget_s):
            raise ValueError('explicit SDK identity/cache/embedding model/RPC timeout covering admission required')
    sdk_identity=(sdk_launch_identity(mem0_config['sdk_python'])
                  if any(a.startswith('mem0_') for a in arms) else None)
    resolve_capture_factory(capture_factory_name)
    protected, protection_hashes = protected_instances(prior_manifests, protected_ids)
    items, corpus = identities(source)
    protected.add(items[0]["id"])
    partitions = choose_partitions(items, protected)
    output = Path(output).resolve()
    if output.exists() or output.is_relative_to(SCRIPTS.parent) or output.is_relative_to(source):
        raise ValueError("fresh private output outside source required")
    output.mkdir(parents=True,mode=0o700)
    names = ["clbench_cohort.py", "clbench_drift.py", "clbench_checkpoints.py", "clbench_vertex.py", "continual_bench.py", "clbench_capture.py",
             "analyze_cohort.py","test_analyze_cohort.py","behavior_annotations.py"]
    names.append("clbench_transport.py")
    if "notes" in arms:
        names.append("clbench_notes.py")
        importlib.import_module("clbench_notes")
    if "beliefs" in arms:
        names += ["clbench_beliefs.py", "grounded_beliefs.py"]
        importlib.import_module("clbench_beliefs")
    if any(a.startswith("mem0_") for a in arms):
        names += ["clbench_mem0.py", "clbench_mem0_system.py", "clbench_mem0_worker.py", "requirements/memory-sdk.lock.txt",
                  "clbench_resilient_mem0.py", "clbench_resilient_mem0_system.py", "clbench_resilient_mem0_worker.py"]
        importlib.import_module("clbench_mem0_system")
        importlib.import_module("clbench_resilient_mem0_system")
        sdk_site = Path(mem0_config["sdk_python"]).absolute().parent.parent / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages"
        if not sdk_site.is_dir() or not any(sdk_site.is_relative_to(Path(p).resolve()) for p in runtime_roots):
            raise ValueError("freeze actual SDK site-packages runtime root")
        if not any(Path(mem0_config["sdk_cache"]).resolve().is_relative_to(Path(p).resolve()) for p in dependency_artifacts):
            raise ValueError("freeze actual SDK model/tokenizer cache")
    importlib.import_module("src.trace_storage")
    importlib.import_module("google.auth.transport.requests")
    code = [(f"adapter-{i}", SCRIPTS/name) for i, name in enumerate(names)]
    code += [("upstream-src", source/"src"), ("corpus", Path(corpus["path"])),
             ("shared-protocol", SCRIPTS.parent/"docs/research/CONTINUAL_PROTOCOL.md"),
             ("cohort-protocol", SCRIPTS.parent/"docs/research/COHORT_CHECKPOINT_PROTOCOL.md")]
    code += [("execution-registration",execution_registration)]
    if sdk_identity is not None:
        code += [('sdk-venv-configuration',Path(sdk_identity['venv_configuration'])),
                 ('sdk-interpreter',Path(sdk_identity['lexical_python']))]
    code += [(f"provider-worker-{i}",Path(p)) for i,p in enumerate(registration.get("source_files",[]))]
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
    plan = {"kind": "twice-derived-cohort-v1", "track": "derived", "upstream_commit": actor.UPSTREAM_COMMIT,
            "configuration": {"project": project, "model": model, "location": "global",
                "environment_lineage": "clbench-cohort-native-default-v1", "max_output_tokens": 8192,
                "temperature": 0, "timeout": 120, "pricing": pricing},
            "writer_max_output_tokens": 8192, "mem0_configuration": mem0_config,
            "sdk_launch_identity":sdk_identity,
            "capture_factory":capture_factory_name,"capture_required":True,
            "planned_standby_model":planned_standby_model,"standby_of":None,
            "registered_system_factory":"clbench_cohort:resilient_system_factory",
            "provider_runtime_registration":registration,
            "provider_runtime_registration_path":str(execution_registration),
            "provider_runtime_registration_sha256":file_hash(execution_registration),
            "arms": arms, "seed": seed, "checkpoints": CHECKPOINTS, "native_task_params": PARAMS,
            "partitions": partitions, "corpus": corpus, "source_archive": archived,
            "runtime_symlinks": links, "protected_manifest_hashes": protection_hashes,
            "protected_cohort_ids": sorted(protected),
            "prior_cohort_exposure": {"paid_actor_trials": 0,
                "static_provider_schema_requests":4,
                "static_provider_schema_requests_by_model":{"gemini-3.8-flash":2,"gemini-3.7-flash":2},
                "native_readiness_mock_developer_grading_indices":list(range(20)),
                "development": "canonical index0 reserved; all20 previously uniformly submitted and graded in unpaid native readiness, no real task model trials",
                "provenance": "COHORT_READINESS.md and COHORT_PROVIDER_CONTRACT.md; static schema requests did not include records/tasks/ground truth"},
            "billing_scope": {"actor_and_writer":"measured provider usage with explicit rate estimate",
                "mem0_all_in_monetary_cost":None if mem0_config.get("embedding_pricing") is None else "estimate",
                "unknown_embedding_quote":"retain measured embedding counts, no all-in monetary claim"},
            "inference_scope": "exploratory five observational/coding stages of one latent population; no unknown-world or independent-family claim",
            "feedback_policy": "ordinary tools including biased-study KL allowed; hidden population scores/reference outcomes never fed to learners",
            "failure_policy": "reviewed bounded infrastructure retries only; terminal after exhausted admission; retain every measured/unknown attempt; no task/answer/contract retry",
            "cache_policy": "no explicit cache; record implicit provider cache and randomized sequential interleaving",
            "runtime_code_roots": [str(Path(p).resolve()) for p in runtime_roots]}
    plan["expected_trials"] = expected_trials(plan)
    if standby_primary_manifest is not None:
        plan['standby_of']=standby_link(standby_primary_manifest,plan)
    plan["plan_sha256"] = digest(plan)
    (output/"manifest.json").write_text(json.dumps(plan, indent=2))
    return plan


def verify_plan(plan, source, output):
    if digest({k:v for k,v in plan.items() if k != "plan_sha256"}) != plan["plan_sha256"]:
        raise ValueError("immutable cohort plan changed")
    if (plan["kind"] != "twice-derived-cohort-v1" or plan["upstream_commit"] != actor.UPSTREAM_COMMIT
            or plan["native_task_params"] != PARAMS or plan["checkpoints"] != CHECKPOINTS):
        raise ValueError("native default/derived checkpoint contract changed")
    actor.verify_upstream(source)
    validate_execution_registration(plan['provider_runtime_registration'])
    if (file_hash(plan['provider_runtime_registration_path'])!=plan['provider_runtime_registration_sha256']
            or resolve_system_factory(plan.get('registered_system_factory')) is not resilient_system_factory
            or plan.get('capture_required') is not True):
        raise ValueError('reviewed runtime registration/capture contract changed')
    resolve_capture_factory(plan['capture_factory'])
    if plan.get('standby_of') is not None:
        link=plan['standby_of']
        if file_hash(link['primary_manifest'])!=link['primary_manifest_sha256']:
            raise ValueError('standby primary registration changed')
    if any(arm.startswith('mem0_') for arm in plan['arms']):
        if sdk_launch_identity(plan['mem0_configuration']['sdk_python'])!=plan['sdk_launch_identity']:
            raise ValueError('SDK launch runtime identity changed')
    if expected_trials(plan) != plan["expected_trials"]:
        raise ValueError("interleaved trial schedule changed")
    for path, sha in plan["protected_manifest_hashes"].items():
        if file_hash(path) != sha:
            raise ValueError("protection manifest changed")
    items, corpus = identities(source)
    protected, _ = protected_instances(plan["protected_manifest_hashes"], plan["protected_cohort_ids"])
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


def resolve_capture_factory(name):
    """Root supplies the capture implementation; do not duplicate delivery logging."""
    if not isinstance(name,str) or not name.startswith("clbench_capture:") or name.count(":") != 1:
        raise ValueError("explicit clbench_capture:factory registration required before freeze/run")
    module_name, function_name = name.split(":")
    factory = getattr(importlib.import_module(module_name),function_name)
    if not callable(factory):
        raise ValueError("capture factory must be callable")
    return factory


def validate_execution_registration(registration):
    from clbench_transport import policy_from_config
    if (registration.get('status')!='offline_verified' or
            registration.get('actor_and_native_sdk_same_retry_policy') is not True):
        raise ValueError('independently reviewed symmetric native-provider runtime required')
    if (registration.get("transport_factory") != "clbench_transport:make_transport_factory" or
            registration.get("mem0_factory") != "clbench_resilient_mem0_system:make_resilient_mem0_system_class"):
        raise ValueError("actual separate actor transport/native SDK factories required")
    policy_config=registration.get("retry_policy")
    required={'max_attempts','backoff_s','request_timeout_s','admission_budget_s',
              'max_retry_info_s','retry_read_timeout','retry_connect_timeout'}
    if not isinstance(policy_config,dict) or set(policy_config)!=required:
        raise ValueError('complete explicit retry policy required; no inferred policy defaults')
    policy_from_config(policy_config)
    if "quota_project_id" not in registration:
        raise ValueError("explicit quota project identity or null required")
    for source_file in registration.get('source_files',[]):
        path=Path(source_file).resolve()
        if not path.is_relative_to(SCRIPTS) or not path.is_file() or path.suffix!='.py':
            raise ValueError('provider registration source files must be adapter Python sources')


def resolve_system_factory(name):
    if name != "clbench_cohort:resilient_system_factory":
        raise ValueError("reviewed cohort composite factory required")
    return resilient_system_factory


def resilient_system_factory(source,plan,arm,output):
    """New-cohort composition; old actor/memory implementations stay unchanged."""
    from clbench_transport import make_transport_factory, policy_from_config
    registration=plan['provider_runtime_registration']
    validate_execution_registration(registration)
    policy=policy_from_config(registration['retry_policy'])
    output=Path(output)
    output.mkdir(parents=True,exist_ok=True,mode=0o700)
    journal=output/'actor-attempts.jsonl'

    def persist_attempt(receipt):
        raw=(json.dumps(receipt,sort_keys=True,allow_nan=False)+'\n').encode()
        fd=os.open(journal,os.O_APPEND|os.O_CREAT|os.O_WRONLY,0o600)
        try:
            os.fchmod(fd,0o600)
            with os.fdopen(fd,'ab',closefd=False) as out:
                out.write(raw);out.flush();os.fsync(fd)
        finally:
            os.close(fd)

    config=dict(plan['configuration'],output_dir=str(output))
    transport=make_transport_factory(policy=policy,pricing=config['pricing'],
        receipt_sink=persist_attempt,quota_project_id=registration['quota_project_id'])(
            config['project'],config['model'],config['location'],config['timeout'])
    config['transport']=transport
    if arm.startswith('mem0_'):
        from clbench_resilient_mem0_system import make_resilient_mem0_system_class
        system=make_resilient_mem0_system_class(source)(**config,**plan['mem0_configuration'],
            arm=arm,retry_policy=policy,adc_quota_project_id=registration['quota_project_id'])
    else:
        # Construct the original none/ICL/notes/beliefs with the registered delegate.
        if arm in {'notes','beliefs'}:
            module=importlib.import_module('clbench_'+arm)
            system=getattr(module,'make_'+arm+'_system_class')(source)(**config,
                writer_max_output_tokens=plan['writer_max_output_tokens'])
        else:
            system=actor.make_system_class(source)(**config,arm=arm)
    system.cohort_attempt_accounting=True
    system.cohort_arm=arm
    system.cohort_attempt_journal=journal
    return system


def ordinary_turns(data):
    """Copy actual capture attestations; absent intervention evidence stays unknown."""
    turns=[]
    for index,interaction in enumerate(data['interactions']):
        response=interaction.get('response') or {}
        metadata=response.get('metadata') or {}
        interventions=metadata.get('ordinary_interventions')
        if interventions is not None and not isinstance(interventions,list):
            raise ValueError('actual intervention attestation must be a list or unavailable')
        turn={'turn_index':index,'prompt':(interaction.get('query') or {}).get('prompt'),
            'action':response.get('action'),'observation':(interaction.get('observation') or {}).get('content'),
            'actor_input_capture':copy_json(metadata.get('actor_input_capture')),
            'captured_learning_origins':copy_json(metadata.get('captured_learning_origins')),
            'frozen_history_message_count':metadata.get('frozen_history_message_count'),
            'origin_scope':'explicit captured source links only; missing or semantic reuse unavailable'}
        # The behavior exporter treats omission as unavailable and [] as attested zero.
        if interventions is not None:
            turn['ordinary_interventions']=copy_json(interventions)
            interaction['ordinary_interventions']=copy_json(interventions)
        for field in ('actor_input_capture','captured_learning_origins','frozen_history_message_count'):
            if field in metadata and metadata[field] is not None:
                interaction[field]=copy_json(metadata[field])
        # Native source identities are not exporter episode/span references yet.
        interaction['learning_origin_mapping_status']='unavailable: source-inventory mapping not performed'
        turns.append(turn)
    return turns


def copy_json(value):
    return json.loads(json.dumps(value,allow_nan=False))


def ordinary_source(interaction):
    return {'prompt':interaction['query']['prompt'],'action':interaction['response']['action'],
            'observation':interaction['observation']['content']}


def map_learning_origins(data,arm,inventory,max_exposures):
    """Mechanical earlier same-arm source mapping; no claim of truth or semantic reuse."""
    for interaction in data['interactions']:
        origins=interaction.get('captured_learning_origins')
        interventions=interaction.get('ordinary_interventions')
        if not origins or not interventions:
            continue
        references=[]
        for origin in origins:
            for reference in origin['evidence']:
                identity=reference['native_instance_id']
                prior=inventory.get(arm,{}).get(identity)
                if prior is None or not 1<=prior['exposures']<=max_exposures:
                    raise ValueError('captured origin is not available earlier same-arm training evidence')
                if file_hash(prior['path'])!=prior['file_sha256']:
                    raise ValueError('captured origin training trace changed')
                history=json.loads(Path(prior['path']).read_text())
                index=reference['instance_span_index']
                if type(index) is not int or not 0<=index<len(history['interactions']):
                    raise ValueError('captured origin ordinary span missing')
                source=history['interactions'][index]
                if (source['query']['instance_id']!=identity or
                        digest(ordinary_source(source))!=reference['ordinary_source_sha256']):
                    raise ValueError('captured origin ordinary source identity/hash differs')
                field=reference['field'];quote=reference['quote']
                values=ordinary_source(source)
                if field not in values or not isinstance(quote,str) or not quote:
                    raise ValueError('captured origin quote/field malformed')
                content=(json.dumps(values[field],sort_keys=True,separators=(',',':'),ensure_ascii=False,
                                    allow_nan=False) if field=='action' else values[field])
                if quote not in content:
                    raise ValueError('captured origin quote absent from actual ordinary source')
                mapped={'episode':prior['episode'],'span_index':index}
                if mapped not in references:
                    references.append(mapped)
        if not references:
            raise ValueError('captured nonempty origin inventory contains no source evidence')
        for intervention in interventions:
            intervention['learning_provenance']=copy_json(references)
        interaction['learning_origin_mapping_status']='mapped earlier same-arm ordinary sources; truth/reuse unverified'
    for turn,interaction in zip(data.get('turns',[]),data['interactions']):
        if 'ordinary_interventions' in interaction:
            turn['ordinary_interventions']=copy_json(interaction['ordinary_interventions'])


def provider_attempt_inventory(system):
    """Match exact captured invocations to additive actual-send usage, never summaries."""
    if not getattr(system,'cohort_attempt_accounting',False):
        return None
    capture=getattr(system,'actor_input_capture',None)
    delegate=getattr(capture,'delegate',None) if capture is not None else system.transport
    if delegate is None or not callable(getattr(delegate,'audit',None)):
        raise ValueError('registered attempt-accounting transport has no audit')
    audit=delegate.audit()
    invocations=audit['invocations']
    requests=([json.loads(path.read_text()) for path in sorted(capture.directory.glob('request-*.json'))]
              if capture is not None else [])
    if len(requests)<len(invocations):
        raise ValueError('transport invocations exceed exact captured request inventory')
    for request,invocation in zip(requests,invocations):
        if request['request_body_sha256']!=invocation['payload_sha256']:
            raise ValueError('actual transport payload differs from captured invocation')
        if request['kind'] not in {'acting','learning_or_auxiliary'}:
            raise ValueError('unrecognized actual request purpose')
        phase='acting' if request['kind']=='acting' else 'learning'
        if phase=='learning' and getattr(system,'cohort_arm',None) not in {'notes','beliefs'}:
            raise ValueError('unexpected generic actor transport extraction/auxiliary call')
        invocation['cohort_phase']=phase
    audit['uncorrelated_capture_requests']=len(requests)-len(invocations)
    return audit


def attempt_events(system,inventory,start=0):
    result={'acting':[],'learning':[]}
    for invocation in inventory['invocations'][start:]:
        for receipt in invocation['attempts']:
            if not receipt['actual_send_started']:
                continue
            event=copy_json(receipt.get('normalized_usage'))
            if event is None:
                event=actor.normalize_usage({},system.model,system.pricing)
            event.update(call_type='completion',model=system.model,provider='vertex_ai',
                pricing_source=None if system.pricing is None else 'estimate:'+system.pricing['source'],
                pricing_error='transport attempt complete usage/price unavailable' if event.get('cost_usd') is None else None)
            operation=copy_json(event.pop('operation_metadata',{}) or {})
            raw_counts=copy_json(receipt.get('raw_usage_counts') or {})
            if operation.get('candidate_output_tokens') is None:
                operation['candidate_output_tokens']=raw_counts.get('candidatesTokenCount')
            event['metadata']=dict(event.get('metadata') or {},**operation,
                phase=invocation['cohort_phase'],transport_invocation_id=invocation['id'],
                transport_attempt_id=receipt['id'],actual_send_started=True,
                http_status=receipt.get('http_status'),exception_type=receipt.get('exception_type'),
                raw_usage_counts=raw_counts,
                usage_scope='one actual generation send; invocation summary is non-additive')
            result[invocation['cohort_phase']].append(event)
    return result


def cohort_trial_usage(system,before,elapsed,invocation_start):
    events,learning_s=trial_usage(system,before,elapsed)
    inventory=provider_attempt_inventory(system)
    if inventory is not None:
        attempts=attempt_events(system,inventory,invocation_start)
        # SDK auxiliary/extraction rows already count each wire attempt exactly once.
        events['acting']=attempts['acting']
        if getattr(system,'cohort_arm',None) in {'notes','beliefs'}:
            events['learning']=attempts['learning']
    return events,learning_s,inventory


def run_plan(source, output, *, factory=system_factory, capture_factory=None):
    from src.interface import run_task
    from src.trace_storage import TraceRecorder
    output = Path(output)
    plan = json.loads((output/"manifest.json").read_text())
    if factory is system_factory:
        factory = resolve_system_factory(plan.get("registered_system_factory"))
    if plan.get("capture_required") and capture_factory is None:
        capture_factory = resolve_capture_factory(plan.get("capture_factory"))
    verify_plan(plan, source, output)
    verify_standby_activation(plan,output)
    verify_imported_code(plan)
    if (output/"study-started.json").exists() or (output/"records.jsonl").exists():
        raise ValueError("already started: preserve terminal namespace, no selective resume")
    (output/"study-started.json").write_text(json.dumps({"plan_sha256":plan["plan_sha256"]}))
    systems, snapshots, completed, cache = {}, {}, 0, {}
    learning_inventory={arm:{} for arm in plan['arms']}
    started, active, current, active_task = time.perf_counter(), None, None, None
    failure_task_outcomes=[]
    try:
        for arm in plan["arms"]:
            active = f"setup-{arm}"
            systems[arm] = factory(source, plan, arm, output/"training"/arm)
            if capture_factory is not None:
                systems[arm] = capture_factory(systems[arm],capture_dir=output/"training"/arm/"captures")
            systems[arm].reset()
        verify_imported_code(plan)
        for number, spec in enumerate(plan["expected_trials"]):
            verify_runtime_artifacts(plan, output, cache)
            verify_imported_code(plan)
            arm, phase, k, item = spec["arm"], spec["phase"], spec["exposures"], spec["instance"]
            active = f"{number:03d}-{arm}-{spec['branch']}-{phase}-k{k}-study{item['index']}"
            # Capture each checkpoint once, after all arms finish its training step.
            if phase == "eval" and (arm, k) not in snapshots:
                snapshots[arm, k] = systems[arm].snapshot()
                (output/f"checkpoint-{arm}-k{k}.json").write_text(json.dumps(snapshots[arm,k]))
            current = systems[arm]
            if phase == "eval":
                current = factory(source, plan, arm, output/"frozen"/active)
                if capture_factory is not None:
                    current = capture_factory(current,capture_dir=output/"frozen"/active/"captures")
                state = snapshots[arm,0 if spec["branch"] == "memory_removed" else k]
                current.restore(state, frozen=True)
                if current.snapshot() != state:
                    raise ValueError("frozen restore changed checkpoint identity")
            task, query = select_native_instance(source, item, plan["corpus"])
            active_task = task
            trace = TraceRecorder(system_name=current.name, task_name="cohort_studies",
                system_params={"arm":arm}, task_params=PARAMS, run_group_id=output.name,
                run_index=0, task_brief=task.get_agent_brief(), phase=phase,
                live_trace_path=output/f"{active}.json")
            before, fp, trial_start = counters(current), current.fingerprint(), time.perf_counter()
            inventory_before=provider_attempt_inventory(current)
            invocation_start=0 if inventory_before is None else len(inventory_before['invocations'])
            audit_before = len(current.bridge_audits)
            try:
                result = run_task(task, current, trace_recorder=trace, reset_system=False,
                    show_progress=False, phase=phase, initial_query=query)
                elapsed = time.perf_counter()-trial_start
                events, learning_s, inventory = cohort_trial_usage(current,before,elapsed,invocation_start)
                if inventory is not None:
                    (output/f'{active}-provider-invocations.json').write_text(json.dumps(inventory,indent=2))
                    if inventory['uncorrelated_capture_requests']:
                        raise ValueError('capture/provider invocation correlation incomplete')
                outcome, = result.instance_outcomes
                if not 2 <= task.total_interactions <= 21 or not 0 <= outcome.metadata["steps"] <= 20:
                    raise ValueError("native cohort lifecycle exceeded two-phase/default budget contract")
                if (outcome.instance_id != item["id"] or outcome.instance_index != item["native_local_index"]
                        or task.canonical_instance_index(0) != item["index"]):
                    raise ValueError("native graded outcome identity mismatch")
                if phase == "eval":
                    assert_frozen(current, fp, events, learning_s)
                data = trace.finalize(result)
                data['turns'] = ordinary_turns(data)
                allowed_exposures=(0 if spec['branch']=='memory_removed' else k if phase=='eval' else k-1)
                map_learning_origins(data,arm,learning_inventory,allowed_exposures)
                record = {"trial":active, "plan_sha256":plan["plan_sha256"], **spec,
                    "status":"ok" if outcome.success else "task_failed", "measurement":"observed",
                    "reward":outcome.reward, "success":outcome.success,
                    "native_outcome":asdict(outcome),
                    "native_metrics":result.metrics,
                    "acting":usage_summary(events["acting"]+events["retrieval"],
                                           task.total_interactions, max(0,elapsed-learning_s)),
                    "learning":usage_summary(events["learning"],0,learning_s), "usage_events":events,
                    "state_before_sha256":fp, "state_after_sha256":current.fingerprint(),
                    "trace_sha256":digest(data), "cost_is_estimate":True,
                    "native_actions_with_context":sum(bool((x.get("response") or {}).get("metadata",{}).get("context_injected"))
                                                      for x in data["interactions"]),
                    "memory_audits":current.bridge_audits[audit_before:],
                    "evaluator_outcomes_supplied_to_learner":False,
                    "native_budgeted_exploration_actions":outcome.metadata["steps"],
                    "native_actor_completions":task.total_interactions,
                    "actor_transport_invocations":None if inventory is None else len(inventory['invocations'])-invocation_start,
                    "actor_actual_generation_sends":None if inventory is None else sum(
                        receipt['actual_send_started'] for invocation in inventory['invocations'][invocation_start:]
                        for receipt in invocation['attempts']),
                    "provider_invocation_audit":None if inventory is None else f'{active}-provider-invocations.json',
                    "native_local_instance_index":outcome.instance_index,
                    "canonical_selection_index":item["index"],
                    "ordinary_feedback_scope":"current-study tool observations/fit KL and submission acknowledgment; no population score"}
                (output/f"{active}.json").write_text(json.dumps(data,indent=2))
                if phase=='learn':
                    path=output/f'{active}.json'
                    learning_inventory[arm][item['id']]={'episode':active,'exposures':k,
                        'path':str(path),'file_sha256':file_hash(path)}
                    (output/'learning-source-inventory.json').write_text(json.dumps(learning_inventory,indent=2))
                with (output/"records.jsonl").open("a") as f:
                    f.write(json.dumps(record)+"\n")
                completed += 1
                print(json.dumps({"trial":active,"reward":outcome.reward,"new_provider_events":sum(map(len,events.values()))}),flush=True)
            except Exception:
                # A learner/provider failure after task.step must not erase an already computed native grade.
                failure_task_outcomes=[asdict(value) for value in task._instance_outcomes]
                raise
            finally:
                close_task(task)
                active_task = None
                if phase == "eval" and hasattr(current,"close"):
                    current.close()
            current = None
    except Exception as exc:
        retained = dict(systems)
        active_system_key=next((name for name,value in retained.items() if value is current),None)
        if current is not None and active_system_key is None:
            retained["active_clone"] = current
            active_system_key='active_clone'
        provider_inventories={}
        capture_accounting={}
        terminal_usage={a:{'acting':copy_json(s.usage_records),
            'retrieval':copy_json(getattr(s,'acting_aux_usage_records',[])),
            'learning':copy_json(getattr(s,'learning_usage_records',[]))} for a,s in retained.items()}
        additive_usage=copy_json(terminal_usage)
        for arm,system in retained.items():
            try:
                inventory=provider_attempt_inventory(system)
                if inventory is not None:
                    provider_inventories[arm]=inventory
                    attempts=attempt_events(system,inventory)
                    additive_usage[arm]['acting']=attempts['acting']
                    if getattr(system,'cohort_arm',None) in {'notes','beliefs'}:
                        additive_usage[arm]['learning']=attempts['learning']
            except Exception as accounting_error:
                provider_inventories[arm]={'accounting_error_type':type(accounting_error).__name__,
                    'known_usage_retained_in_actor_rows_and_private_journals':True}
            if getattr(system,'actor_input_capture',None) is not None:
                try:
                    from clbench_capture import reconcile_capture_usage
                    capture_accounting[arm]=reconcile_capture_usage(system)
                    if not getattr(system,'cohort_attempt_accounting',False):
                        repaired=capture_accounting[arm]['collections']
                        additive_usage[arm]={'acting':repaired['usage_records'],
                            'retrieval':repaired['acting_aux_usage_records'],'learning':repaired['learning_usage_records']}
                except Exception as capture_error:
                    capture_accounting[arm]={'reconciliation_error_type':type(capture_error).__name__,
                        'last_native_query':copy_json(system.actor_input_capture.last_native_query),
                        'private_capture_directory':str(system.actor_input_capture.directory)}
        (output/"failure.json").write_text(json.dumps({"status":"failed","trial":active,"exception_type":type(exc).__name__,
            "active_system_key":active_system_key,
            "provider_error":getattr(exc,"diagnostics",{}),"completed_trials":completed,
            "native_reward":None,"policy":plan["failure_policy"],
            "already_computed_native_outcomes":failure_task_outcomes,
            "capture_usage_reconciliation":capture_accounting,
            "provider_invocation_audits":provider_inventories,
            "native_sdk_provider_attempt_records":{name:copy_json(getattr(system,'provider_attempt_records',[]))
                for name,system in retained.items()},
            "old_terminal_usage_rows_scope":"non-additive diagnostics when authoritative transport attempt audit is available",
            "native_terminal_usage_diagnostics_nonadditive":terminal_usage,
            "usage":additive_usage},indent=2))
        raise
    finally:
        if active_task is not None:
            close_task(active_task)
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
    (output/"completion.json").write_text(json.dumps({"status":"completed","completed_trials":completed,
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
    parser.add_argument("--protected-cohort-id",action="append",default=[])
    parser.add_argument("--runtime-root",action="append",default=[])
    parser.add_argument("--dependency-artifact",action="append",default=[])
    parser.add_argument("--pricing",help="explicit JSON quote, or null for unknown cost")
    parser.add_argument("--mem0-config",default="{}")
    parser.add_argument("--capture-factory",help="registered clbench_capture:callable; required before freeze")
    parser.add_argument("--execution-registration",help="offline-verified symmetric actor/native-SDK runtime receipt")
    parser.add_argument('--planned-standby-model',help='primary preregisters one distinct fixed standby model before calls')
    parser.add_argument('--standby-primary-manifest',help='unstarted primary explicitly declaring this standby/same-panel reuse')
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
            mem0_config=json.loads(args.mem0_config),protected_ids=args.protected_cohort_id,
            capture_factory_name=args.capture_factory,execution_registration=args.execution_registration,
            planned_standby_model=args.planned_standby_model,standby_primary_manifest=args.standby_primary_manifest)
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
