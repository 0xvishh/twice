# Prospective const projection

This is a provider-boundary compatibility revision, implemented separately from
the retained terminal cohort study. It uses public native schema definitions
and synthetic actions only; it has made no provider request and inspected no
panel answer. The [mechanism review](COHORT_SCHEMA_MECHANISM_REVIEW.md) records
the possible acceptance gap, without claiming its cause is proven on the server.

Google's [Vertex Java generation-config reference](https://docs.cloud.google.com/java/docs/reference/google-cloud-vertexai/latest/com.google.cloud.vertexai.api.GenerationConfigOrBuilder)
lists string/number `enum`, references, unions and required fields for
`responseJsonSchema`; `const` is absent. The [Gemini API reference](https://ai.google.dev/api/generate-content#v1beta.GenerationConfig)
has the same supported-keyword list. The [structured-output guide](https://ai.google.dev/gemini-api/docs/generate-content/structured-output?hl=en)
says unsupported schema properties are ignored. These documents justify a
compatibility hypothesis; they do not identify why any particular response
was generated. `const: value` and `enum: [value]` admit the same value under
[JSON Schema semantics](https://json-schema.org/understanding-json-schema/reference/generic).

`scripts/clbench_schema_projection.py` provides `project_schema(schema)` and
`wrap_system(system, *, capture_dir, transport_factory=None)`. The latter first
installs the existing exact-input capture wrapper, then installs a projection
transport in front of it. The call order is native body construction,
projection, exact-body capture, registered provider transport. Capture's
delegate stays the real provider, and its request SHA matches the provider's
payload SHA. No paid call, auth resolution or child worker starts on import or
wrapping. Register the new module and its tests in any prospective source freeze.

The projection visits schema applicator positions only, so a property named
`const`, or literal data inside defaults/examples/enums, remains intact. It
changes only finite string/number `const` constraints into singleton enums;
other const types and contradictory const/enum combinations fail closed.
Existing required lists, unions, references, defaults, bounds and the native
Pydantic validator stay unchanged. It does not require the optional `tool`
field: an empty native tool object still defaults to metadata. It does not
repair responses, fill missing arguments, select tools, retry actions, prune
branches or strip other unsupported schema properties. A shared actor/writer
transport applies the same projection to both kinds of invocation. Native
Mem0 SDK-internal schemas use their separately registered unchanged path.

The offline tests use actual pinned native tool classes and the existing actor
and capture wrapper with a mocked provider. They check all six public valid
branches, missing required arguments, unknown and cross-tag combinations,
legal default omission, the unchanged 108-float submission schema, annotation
data preservation and exact forwarding. The invalid prediction is still
rejected by native validation after one mock response with its usage retained.
Neither learned store nor the original body changes. These tests establish
local contract equivalence for the fixtures, not provider enforcement or
learning performance. A separate prospectively frozen six-branch live schema
gate is required before a new cohort study.

The native cohort has no ordinary malformed-response recovery contract: the
runner recognizes only a narrow `LLM call failed:` RuntimeError path and the
cohort inherits `handle_system_error` returning `None`. Therefore continuing
independent trials after invalid actions must be an explicitly derived study
policy with incomplete native rewards null. A transaction-based policy should
clone the committed learner before each assigned training opportunity, commit
only on complete task and learner update, discard a failed clone while retaining
all usage/receipts, and preserve any native grade computed before a later
learning failure. Report assigned, task-completed and learner-committed counts
separately. This document proposes that policy; this module does not implement
it or alter the preserved primary/standby studies.

```sh
PYTHONDONTWRITEBYTECODE=1 HF_HUB_OFFLINE=1 LITELLM_LOCAL_MODEL_COST_MAP=True \
  /private/tmp/twice-cohort-actor-runtime-draft-20261001/project/.venv/bin/python \
  -m unittest scripts.test_clbench_schema_projection -v
```
