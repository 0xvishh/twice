# Cohort tool-schema mechanism review

The native schema has a plausible provider constraint gap. This review uses only
the pinned public tool definitions and synthetic values. It does not inspect
panel answers, execute cohort tools, regenerate a failed action, or establish
that a live server ignored `const`.

At upstream `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`, each of the six union
branches declares `tool: Literal[...]` with a default. Pydantic emits a string
`const` and `default`; `tool` is optional. `query_sql` requires `sql`, and the two
survival tools require `group_expression`. Metadata, summary and submission
signal branches require no tool arguments. See [native tool definitions](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/tasks/cohort_studies/tool_schemas.py).

The [official JSON-schema generation reference](https://ai.google.dev/api/generate-content#v1beta.GenerationConfig)
lists enum, references, unions and required fields among supported JSON Schema
features; it does not list `const`. The [Vertex structured-output guide](https://cloud.google.com/vertex-ai/generative-ai/docs/multimodal/control-generated-output)
states that unsupported schema fields can be accepted and ignored. The latter
guide describes `responseSchema`, so it is supporting context rather than
direct evidence of enforcement by this study's `responseJsonSchema` endpoint.

`diagnose_cohort_schema.py` verifies the resulting possible gap with network
denied. Three synthetic actions omit the selected tool's required argument.
The complete original JSON schema and native Pydantic reject all three. Removing
`const` as a simulation makes all three valid through an argument-free union
branch. Replacing each `const: value` with `enum: [value]` rejects all three
while retaining acceptance of all six valid synthetic tool branches and native
default omission. This is a falsifiable mechanism explanation, not attribution
of the retained failed model response to a proven provider implementation bug.

```sh
PYTHONDONTWRITEBYTECODE=1 /private/tmp/twice-cohort-offline-20261001/project/.venv/bin/python \
  scripts/diagnose_cohort_schema.py --source /private/tmp/twice-clbench-source \
  --out /private/tmp/twice-cohort-schema-mechanism-20261001/proof.json
```

For a future cohort, a separate pre-send schema adapter can replace singleton
`const` constraints with equivalent singleton enums. Preserve existing required
lists, refs, unions, bounds and native local response validation; retain both
schema hashes and exact transformed paths. Apply the projection once before
the bounded transport; all retries must retain its exact resulting bytes.
Do not add missing arguments, prune branches, force a preferred tool, repair
responses, or regenerate on validation failure. Making `tool` required would
narrow the native accepted set, because `{tool_call: {}}` legally takes a native
default; that change cannot be called exact validation equivalence.

A production traversal must distinguish schema keywords from user property
names and literal/default data. The diagnostic's small recursive simulation
is for this pinned schema only, not that general adapter.

A stronger capability gate should freeze six public synthetic requests, one
for each tool, each using the entire exploratory union. Give fixed synthetic
arguments for SQL and both survival branches; verify the requested tool,
required argument presence and exact values with the unchanged native class.
Also retain the full submission-schema gate and offline negative checks for
missing arguments and unknown tool literals. All branches must pass without
response repair. Such prompted examples establish compatibility for those
requests, not universal enforcement; include a predeclared public adversarial
schema check or synthetic unprompted branching fixture if enforcement is to be
claimed. Freeze request order, prompts, models, schema hashes, budgets and
stopping rules before paid requests. This gate must contain no patient data,
task histories, learned memory, grades or panel answers.

The cohort task inherits `handle_system_error` returning `None`. The native
runner's narrow recoverable error path therefore cannot turn this actor error
into an official zero-grade cohort result. See [base interface](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/interface.py)
and [native runner](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/runtime/runner.py).
Preserve the current terminal archive and its missing native outcome.

A future protocol can continue independent frozen trials after recording a
terminal `actor_contract_failure` without retry. Keep native reward null when
no native grade exists, report failure rate over all attempted trials, and
report valid-trial reward separately. A conservative zero-penalty aggregate
would be a separately predeclared analytical score, not the native grade.
Training needs its own predeclared rule: what counts as an attempted versus
completed exposure, whether the genuine observed prefix may be learned, and
how learner/history state is handled after failure. Do not silently feed a
fabricated native failure observation or count an incomplete episode as a
completed learning exposure.

## Review of the separate prospective projection

The new `clbench_schema_projection.py` traverses schema applicator positions,
preserves annotation/literal data and property names, and fails closed for
non-string/non-numeric constants or inconsistent const/enum constraints.
It does not strip other unsupported provider keywords or claim that all JSON
Schema features become supported. For the actual six-branch target, its
singleton string enums preserve the JSON Schema acceptance set, required lists,
refs, unions and optional defaults. Native Pydantic validation remains in the
actor. Six tests passed with no skips in the pinned task environment, including
all six valid branches, missing arguments, unknown literals, default omission,
cross-branch argument combinations and actual actor/capture composition.

An additional network-denied synthetic check composed the real actor,
projection, InputCapture and BoundedTransport with mocked HTTP 500 then 200.
One transport invocation produced two mock sends, with identical wire bytes.
The captured body SHA-256 equaled the invocation, both attempt receipts and
the actual mock request byte hashes; native action validation passed. Proof:
`/private/tmp/twice-cohort-schema-mechanism-20261001/projection-composition-proof.json`.
No task or provider was executed, and mock usage is not study evidence.

Two integration requirements remain before prospective registration. The old
cohort resolver only permits `clbench_capture:*`, so the new projection factory
needs an explicitly reviewed prospective resolver; do not edit a historical
frozen archive to enable it. The projection source also needs an explicit freeze
entry: the old hardcoded source list omits it, while registered `source_files`
can provide that entry. Projection diagnostics currently retain schema hashes
in memory; the new runner should export them or explicitly attest reconstruction
from frozen native schemas and captured provider bodies. Capturing the projected
body before the actual provider delegate preserves its authoritative attempt
ledger and permits hash reconciliation without duplicate accounting.

## Independent review of the terminal public gate

The terminal public gate had fourteen logical requests and eighteen actual
generation sends. The original strict synthetic fixture failed for both models;
the retained terminal receipt must keep that result. Independent offline native
validation of all fourteen responses confirmed that Gemini 3.7 supplied all six
explicit requested tool tags with exact synthetic arguments and the prescribed
108-zero submission. Two of its strict failures concern the auxiliary empty
`thought` instruction; the unchanged native schema allows arbitrary strings.
Gemini 3.8 supplied native-valid responses but selected metadata for the requested
SQL and prediction branches. Its observed branch coverage is therefore 4/6.

Admission of Gemini 3.7 based on observed native validity plus branch and argument
coverage is a narrower engineering decision, reviewed **after the public gate
and before the next task study**. It does not turn the original strict fixture
into a pass, demonstrate universal provider constraint enforcement, or establish
correct decisions on cohort data. The gate contained no native task trials or
learner updates. Four failed/retried sends have unknown billable usage, so known
rate estimates cannot establish complete spend.

The independent review checked all eighteen referenced input hashes in the safe
capability receipt, its derivation source hash, and the terminal/admission links.
The safe receipt SHA-256 is
`11c1c031b448bfc08c8535bd3c1790ac34a6cb21560c994f5075a2c10d0d4733`;
the separate admission receipt is
`554f00a7b8a3da07b288d8e179744cb37a48ccfa5470a73b8bd2c22e30b2c235`.
The private independent replay summary is
`/private/tmp/twice-cohort-schema-mechanism-20261001/six-branch-independent-review.json`.
Public scope and estimates are summarized in
[PROJECTED_SCHEMA_CAPABILITY.md](PROJECTED_SCHEMA_CAPABILITY.md).

## Review of the separate transaction mechanism

The prospective transaction runner restores a fresh clone for every assigned
training opportunity, and installs a candidate only after the native task,
ordinary observation-driven update, snapshot validation, shutdown and durable
assignment receipt succeed. Classified invalid actor responses receive null
native grades when the task computed no outcome. A pinned writer-output failure
inside the actual observe boundary retains any already computed native grade,
but discards the whole clone and its pending history. Empty valid belief updates
can commit; a native negative grade can also commit. Neither commitment nor
completion is evidence that useful knowledge was learned.

The current narrower writer classification requires both an exact pinned output
rejection message and a newly measured writer usage row during that observe.
Chronology, provenance, restoration, frozen-state, SDK, accounting and persistence
errors remain fatal. Failed prefixes cannot enter the committed source inventory.
Frozen evaluation checks both logical fingerprints and exact restored snapshot
identity, with zero learning usage/time. Checkpoints count assigned opportunities;
actual task completions and committed transactions are separate counters.
Snapshot-content hashes and logical fingerprints are distinct, especially for
native Mem0, and are recorded separately.

The independently executed current runner/analyzer batch passed **35 offline
tests with zero skips** in 13.655 seconds. It exercises the real pinned native
task with synthetic provider responses, denied socket connections and development
fixtures, including classified failure continuation, ordinary final feedback,
writer rejection, frozen corruption, snapshot/trace/journal failures and known
send preservation after failed correlation. No live generation, study-panel
answer inspection or new benchmark claim came from these tests.

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=scripts HF_HUB_OFFLINE=1 \
  LITELLM_LOCAL_MODEL_COST_MAP=True \
  /private/tmp/twice-cohort-offline-20261001/project/.venv/bin/python \
  -m unittest scripts.test_clbench_cohort_transactions \
  scripts.test_analyze_cohort_transactions
```

Before freezing the new registration, retain the referenced safe capability
receipt and derivation/input hashes alongside the admission receipt. When raw
send receipts survive a purpose-correlation failure, their measured generation
quantities remain useful, but their acting/writer purpose must stay unknown.
An unrecorded fatal active trial is separate from the verified recorded prefix;
its assigned exposure and already computed outcome must not disappear from
terminal disclosure. A panel with missing native grades has no complete native
mean, and this single shared population supports no independent-world interval.
