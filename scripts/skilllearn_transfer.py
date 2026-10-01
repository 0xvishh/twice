#!/usr/bin/env python3
"""Unpaid native SkillLearnBench transfer admission/staging and negative-grader probe.

No actor transport, Docker start, package installation, or paid judge is implemented here.
The pinned native runner's verifier isolation must be repaired before an efficacy run.
"""
from __future__ import annotations

import argparse
import ast
import hashlib
import importlib.util
import json
import platform
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tomllib

COMMIT = "a0da045a8bf64b8a8ff20730c4d6ef10dc4e2c5b"
NEGATIVE_FIXTURE = "financial-analysis/financial-analysis-2"
# Apple's /usr/bin/git wrapper may write xcrun caches before executing Git.
# Use its real binary for the read-only, deny-write grading sandbox.
GIT = ("/Library/Developer/CommandLineTools/usr/bin/git"
       if Path("/Library/Developer/CommandLineTools/usr/bin/git").is_file() else shutil.which("git"))


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def file_hash(path):
    result = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1024*1024), b""):
            result.update(block)
    return result.hexdigest()


def verify_source(source):
    source = Path(source).resolve()
    head = subprocess.run([GIT, "--no-optional-locks", "-C", str(source), "rev-parse", "HEAD"],
                          check=True, capture_output=True, text=True).stdout.strip()
    if head != COMMIT:
        raise ValueError("official SkillLearnBench commit differs from pin")
    changed = subprocess.run([GIT, "--no-optional-locks", "-C", str(source), "diff", "HEAD", "--"],
                             check=True, capture_output=True, text=True).stdout
    if changed:
        raise ValueError("tracked native source/data changed")
    return source


def tracked_files(source):
    listing = subprocess.run([GIT, "--no-optional-locks", "-C", str(source), "ls-files", "-z"],
                             check=True, capture_output=True).stdout.decode().split("\0")
    return [source/relative for relative in listing if relative]


def python_imports(path):
    names = set()
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            names.add((node.module or "").split(".")[0])
    return sorted(names-{"", "__future__"})


def inventory(source):
    """Every native task remains admitted; metadata never enters learner bundles."""
    tasks = []
    for task in sorted((source/"tasks").iterdir()):
        if not task.is_dir():
            continue
        instances = []
        for instance in sorted(task.iterdir()):
            if not instance.is_dir():
                continue
            match = re.fullmatch(re.escape(task.name)+r"-(\d+)", instance.name)
            if not match:
                raise ValueError("unrecognized native instance directory; no silent omission")
            config = tomllib.loads((instance/"task.toml").read_text()) if (instance/"task.toml").exists() else {}
            files = {name: (instance/name).is_file() for name in ("instruction.md", "environment/Dockerfile", "tests/test.sh")}
            graders = sorted((instance/"tests").glob("*.py"))
            imports = sorted({name for grader in graders for name in python_imports(grader)})
            environment = config.get("environment", {})
            instances.append({"id": f"{task.name}/{instance.name}", "index": int(match[1]),
                              "admitted": True, "native_files": files,
                              "source_contract_ready": all(files.values()),
                              "grader_python_modules": imports,
                              "declared_required_env": environment.get("required_env", []),
                              "declared_resources": {k: environment[k] for k in
                                                     ("cpus", "memory_mb", "storage_mb", "gpus") if k in environment},
                              "grader_status": "not_executed", "actor_status": "not_executed"})
        instances.sort(key=lambda item: item["index"])
        if [item["index"] for item in instances] != list(range(1, len(instances)+1)):
            raise ValueError("native family is missing contiguous instance indices")
        tasks.append({"id": task.name, "instances": instances,
                      "training": instances[0]["id"], "evaluation": [item["id"] for item in instances[1:]]})
    if len(tasks) != 20 or sum(len(task["instances"]) for task in tasks) != 100:
        raise ValueError("pinned full admission must retain twenty tasks and one hundred instances")
    return tasks


