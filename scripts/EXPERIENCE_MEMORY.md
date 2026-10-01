# Experimental experience-memory arm

`experience_memory.py` is a benchmark-only hypothesis, separate from Twice v1/v2 and their
native integrations. It does not modify the production compiler or claim a measured win.
The hypothesis is that ordinary task-level outcomes can support ordered reusable procedures
where v2's shell/test goal vocabulary has no coverage.

The host records complete current/past training prompts, JSON actions and ordinary feedback.
It supplies `success`, `failure` or `unknown` from observable task feedback, with
`outcome_source="ordinary-feedback"`. Completion never implies success. No hidden judge,
future query, task metadata or held-out evaluation observation belongs in training history.
The same ordinary history and model/context/extraction budgets must be available to the
ordinary-notes and ICL controls. This arm cannot be credited with an information advantage.

```python
memory = ExperienceMemory("independently-declared-stream")
memory.begin_instance(native_instance_id)
memory.record_turn(
    native_turn_id, current_prompt, action.model_dump(), ordinary_feedback,
    outcome=explicit_observed_outcome, instance_complete=instance_complete,
    instance_values=ordinary_instance_literals,
)
report = memory.end_instance(measured_proposer)
frozen = ExperienceMemory.restore(memory.snapshot(), frozen=True)
context = frozen.context(current_evaluation_prompt)
```

The callback receives a copied payload of `training_turns`, `existing_cards` and fixed caps.
It returns `{"cards": [...], "usage": measured_provider_usage_or_null}`. Each card has
`id`, `applicability`, `procedure=[{"action_ref": source_turn_id, "instruction": text}]`,
`failure_modes` and `evidence_turns`. Every source must exist; action references must follow
their observed strict chronological order and belong to the card's evidence. At least one
explicit outcome is required. Source links diagnose support; they do not verify a causal plan.

All accepted cards remain `observational-candidate`. Retrieval uses lexical overlap with
applicability and emits complete card bodies up to a fixed character cap. This is not measured
token accounting; the actor must record actual provider usage for injected context and
extraction. Unknown usage remains unknown. `ProposalReport` preserves callback usage even
when individual cards are rejected. `proposer_calls` counts callback invocations; actual
`model_calls` stays unknown unless measured `usage.model_requests` is supplied (a callback may
retry). Callback transport failures still need actor accounting.

The host must explicitly classify instance-specific literals available in ordinary prompts,
actions or observations. `instance_values=None` means unclassified and rejects proposed cards
using that evidence. An explicit empty tuple means the host classified no instance literals.
Declared values cannot occur in reusable card bodies. The guard considers all stored ordinary
history, including unreferenced past answers. Stable schema identifiers and required constants
such as `g1_items` and a cents divisor `100` remain permitted. This relies on the domain host's
classification: it is not a semantic guarantee that every answer, paraphrase or overfit rule was
removed. Report rejection/coverage and held-out execution; never equate passing this guard with
proven generality. Do not mark gold-only values as ordinary or hide them in proposer context.

Refutation requires a later stored ordinary-feedback failure and an exact quote from its
ordinary observation, with contradiction relevance explicitly attested by the caller. The
module does not infer contradiction from every failure and does not inspect evaluator output.
Retirement records its source turn and quote; it remains observational rather than proof of
causation. Reversion/new regimes need further experiments, not assumed recovery guarantees.

Snapshots are deterministic JSON at completed-instance boundaries. Fingerprints hash canonical
JSON. Restore checks source identity/order, card references, literal policy and labels. Frozen
restores permit retrieval only and reject training, proposal and refutation mutations; their
fingerprints must stay unchanged across the evaluation panel. For resumed training, explicitly
restore with `frozen=False` and use fresh instance IDs. Keep snapshots and actual trajectories
as private artifacts. The configured card cap includes retired cards; this prototype does not
silently evict, consolidate or grow memory after the declared cap.

Offline verification:

```sh
python3 -m unittest discover -s scripts -p test_experience_memory.py -v
```

No provider call is made by the module or its tests. Actual outcome coverage, proposer quality,
reusable template quality, cost, transfer, drift, regression and performance against matched
notes/ICL are all unmeasured until the registered paired experiment runs.

## Provider schema compatibility revision

`clbench_experience.py` sends a fresh recursive projection of `PROPOSAL_SCHEMA` to Vertex,
omitting `additionalProperties`, `maxItems` and `minItems` together. Public-data calibration
found HTTP 400 with the full nested schema and HTTP 200 with this bundled projection; it
does not identify which individual keyword caused the rejection. The strict original schema,
local exact-field checks, eight-card limit, 1–12 procedure steps, nonempty evidence, source
order, literal guard and 2,000-character card-body limit still apply to returned candidates.
Malformed or rejected proposals retain measured usage and receive no automatic repair call.

The previous HTTP 400 and earlier native actor timeouts remain private failed artifacts.
A separately preregistered compatibility revision may reuse the same completed 15-action
stateless ID1 history for one extraction and, only if cards are accepted, one frozen native
ID2 diagnostic. This is an API/extractor/frozen-state capability check on development fixtures;
it supplies no online-learning, efficacy, cost-savings or transfer result. Reused historical
experience costs, new extraction/probe billing and unknown failed-attempt billing stay separate.

## Explicit proposer output budget revision

The completed compatibility extraction failed JSON parsing, so it is not evidence that the
learner chose zero cards. A fresh capability revision declares `proposer_max_output_tokens`
separately from the actor budget, defaulting to 8,192 for the new study. Both compact extractors
must receive the same declared limit in subsequent comparisons. The H2 request inherits the
actor temperature and thinking configuration unchanged; only its output limit and proposal
schema differ. Snapshot version 2 stores the proposer limit and rejects a mismatched restore
or older version rather than silently changing the learned-state configuration.

Every completed proposer response writes finish reason, candidate text length, parse type and
JSON error position to the private run audit; raw non-thought candidate text is preserved there
for diagnosing malformed output. Public summaries exclude that text. One newly preregistered
extraction on the same donor history may use the 8,192-token limit and conditionally run a
frozen ID2 probe if cards pass all local constraints. Parsing/provider failure or no accepted
cards terminates the check without repair or retry. Previous failed gates remain intact.

## Proposer contract prompt calibration

The 8,192-token capability response had valid JSON and five proposed cards, all rejected for
omitting an outcome-bearing evidence reference. The prompt now explicitly states the unchanged
host contract: each card must cite its observed actions and a genuinely related ordinary
success/failure turn, preserve procedure order, and distinguish executed substeps from the
overall task outcome. Failure can support observational advice without claiming the failed task
was solved. Adding an unrelated outcome merely to satisfy the validator is prohibited.

One final preregistered prompt calibration may use the same donor and fixed 8,192-token budgets,
with the same conditional frozen probe. No validator relaxation, fabricated evidence or further
donor-specific tuning follows this check. Earlier zero-card gates and their billing remain
separate. Accepted candidates, if any, still require fresh evaluation for efficacy.
