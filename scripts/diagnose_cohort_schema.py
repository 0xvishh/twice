"""Offline public-schema diagnostic; never loads task records or panel answers.

The recursive transforms below are simulations for this pinned schema only,
not a production provider adapter. They establish possible acceptance-set gaps,
not actual server enforcement of a keyword.
"""
import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import socket
import sys


def const_simulation(node, *, ignore=False):
    if isinstance(node, list):
        return [const_simulation(x, ignore=ignore) for x in node]
    if not isinstance(node, dict):
        return node
    result = {k: const_simulation(v, ignore=ignore)
              for k, v in node.items() if k != "const"}
    if "const" in node and not ignore:
        result["enum"] = [copy.deepcopy(node["const"])]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    def deny(*_args, **_kwargs):
        raise AssertionError("offline schema diagnostic forbids networking")
    socket.socket.connect = socket.socket.connect_ex = socket.create_connection = deny
    os.environ.update(HF_HUB_OFFLINE="1", LITELLM_LOCAL_MODEL_COST_MAP="True")
    import requests
    requests.adapters.HTTPAdapter.send = deny
    sys.path.insert(0, str(args.source.resolve()))
    from jsonschema import Draft202012Validator
    from src.tasks.cohort_studies.tool_schemas import ToolCallResponse
    schema = ToolCallResponse.model_json_schema()
    projected = const_simulation(schema)
    ignored = const_simulation(schema, ignore=True)
    def native(value):
        try:
            ToolCallResponse.model_validate(copy.deepcopy(value))
            return True
        except Exception:
            return False
    def check(value):
        return {"original": Draft202012Validator(schema).is_valid(copy.deepcopy(value)),
                "const_ignored_simulation": Draft202012Validator(ignored).is_valid(copy.deepcopy(value)),
                "singleton_enum_projection": Draft202012Validator(projected).is_valid(copy.deepcopy(value)),
                "native": native(value)}
    synthetic_expression = "CASE WHEN 1=1 THEN 'synthetic' ELSE 'other' END"
    actions = [{"tool": "get_database_metadata"}, {"tool": "get_data_summary"},
               {"tool": "query_sql", "sql": "SELECT 1"},
               {"tool": "estimate_survival_by_group", "group_expression": synthetic_expression},
               {"tool": "predict_cohort_survival", "group_expression": synthetic_expression},
               {"tool": "submit_cohort_report"}]
    valid = {a["tool"]: check({"thought": "", "tool_call": a}) for a in actions}
    missing = {tool: check({"thought": "", "tool_call": {"tool": tool}})
               for tool in ("query_sql", "estimate_survival_by_group", "predict_cohort_survival")}
    omission = check({"thought": "", "tool_call": {}})
    assert all(all(row.values()) for row in valid.values())
    assert all(row == {"original": False, "const_ignored_simulation": True,
                       "singleton_enum_projection": False, "native": False} for row in missing.values())
    assert all(omission.values())
    result = {"scope": "public synthetic schema only; zero requests, tasks, records or panel answers",
              "proof": "ignoring const permits missing-argument actions through other union branches; singleton enum prevents this in offline JSON Schema validation",
              "limitation": "not proof that the live provider ignored const, nor a general production schema adapter",
              "native_schema_sha256": hashlib.sha256(json.dumps(schema, sort_keys=True, separators=(",", ":")).encode()).hexdigest(),
              "six_valid_branches": valid, "missing_required_argument_cases": missing,
              "native_optional_default_omission": omission}
    text = json.dumps(result, indent=2) + "\n"
    if args.out:
        args.out.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        args.out.write_text(text)
        os.chmod(args.out, 0o600)
    print(text, end="")


if __name__ == "__main__":
    main()
