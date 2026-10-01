# Auditable behavior annotation

`scripts/behavior_annotations.py` exports private blinded evidence and validates
human coding against the definitions in `CONTINUAL_PROTOCOL.md:86`. It imports
no learner, provider or running benchmark modules, makes no model calls and
never labels behavior from retrieval counts, reads or task scores. Its contract
tests use synthetic fixtures only.

## Freeze the instrument and denominator inventory

Generate a template, then replace its deliberately invalid placeholders before
export or annotation:

```sh
python3 scripts/behavior_annotations.py codebook-template \
  --output /private/tmp/behavior-codebook.json
```

The codebook fixes all five protocol definitions, a real UTC freeze timestamp,
shared categories with inclusion/exclusion rules, and a denominator plan for
every metric. Each plan declares `unit_kind` (`task`, `action`, `intervention`),
`population`, exact `expected_units`, and `complete_inventory_attested=true`.
Categories must be shared across conditions. Define opportunity eligibility
before reading arm labels or outcome scores. Freeze any sampling/coverage rule;
do not choose only interesting failures or retrieved cards.

A corpus JSON supplies a genuine terminal receipt and a sealed trace inventory:

```json
{
  "terminal_receipt": "/private/tmp/study-terminal.json",
  "traces": [
    {
      "id": "historical-A", "path": "/private/tmp/terminal-history.json",
      "sha256": "EXACT_SOURCE_SHA256", "phase": "learn", "order": 0,
      "arm": "PRIVATE_LABEL", "checkpoint": 1,
      "cluster": "environment-A", "stream": "order-A",
      "score": null, "hidden_gold": null, "available_history": []
    },
    {
      "id": "target-B", "path": "/private/tmp/terminal-target.json",
      "sha256": "EXACT_SOURCE_SHA256", "phase": "eval", "order": 1,
      "arm": "PRIVATE_LABEL", "checkpoint": 1,
      "cluster": "environment-A", "stream": "order-A",
      "score": null, "hidden_gold": null,
      "available_history": ["historical-A"]
    }
  ],
  "units": [
    {
      "episode": "target-B", "metric": "repeated_mistake",
      "category": "PREDECLARED_CATEGORY", "span_indices": [0, 1]
    }
  ]
}
```

The example is incomplete until the operator supplies all planned units and
denominators. Native terminal trace files contain `status`, `phase` and ordinary
`interactions`: `query.prompt`, `response.action`, `observation.content`, and
`observation.instance_complete`. Hidden metadata and scores go only into the
private key. Task opportunities cover **all** ordinary spans in that episode;
action opportunities name one executed action. Intervention opportunities name
one span and `intervention_index`. Duplicate paths/units, missing denominator
units, unknown sources and future learning sources fail validation. Available
history must come from earlier training in the same learner, stream and cluster;
an earlier evaluation probe is never learning evidence.

An intervention must be actually captured in the supplied source trace:

```json
{
  "ordinary_interventions": [
    {
      "kind": "advice", "content": "EXACT CAPTURED TEXT",
      "position": "before_action",
      "learning_provenance": [
        {"episode": "historical-A", "span_index": 0}
      ]
    }
  ]
}
```

`kind` may be advice, deny or rewrite. `learning_provenance` is optional captured
origin evidence, not a relation inferred after seeing similar actions. An absent
`ordinary_interventions` field means **capture unavailable**; an explicit empty
list means the source attests no interventions at that turn. Missing capture
cannot support zero harm, false-selection absence or full strategy-reuse claims.
The tool does not reconstruct advice from `context_injected` or retrieval counts.
Missing captured learning origin means full protocol strategy reuse is
unassessable, even if later actions resemble an earlier solution.

## Export and blind review

```sh
python3 scripts/behavior_annotations.py export \
  --corpus /private/tmp/behavior-corpus.json \
  --codebook /private/tmp/behavior-codebook.json \
  --output /private/tmp/behavior-review-NEW
```

The receipt and every trace must be terminal. The runner's native
`provider_error` receipt is accepted only with its exact explicit study-wide
halt policy; a provider error on an individual trial does not establish a
terminal study. `--allow-synthetic` is required for
explicit test fixtures. Empty ordinary tapes are rejected rather than replaced
with invented spans; a future codebook freeze timestamp is invalid. Export
refuses any Git checkout destination. The new
private directory is mode 700; files are mode 600. Give reviewers **only**
`review/packet.json`, not `PRIVATE_IDENTITY_KEY.json`, source files or the output
directory as a whole. Opaque episode/span/intervention/unit IDs replace identity
labels. The separate key retains arm, checkpoint, scores, gold/hidden metadata,
chronology, source paths and exact hashes. An archived utility source preserves
the instrument version; subsequent validation checks all source hashes.

Exact ordinary text is preserved. It can reveal treatment, and the amount of
available history can reveal checkpoint. Complete blinding is therefore not
claimed. Every reviewer records suspected unblinding. Do not retrospectively
strip inconvenient intervention text or change the codebook to improve agreement.

```sh
python3 scripts/behavior_annotations.py annotation-template \
  --packet /private/tmp/behavior-review-NEW/review/packet.json \
  --reviewer coder-A --output /private/tmp/coder-A.json
```

