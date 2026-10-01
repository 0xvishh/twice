"""Read-only compatibility check and explicit install into a pinned checkout."""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
from pathlib import Path
import shutil
import subprocess

UPSTREAM_COMMIT = "5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26"
REQUIRED_DIST = ("hook.js", "events.js", "ledger/index.js", "knowledge/index.js")


def tree_hash(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError("symlinks are unsupported in pinned assets/state")
        if path.is_file():
            relative = path.relative_to(root).as_posix().encode()
            payload = path.read_bytes()
            digest.update(len(relative).to_bytes(8, "big"))
            digest.update(relative)
            digest.update(len(payload).to_bytes(8, "big"))
            digest.update(payload)
    return digest.hexdigest()


def check(upstream: Path, twice_dist: Path) -> dict:
    revision = subprocess.run(
        ["git", "-C", str(upstream), "rev-parse", "HEAD"],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    if revision != UPSTREAM_COMMIT:
        raise ValueError("unsupported CL-Bench revision")
    changes = subprocess.run(
        ["git", "-C", str(upstream), "diff", "HEAD", "--", "src"],
        capture_output=True, text=True, check=True,
    ).stdout
    if changes:
        raise ValueError("modified upstream source; use a clean pinned checkout")
    source = upstream / "src/systems/claude/system.py"
    syntax = ast.parse(source.read_text())
    cls = next(node for node in syntax.body if isinstance(node, ast.ClassDef)
               and node.name == "ClaudeCodeSystem")
    required = {"respond", "observe", "reset", "_initialize_workspace",
                "_docker_exec", "_record_turn_usage", "_run_claude"}
    methods = {node.name for node in cls.body if isinstance(node, ast.FunctionDef)}
    if not required <= methods:
        raise ValueError("unsupported Claude system API")
    missing = [name for name in REQUIRED_DIST if not (twice_dist / name).is_file()]
    return {
        "upstream_commit": revision, "api_compatible": True,
        "twice_dist_ready": not missing, "missing_build_files": missing,
        "twice_dist_sha256": tree_hash(twice_dist) if not missing else None,
        "auth_checked": False, "docker_checked": False,
        "native_runtime_verified": False, "frozen_evaluation_supported": False,
        "task_action_goal_coverage": "unsupported; only native CLI tool goals",
    }


def install(upstream: Path, twice_dist: Path) -> dict:
    report = check(upstream, twice_dist)
    if not report["twice_dist_ready"]:
        raise ValueError("build Twice first; no partial installation performed")
    target = upstream / "src/systems/twice_claude"
    if target.exists():
        raise ValueError("adapter already exists; inspect/remove it explicitly")
    target.mkdir()
    source = Path(__file__).resolve().parent
    for name in ("system.py", "doctor.py", "hook_bridge.mjs"):
        shutil.copy2(source / name, target / name)
    (target / "__init__.py").write_text(
        'from .system import TwiceClaudeSystem\n__all__ = ["TwiceClaudeSystem"]\n'
    )
    report["installed_package"] = str(target)
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check", "install"))
    parser.add_argument("--upstream", type=Path, required=True)
    parser.add_argument("--twice-dist", type=Path, required=True)
    args = parser.parse_args()
    try:
        function = check if args.command == "check" else install
        print(json.dumps(function(args.upstream.resolve(), args.twice_dist.resolve()), indent=2))
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        parser.exit(2, f"doctor: {exc}\n")


if __name__ == "__main__":
    main()
