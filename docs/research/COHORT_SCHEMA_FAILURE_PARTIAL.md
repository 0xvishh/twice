# Terminal primary cohort pilot: schema failure, no completed trials

2026-10-01. The registered Gemini 3.8 Flash primary stopped during its first cold evaluation, before a native submission grade. It completed **0/165 trials**, with one failed trial and 164 unattempted. There were zero completed learning episodes and zero complete checkpoint panels. Native reward and success remain **null**, not zero or a task loss. No learning-gain, learner-ranking, confidence-interval, or efficacy conclusion is supported.

[Safe terminal aggregate](../../results/research/cohort_schema_failure_partial_20261001.json) retains every declared panel with null means and contrasts. [Independent schema audit](COHORT_NATIVE_SCHEMA_AUDIT.md) explains the contract limitation and the scope of a future public six-tool compatibility gate.

| Arm | Completed | Planned | Failed without completed grade | Unattempted |
|---|---:|---:|---:|---:|
| None | 0 | 25 | 0 | 25 |
| ICL | 0 | 28 | 0 | 28 |
| Notes | 0 | 28 | 1 | 27 |
| Source-linked beliefs | 0 | 28 | 0 | 28 |
| Mem0 fact | 0 | 28 | 0 | 28 |
| Mem0 procedural | 0 | 28 | 0 | 28 |

The original plan contains 105 evaluation and 60 learning trials. The failure occurred in Notes at k=0; this ordering gives no evidence that Notes caused the failure. Its memory was empty, and the actor contract was shared across arms.

## Failure and accounting

Three actor turns each made one HTTP send. Every send returned HTTP 200, parseable JSON, `STOP`, and model version `gemini-3.8-flash`; there were no infrastructure retries. The third response omitted `group_expression` for the named `predict_cohort_survival` action. Native Pydantic validation rejected it with `InvalidActorAction`. The invalid action was not executed. No native grade had already been computed.

| Measured primary usage | Total |
|---|---:|
| Actor generation HTTP sends | 3 |
| Input tokens | 5,429 |
| Candidate output tokens | 151 |
| Reasoning tokens | 157 |
| Billed output tokens, candidates plus reasoning | 308 |
| Total tokens | 5,737 |
| Cached input tokens | 0 |
| Writer generation sends | 0 |
| Embedding sends | 0 |
| Unknown/unmatched usage rows | 0 |
| Registered-rate estimate | **$0.00522675** |

The dollar amount is a model-usage rate estimate, not an invoice; auth, setup, snapshot, and cleanup time are outside that monetary estimate. Native actor invocations and actual HTTP sends are separately observed, not assumed equivalent from the old transport. Successful response usage is counted once from the authoritative attempt ledger. No unresolved online embedding-price unit affects this particular run because it made no embedding calls. Prior static capability gates are separate expenses and are excluded from this primary study subtotal.

The frozen Notes checkpoint contained zero notes and zero completed episodes. Its persisted `notes.json` bytes exactly equal the decoded checkpoint file after termination. All three captures recorded zero direct memory-context characters and zero learning origins. This is persistence evidence for the failed clone; it is not a completed evaluation fingerprint pair or a behavioral score. No evaluator outcome was supplied to a learner.

The Gemini 3.7 standby remains unused. Native action/schema failure does not satisfy the prospectively registered infrastructure-only activation rule. No retry, model switch, task repair, extraction, or selective continuation was performed. Future study registrations must disclose reuse of the partly exposed development panel.

## Preserved evidence and reproduction

The original namespace is `/private/tmp/twice-cohort-six-arm-primary-20261001`. Its manifest, failure receipt, started marker, checkpoint, captures, run log, and imported source archive were read without modification. The report exports aggregate counts and hashes; patient records, task prompts, action arguments, model thought text, hidden outcomes, and snapshots remain private.

The unchanged **frozen** `analyze_cohort.py` CLI generated the aggregate. Safe metadata augmentation then added per-arm coverage, attempt/capture evidence, storage byte identity, inactive-standby status, and source hashes. The analyzer byte SHA-256 equals the current and registered copy:

`909879e874385775d267eda0f32e907a4c96fbc1abf3495a46fe697f37a9047f`

Native upstream commit:

`5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`

Registration canonical SHA-256:

`07d821e2f7e90730582e6dd53c23774295ffd3016811b0e44c21ba60f8914189`

Manifest byte SHA-256:

`994902bca8fd8ebecf8bae21c6e9c041ca34b1570d3fc438dae3d23f3c7833b4`

Terminal failure byte SHA-256:

`7173f031e97c415b639f3fc29cdc17cd5f1ba14b89317108cb33eb4776ca7b3a`

The safe JSON records additional capture, checkpoint, run-log, and selected archived-source hashes. Original manifest/failure/started/checkpoint bytes were checked again after aggregation. This analysis made no provider calls. No plot is produced because every panel is incomplete.
