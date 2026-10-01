# BSM six-arm study: terminal cold-start accounting

Audited 2026-10-01. The registered native blind spectrum monitoring run stopped on **HTTP 500 / INTERNAL** after **15 of 165 planned trials**. It completed **15 of 18 cold-start evaluations**, reached **zero training trials**, and completed **no whole checkpoint panel**. This provides native execution and frozen-state evidence, not a learning-gain result.

The terminal namespace is `/private/tmp/twice-bsm-six-arm-plan-unpaid-20261001`. Its failure, sources, plan, and artifacts remain intact. See the [original safe registration](../../results/research/bsm_study_registration_20261001.json) and [new safe partial aggregate](../../results/research/bsm_partial_20261001.json). No retry, replacement, donor change, panel selection change, paid call, or source mutation occurred during this audit. No learning-curve figure or confidence interval is produced.

## Completion and missingness

The design included six arms, ten training instances per arm (60 training trials), five checkpoints with three carry evaluations per arm (90 evaluations), and a final memory-removed branch for five learner arms (15 evaluations). The final reserve remained unused.

| Arm | k0 completed/planned | Failed without grade | k0 unattempted | Training completed/planned |
|---|---:|---:|---:|---:|
| none | 3/3 | 0 | 0 | 0/10 |
| ICL | 3/3 | 0 | 0 | 0/10 |
| notes | 2/3 | 0 | 1 | 0/10 |
| source-linked beliefs | 2/3 | 1 | 0 | 0/10 |
| Mem0 fact | 2/3 | 0 | 1 | 0/10 |
| Mem0 procedural | 3/3 | 0 | 0 | 0/10 |

There are 15 completed grades, one failed evaluation with **null reward and correctness**, and 149 unattempted trials. All k1, k2, k5, and k10 evaluations and all training trials are unattempted. Whole-panel k0 coverage is 15/18, even though three individual arms completed their own three questions. The failed trial is `015-beliefs-carry-eval-k0-scan13`; this tag uses zero-based canonical index 13, corresponding to native scan ordinal 14. It contains one unknown generation event and no native action or grade. Provider diagnostics retain `http_status=500`, `provider_status=INTERNAL`; no provider reason or response usage is available. The namespace terminated under its declared failure policy.

## Native mechanical admission and observed cold behavior

All 15 completed responses were native structured `ScanReport` actions, validated by the pinned actor's `query.response_schema.model_validate_json` before native execution. Each completed trial made one action and received a native grade. Native success is IoU ≥ 0.5; all 15 completed trials have measured task failure, with positive continuous IoU. The provider error is a separate missing outcome.

| Canonical index / native ordinal | Completed arms/planned | Identical report within scan | IoU | Reported transmitters | Reported width range |
|---|---:|---|---:|---:|---:|
| 11 / 12 | 6/6 | yes | 0.2285 | 2 | 10.6–13.2 |
| 12 / 13 | 6/6 | yes | 0.2193 | 2 | 15.0–16.4 |
| 13 / 14 | 3/6 | yes | 0.2483 | 4 | 4.5–18.3 |

Widths use native frequency units. All reported transmitters in these completed actions were marked currently active. Report hashes, prompt hashes, and aggregate widths are published; actual frequency centers, transmitter descriptions, raw observations, latent channel definitions, gold intervals, and action JSON are not published.

The native task grades the interval-set IoU of long-run available spectrum against availability implied by **complementing reported occupied transmitter regions**. It merges intervals and uses the stable union of latent transmitter footprints, rather than grading only currently active transmitters. Aggregate grading widths are:

| Canonical index | Report-implied available width | Overlap width | Native `unsafe_bandwidth_claimed` | Native `missed_available_bandwidth` |
|---|---:|---:|---:|---:|
| 11 | 144.4 | 33.0 | 111.4 | 0.0 |
| 12 | 136.6 | 30.5 | 106.1 | 2.5 |
| 13 | 121.35 | 30.7 | 90.65 | 2.3 |

These diagnostics explain the native score mechanically: broad availability claims include considerable width outside the grader's available set. They do not establish why the actor chose those regions, or how any learner would repair them. No training observation has yet occurred.

For each scan, completed arms had identical canonical action hashes, recorded prompts, and response-schema identifiers. Histories and memory contexts were empty; configuration and actor implementation were fixed with temperature zero. Identical request inputs are consistent with identical cold reports. **Raw request bodies were not captured in this historical run**: exact body equivalence is inferred from the frozen actor's construction, not directly verified on the wire. Temperature zero is not a guarantee of deterministic future outputs. There is no arm advantage to infer from unequal partial subsets.

The native one-scan result includes a `learning_delta` formed from its first-half and empty second-half summaries. Its negative value in these singleton trials is an internal metric artifact, not an observed learning decline; this audit does not use it as a learning endpoint.

