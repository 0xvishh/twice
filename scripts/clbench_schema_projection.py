"""Prospective provider schema projection; no task repair or provider calls.

Replace schema-node string/number const with equivalent singleton enum. Native
Pydantic validation, required fields, defaults, unions and task behavior remain
unchanged. Install only in a newly registered study, before exact-body capture.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math


class SchemaProjectionError(ValueError):
    """Projection cannot preserve the declared provider-supported contract."""


# These are schema positions, not arbitrary mappings or annotation values.
_MAP_SCHEMAS = {"$defs", "definitions", "properties", "patternProperties", "dependentSchemas"}
_ARRAY_SCHEMAS = {"anyOf", "oneOf", "allOf", "prefixItems"}
_SINGLE_SCHEMAS = {"additionalProperties", "unevaluatedProperties", "propertyNames",
                   "contains", "additionalItems", "unevaluatedItems", "not", "if", "then", "else"}


def _supported_literal(value):
    # bool is a Python int subclass, but is not a supported numeric enum here.
    return (isinstance(value, str) or type(value) is int
            or (type(value) is float and math.isfinite(value)))


def _json_equal(a, b):
    if type(a) is bool or type(b) is bool:
        return type(a) is type(b) and a == b
    return a == b


def project_schema(schema):
    """Return a detached const->enum schema, failing closed for other const types.

    Traverse JSON Schema applicator positions only. A property *named* const,
    or a default/example containing that key, is ordinary data and survives.
    Other unsupported provider keywords are not stripped or reinterpreted.
    """
    def walk(node, path):
        if type(node) is bool:
            return node
        if not isinstance(node, dict):
            raise SchemaProjectionError(f"schema object/boolean required at {path}")
        out = copy.deepcopy(node)
        if "const" in node:
            literal = node["const"]
            if not _supported_literal(literal):
                raise SchemaProjectionError(f"only finite string/number const supported at {path}")
            if "enum" in node:
                values = node["enum"]
                if (not isinstance(values, list)
                        or not any(_json_equal(literal, value) for value in values)):
                    raise SchemaProjectionError(f"inconsistent const/enum unsupported at {path}")
            out.pop("const")
            out["enum"] = [copy.deepcopy(literal)]
        for key in _MAP_SCHEMAS & node.keys():
            if not isinstance(node[key], dict):
                raise SchemaProjectionError(f"schema map required at {path}/{key}")
            out[key] = {name: walk(value, f"{path}/{key}/{name}")
                        for name, value in node[key].items()}
        for key in _ARRAY_SCHEMAS & node.keys():
            if not isinstance(node[key], list):
                raise SchemaProjectionError(f"schema array required at {path}/{key}")
            out[key] = [walk(value, f"{path}/{key}/{i}") for i, value in enumerate(node[key])]
        for key in _SINGLE_SCHEMAS & node.keys():
            out[key] = walk(node[key], f"{path}/{key}")
        if "items" in node:
            value = node["items"]
            out["items"] = ([walk(item, f"{path}/items/{i}") for i, item in enumerate(value)]
                            if isinstance(value, list) else walk(value, f"{path}/items"))
        # Draft-07 dependencies can be either a schema or a list of names.
        if "dependencies" in node:
            if not isinstance(node["dependencies"], dict):
                raise SchemaProjectionError(f"dependencies map required at {path}")
            out["dependencies"] = {name: copy.deepcopy(value) if isinstance(value, list)
                                   else walk(value, f"{path}/dependencies/{name}")
                                   for name, value in node["dependencies"].items()}
        return out

    return walk(schema, "#")


def _digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return hashlib.sha256(raw).hexdigest()


class SchemaProjectionTransport:
    """Project before the capture delegate, which keeps its real provider delegate.

    Generation responses/errors are passed through without another invocation,
    local action edits or response retries. Also projects writer schemas when
    the system shares this transport; native SDK internals remain separately
    declared and unchanged. Diagnostics contain schema hashes only.
    """
    def __init__(self, capture):
        self.capture = capture
        self.projection_records = []

    def generate(self, body):
        if not isinstance(body, dict) or not isinstance(body.get("generationConfig"), dict):
            raise SchemaProjectionError("generationConfig object required")
        projected_body = copy.deepcopy(body)
        config = projected_body["generationConfig"]
        if "responseJsonSchema" in config:
            original = config["responseJsonSchema"]
            projected = project_schema(original)
            config["responseJsonSchema"] = projected
            self.projection_records.append({"revision": "const-singleton-enum-v1",
                "native_schema_sha256": _digest(original),
                "provider_schema_sha256": _digest(projected),
                "changed": original != projected})
        return self.capture.generate(projected_body)


def wrap_system(system, *, capture_dir, transport_factory=None):
    """Fresh registration factory: base -> projection -> capture -> provider.

    InputCapture.delegate remains the actual registered provider transport, so
    its authoritative attempt ledger and captured request body describe the
    same projected request. Neither wrapping nor import performs networking.
    """
    if getattr(system, "schema_projection_transport", None) is not None:
        raise SchemaProjectionError("system already schema-projected")
    if __package__:
        from .clbench_capture import wrap_system as capture_system
    else:
        from clbench_capture import wrap_system as capture_system
    capture_system(system, capture_dir=capture_dir, transport_factory=transport_factory)
    projection = SchemaProjectionTransport(system.transport)
    system.transport = projection
    system.schema_projection_transport = projection
    return system