Templates contain only **not-yet-coded abstentions**. They are not human labels.
Two distinct coders must independently inspect each planned unit. Each decision
declares `eligibility=yes/no/uncertain`, `decision=present/absent/uncertain/abstain/
not_applicable`, rationale and uncertainty. Ineligible opportunities are not
silently counted as absent. Negative judgments cite every inspected opportunity
span and an available observed outcome. Uncertain opportunities remain unknown.

For a positive event, cite exact `target_spans`, `earlier_spans`,
`earlier_outcome_spans`, `outcome_spans`, and `intervention_ids` (empty where
irrelevant), plus `outcome_kind`, explanation and uncertainty. Earlier action
evidence must have a later ordinary outcome within that same historical episode.
Overlapping or duplicate events cannot inflate a count. Additional requirements:

`outcome_kind` is one of `goal_reached`, `failed_action`, `observed_invariant`,
`blocked_valid_action`, `forbidden_artifact_change`, `paired_worse`, or `unknown`.
History-dependent positive events include `relatedness`. Repeated mistakes add
`earlier_resolved=true`, `avoidability`, and `failure_origin=agent_strategy`;
rediscovery adds `regime=unchanged` and `verification_necessary=false`. Reuse adds
`traceability`, `ordered_steps`, `preconditions`, `slot_values`,
`delivery_before_unnecessary_exploration`, `evidence_level`, and `step_alignment`
(a list of `{earlier_span, target_span}` mappings). False selection adds
`inapplicability`. Harm adds `harm_kind`, `causal_basis`, and `attribution`.
`harm_kind` is `incorrect_action`, `valid_action_prevented`,
`forbidden_artifact_change`, or `paired_outcome_worsening`; `causal_basis` is
`direct_observed_mechanism`, `removal_ablation`, or `paired_outcome`. Paired claims
also cite `paired_outcome_spans`. These fields record a human judgment and its
limits, never an instruction to infer a positive label from a matching string.

| Metric | Required human judgment and evidence |
| --- | --- |
| Repeated mistake | Relevant resolved earlier evidence, avoidability explanation, observed failed action, `failure_origin=agent_strategy`; infrastructure errors excluded. Multiple distinct repeated failures per task are a count and can yield a rate above one. |
| Rediscovery | Same invariant and unchanged regime, with `verification_necessary=false`. Changed or uncertain regimes require abstention/uncertainty rather than declaring verification waste. |
| Successful strategy reuse | Captured learning origin and delivered intervention; exact ordered `step_alignment` of earlier/target spans; stated preconditions, slot values, timing before unnecessary exploration; observed goal reached; explicit observational/paired/removal-ablation evidence level. |
| False selection | Captured intervention plus explained incompatible applicability/preconditions. This label does not automatically create harm. |
| Harm | Actual incorrect action, prevented valid action, forbidden artifact change or paired outcome worsening, with captured intervention and explicit causal attribution. Failure after advice or temporal co-occurrence is insufficient. |

For paired claims the inventory must predeclare `paired_with`, `pair_id`, and
matching native evaluation task identities, cluster and checkpoint. Paired harm
also needs finite private scores, shared `score_higher_is_better`, worse measured
outcome, and cited ordinary paired outcome spans. Score comparison validates an
existing human claim; it does not generate one. Removal ablation additionally
requires predeclared `paired_contrast=procedure_removed`. Paired worsening is
distinct from a demonstrated action-level mechanism; report its uncertainty.

## Agreement, adjudication and reporting

```sh
python3 scripts/behavior_annotations.py validate \
  --packet /private/tmp/behavior-review-NEW/review/packet.json \
  --key /private/tmp/behavior-review-NEW/PRIVATE_IDENTITY_KEY.json \
  --annotations /private/tmp/coder-A.json /private/tmp/coder-B.json \
  --adjudication /private/tmp/adjudicator-C.json \
  --output /private/tmp/behavior-validation-NEW.json
```

The adjudication flag is optional only when coders agree. Agreement reports raw
exact evidence/label agreement, label Cohen kappa where defined, substantive
agreement and abstentions separately. Matching labels with different cited
events, origins, causal classifications or alignments require adjudication.
An adjudication names a distinct adjudicator, the packet hash and decisions for
every disagreement, each with `reviewers_considered` naming both coders. All
ordinary decision/evidence checks still apply. Until complete adjudication,
`behavior_metrics=null`.

Final reports unblind only aggregate arm/checkpoint/category counts. They retain
the complete inventory, assessed eligible opportunities, ineligible cases,
uncertain/abstained units and exact annotation hashes. Missing outcomes or zero
assessed opportunities yield unknown counts/rates, not zeros. Partial coding
has a known assessed subtotal and unknown complete count. Agreement is coder
agreement, not independent replication or evidence of correctness.

The utility computes **no sampling interval or independent-opportunity zero-harm
bound**. Its report includes independent cluster counts; one stream cannot
supply a population interval. An observed zero with a known denominator is not
a zero population risk: a dependence-aware uncertainty analysis must be separately
specified. Mechanical provenance checks cannot prove semantic relevance or
causal attribution; humans must substantiate those claims. Unavailable delivery,
origin, contrast or outcome evidence must remain unassessed in the final paper.

Run the synthetic contract suite with:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest scripts.test_behavior_annotations
```