## Requests and cost

| Category | Recorded requests/events | Measured input tokens | Candidate output | Reasoning output | Billed output | Known USD |
|---|---:|---:|---:|---:|---:|---:|
| Acting generation | 16: 15 responses, one unknown failure | 16,686 known | 1,203 known | 5,681 known | 6,884 known | 0.038329500 partial |
| Acting retrieval embeddings | 45 metered HTTP sends | 4,014 | — | — | — | null |
| Learning/extraction | 0 | 0 | 0 | 0 | 0 | 0 |

Generation responses reported 23,570 total tokens and zero cached input. Cache creation counts were not returned; unknown categories remain null. All 15 actor responses retained model version `gemini-3.8-flash`.

| Arm | Actor transport invocations | Known actor USD | Native SDK retrieval sends |
|---|---:|---:|---:|
| none | 3 | 0.007514250 | 0 |
| ICL | 3 | 0.008380500 | 0 |
| notes | 2 | 0.004779750 | 0 |
| beliefs | 3: two responses, one unknown failure | 0.005083500 | 0 |
| Mem0 fact | 2 | 0.005173500 | 18 |
| Mem0 procedural | 3 | 0.007398000 | 27 |

The native SDK transport records reconcile exactly with 45 HTTP 200 embedding sends: 18 fact and 27 procedural. They report 13,516 billable characters, no input truncation, no returned embedding model version, and no extraction calls. The completed five Mem0 retrieval operations made nine embedding sends each, including searches against empty stores. That is observed SDK behavior in this run, not a future fixed-cost assumption.

The actor uses `AuthorizedSession`; its 16 transport invocations are **not an instrumented exact HTTP-send count**. Authentication refresh/retry may resend after a 401; occurrence or absence cannot be established from the historical records. Native SDK HTTP sends were separately instrumented. No outer trial retry occurred. Future transport changes cannot retrospectively establish missing historical counts.

**Known generation cost is $0.038329500; total study USD is null.** The failed generation has unknown billable usage and all 45 embedding costs are unknown. Generation uses the frozen rate estimate of $0.75/million uncached input and $3.75/million candidate-plus-thought output; this is not an invoice. [Official pricing source](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing), checked 2026-10-01. The unresolved applicable Vertex embedding unit is documented in [VERTEX_EMBEDDING_BILLING.md](VERTEX_EMBEDDING_BILLING.md). Missing costs are not filled with zero.

## Frozen state and provenance

All 15 completed evaluations have exact identical before/after learner fingerprints, native artifact `frozen=true`, zero learning events and learning seconds, zero actions with injected memory context, and no evaluator outcomes supplied to learners. All six k0 checkpoints are empty: ICL has zero history messages; notes has zero episodes/text; beliefs has zero entries, turns, instances, and revisions; both Mem0 stores have zero memory/entity points and zero history/messages. Snapshot counts came from private decoded copies, opened read-only.

The failed beliefs clone's persisted `beliefs.json` bytes exactly equal its archived cold checkpoint. Its post-failure full wrapper fingerprint was not recorded, so the aggregate does not claim that missing check. Cold initial stores and completed frozen evaluations provide mechanical admission evidence; they do not establish successful ingestion, proposal extraction, training updates, retirement, or learned retrieval on BSM.

The upstream task is pinned at `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`; frozen corpus SHA256 is `89be0c2d1528c59ddae47b67747bbe551ca138a3f27fb6f2bcfdd496c5086ae7`. This is one spectrum environment/order with shared latent structure, not multiple independent worlds or an unseen-family transfer study. No CI, paired efficacy estimate, retention claim, or final ablation result is available.

Manifest byte SHA256: `b5b086cc1290a3d4b3e3990450dd5bdbbad99aeb9b854fcca6650149093292dd`; registered canonical plan digest: `f73838c0b6f0f55fca09b3df8ec8fc4af84e91c7daeaaf46c59d30a00a81e945`. All archived source hashes match the plan. The entire original run tree's **18,502 file contents** were hashed before and after this audit and remained byte-identical. Its canonical file-hash-map digest is `2c4f09bcd2489ca94bba8381fad43c2551a888d763c9038246ccc2e3d32aa6b5`; the complete map is retained privately at `/private/tmp/twice-bsm-partial-audit-20261001/original-tree-hashes.json`.

Safe aggregate SHA256: `0fb1db3b70a348b538c4fee7af339928fbefcab03a5f3790bce6eafe25400144`. Analysis source is `/private/tmp/twice-bsm-partial-audit-20261001/audit.py`, with its hash recorded in that aggregate. `completion.json` does not exist. All scores are analysis-only; this report does not feed them back into learners or alter future task selections.