def agent_registry(source):
    spec = importlib.util.spec_from_file_location("skilllearn_native_registry", source/"agents/__init__.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.AGENTS


def readiness(source):
    source = verify_source(source)
    agents = agent_registry(source)
    return {"kind": "skilllearn-readiness-v1", "upstream_commit": COMMIT,
            "native_source": str(source), "machine": platform.machine(), "platform": platform.system(),
            "docker_cli": shutil.which("docker"), "docker_daemon": "not_probed_by_doctor",
            "host_dependencies": {name: importlib.util.find_spec(name) is not None
                                  for name in ("anthropic", "openai", "rich", "json_repair", "pytest")},
            "native_agents": {name: {"required_env_names": value["env"],
                                     "model": "must be explicit in a future plan"} for name, value in agents.items()},
            "vertex_adc_native_support": False, "codex_core_native_support": "registry + core runner",
            "codex_generation_cli_routing": False,
            "native_eval_cli_dry_run_authenticates_anthropic_before_parsing": True,
            "native_default_eval_includes_training_instance": True,
            "native_verifier_files_mounted_before_actor": True,
            "paid_execution_ready": False,
            "blocking_contract": "verifier isolation, actual Docker readiness and explicit model/auth/usage prerequisites",
            "tasks": inventory(source), "paid_calls": 0}


def safe_copy_tree(source, destination):
    """Reject external links; preserve all ordinary native inputs, including project tests."""
    source = source.resolve()
    for path in source.rglob("*"):
        if path.is_symlink():
            raise ValueError("bundle source contains a symlink; resolve and preregister it explicitly")
    shutil.copytree(source, destination, ignore=shutil.ignore_patterns("skills"))


def stage_training(source, task, destination):
    instance = source/"tasks"/task["training"]
    allowed = {path.resolve() for path in tracked_files(source)}
    ordinary = [instance/"instruction.md"] + [path for path in (instance/"environment").rglob("*")
                                                   if path.is_file() and "skills" not in path.relative_to(instance/"environment").parts]
    if any(path.resolve() not in allowed for path in ordinary):
        raise ValueError("untracked file cannot enter learner-visible native inputs")
    target = destination/task["id"]
    target.mkdir(parents=True, exist_ok=False)
    shutil.copyfile(instance/"instruction.md", target/"instruction.md")
    safe_copy_tree(instance/"environment", target/"environment")
    # Empty skills is exactly the native non-oracle build-context policy.
    (target/"environment/skills").mkdir(exist_ok=True)
    for raw in (target/"environment/Dockerfile").read_text().splitlines():
        fields = raw.strip().split()
        if fields and fields[0].upper() == "COPY":
            values = [field for field in fields[1:] if not field.startswith("--")]
            if len(values) >= 2 and values[0].startswith("skills/"):
                relative = Path(values[0][len("skills/"):])
                if relative.is_absolute() or ".." in relative.parts:
                    raise ValueError("native COPY skill path escapes build context")
                (target/"environment/skills"/relative).mkdir(parents=True, exist_ok=True)
    return [{"path": str(path.relative_to(destination)), "sha256": file_hash(path)}
            for path in sorted(target.rglob("*")) if path.is_file()]


def native_job_config(tasks, configs, repeats):
    if repeats < 1 or type(repeats) is not int or not configs or len(configs) != len(set(configs)):
        raise ValueError("positive repeats and distinct configurations required")
    return [{"task": instance, "configs": list(configs), "repeats": repeats}
            for task in tasks for instance in task["evaluation"]]


def prepare(source, output):
    source = verify_source(source)
    output = Path(output).resolve()
    if output.exists():
        raise ValueError("fresh private output required; no overwrite")
    output.mkdir(parents=True)
    tasks = inventory(source)
    report = readiness(source)
    (output/"admission.json").write_text(json.dumps({"tasks": tasks, "paid_calls": 0,
                                                    "status": "all_native_tasks_admitted_not_executed"}, indent=2))
    archive = output/"native-source-frozen"
    hashes = []
    for path in tracked_files(source):
        if path.is_symlink():
            raise ValueError("tracked upstream symlink needs explicit review")
        relative = path.relative_to(source)
        target = archive/relative
        target.parent.mkdir(parents=True, exist_ok=True)
        before = file_hash(path)
        shutil.copyfile(path, target)
        if before != file_hash(path) or before != file_hash(target):
            raise ValueError("native artifact changed during archive")
        hashes.append({"path": str(relative), "sha256": before})
    training_files = []
    for task in tasks:
        training_files.extend(stage_training(source, task, output/"learner-visible-training"))
    definition = {"kind": "skilllearn-unpaid-transfer-readiness-v1", "upstream_commit": COMMIT,
                  "native_source": str(source), "tasks": tasks, "full_task_admission": True,
                  "train_instances": [task["training"] for task in tasks],
                  "evaluation_instances": [item for task in tasks for item in task["evaluation"]],
                  "extra_sibling_instructions": 0, "native_artifacts": hashes,
                  "learner_visible_files": training_files,
                  "native_no_skill_jobs": native_job_config(tasks, ["no_skill"], 1),
                  "execution_status": "not_launched", "paid_calls": 0,
                  "scope": "setup/admission/native-grader plumbing only; not performance or a completed transfer study",
                  "readiness": {k: v for k, v in report.items() if k != "tasks"},
                  "adapter_source_sha256": file_hash(Path(__file__)),
                  "failure_policy": "retain every admission/setup failure; no selective task removal or rerun"}
    definition["manifest_sha256"] = digest(definition)
    (output/"manifest.json").write_text(json.dumps(definition, indent=2))
    (output/"native-no-skill-job-config.json").write_text(json.dumps(definition["native_no_skill_jobs"], indent=2))
    shutil.copyfile(__file__, output/"adapter-frozen.py")
    return definition


def verify_prepared(output):
    output = Path(output).resolve()
    document = json.loads((output/"manifest.json").read_text())
    if digest({k: v for k, v in document.items() if k != "manifest_sha256"}) != document["manifest_sha256"]:
        raise ValueError("immutable preparation manifest changed")
    jobs = json.loads((output/"native-no-skill-job-config.json").read_text())
    if jobs != document["native_no_skill_jobs"] or jobs != native_job_config(document["tasks"], ["no_skill"], 1):
        raise ValueError("native transfer job config changed or includes unregistered instances")
    source = verify_source(document["native_source"])
    if file_hash(__file__) != document["adapter_source_sha256"] or file_hash(output/"adapter-frozen.py") != document["adapter_source_sha256"]:
        raise ValueError("adapter source changed after readiness freeze")
    for record in document["native_artifacts"]:
        if file_hash(source/record["path"]) != record["sha256"] or file_hash(output/"native-source-frozen"/record["path"]) != record["sha256"]:
            raise ValueError("native source/archive changed")
    for record in document["learner_visible_files"]:
        if file_hash(output/"learner-visible-training"/record["path"]) != record["sha256"]:
            raise ValueError("learner-visible training input changed")
    actual = {str(path.relative_to(output/"learner-visible-training"))
              for path in (output/"learner-visible-training").rglob("*") if path.is_file()}
    if actual != {entry["path"] for entry in document["learner_visible_files"]}:
        raise ValueError("unregistered file appeared in learner-visible training input")
    return document


def negative_grader_probe(source, output):
    """Run original pure-stdlib grader functions with declared host path remapping.

    Invoke this under a deny-network OS sandbox. It is not the Linux test.sh
    installation/image wrapper, and cannot establish native container readiness.
    """
    source = verify_source(source)
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    denied = False
    try:
        with socket.socket() as connection:
            connection.connect(("127.0.0.1", 9))
    except PermissionError:
        denied = True
    except OSError:
        pass
    if not denied:
        raise RuntimeError("OS network denial must be demonstrated, not assumed")
    native = source/"tasks"/NEGATIVE_FIXTURE/"tests/test_outputs.py"
    spec = importlib.util.spec_from_file_location("skilllearn_native_negative_grader", native)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.GROUND_TRUTH = str(native.parent/"expected_output.json")
    module.OUTPUT_FILE = str(output/"answers.json")
    cases = []
    for name, content in (("missing_output", None), ("empty_object", {})):
        answer = Path(module.OUTPUT_FILE)
        answer.unlink(missing_ok=True)
        if content is not None:
            answer.write_text(json.dumps(content))
        assertions = []
        for function in (module.test_file_exists, module.test_answer_quality):
            try:
                function()
                status = "passed"
            except (AssertionError, FileNotFoundError) as exc:
                status = type(exc).__name__
            assertions.append({"function": function.__name__, "status": status})
        passed = all(item["status"] == "passed" for item in assertions)
        if passed:
            raise RuntimeError("known-negative fixture unexpectedly passed; halt")
        cases.append({"case": name, "assertions": assertions, "test_only_reward": 0})
    record = {"upstream_commit": COMMIT, "fixture": NEGATIVE_FIXTURE,
              "native_grader_sha256": file_hash(native), "network": "OS_denied_and_demonstrated",
              "path_remapping": {"GROUND_TRUTH": "original evaluator-only expected_output.json",
                                 "OUTPUT_FILE": "fresh private probe/answers.json"},
              "native_functions_unchanged": True, "native_linux_wrapper_executed": False,
              "cases": cases, "paid_calls": 0, "scope": "TEST ONLY native negative grading plumbing, no task performance"}
    (output/"negative-grader.json").write_text(json.dumps(record, indent=2))
    return record


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("doctor", "prepare", "verify", "negative-probe", "run"))
    parser.add_argument("--upstream", required=True)
    parser.add_argument("--output")
    args = parser.parse_args()
    if args.command == "doctor":
        report = readiness(Path(args.upstream))
        print(json.dumps({k: v for k, v in report.items() if k != "tasks"}, indent=2))
    elif args.command == "run":
        raise RuntimeError("paid/native execution refused: pinned runner exposes /tests to actors; Docker and isolated grader backend unproven")
    else:
        if not args.output:
            parser.error("this command needs a fresh private --output")
        if args.command == "prepare":
            try:
                document = prepare(Path(args.upstream), Path(args.output))
            except Exception as exc:
                output = Path(args.output)
                if output.is_dir() and not (output/"manifest.json").exists():
                    (output/"preparation-failure.json").write_text(json.dumps({"status": "setup_incomplete",
                                                                            "exception_type": type(exc).__name__,
                                                                            "paid_calls": 0, "native_reward": None}, indent=2))
                raise
            print(json.dumps({"manifest": str(Path(args.output)/"manifest.json"),
                              "manifest_sha256": document["manifest_sha256"], "tasks": len(document["tasks"]),
                              "training": len(document["train_instances"]), "evaluation": len(document["evaluation_instances"]), "paid_calls": 0}))
        elif args.command == "verify":
            document = verify_prepared(args.output)
            print(json.dumps({"verified": document["manifest_sha256"], "paid_calls": 0}))
        else:
            record = negative_grader_probe(Path(args.upstream), Path(args.output))
            print(json.dumps({"fixture": record["fixture"], "cases": len(record["cases"]), "network": record["network"], "scope": record["scope"], "paid_calls": 0}))


if __name__ == "__main__":
    main()
