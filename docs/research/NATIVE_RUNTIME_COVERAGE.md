# Native runtime coverage and derived drift proposal

This is an unpaid integration review on 2026-10-01, against CL-Bench commit
`5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26` in the existing local Python environment.
No model/provider calls, package installation, Docker/service starts or upstream edits
were made. Upstream `git status --short` remained clean. Runtime probes suppressed prompt,
feedback and corpus content; reports contain capability status, schemas/hashes and counts.
Private evidence is in `/private/tmp/twice-native-runtime-coverage-20261001/`:
`coverage.json`, `database-review.json` and `source-schemas.json`. Launchers are
`/private/tmp/twice_native_runtime_coverage_20261001.py` and
`/private/tmp/twice_native_database_runtime_review_20261001.py`.

These probes establish plumbing, not agent performance, transfer or learning. In particular,
an imported task is not a working native task, and a synthetic grader submission is not a
model attempt or a benchmark score.

## Measured local readiness

| Native domain | Import | Construction | Reset and initial query | Native grading |
| --- | --- | --- | --- | --- |
| Database exploration | Pass | Pass with native `default`, 40 questions | Pass, temporary pre-migration copy | Blank-answer dispatch and evaluation passed; one outcome, no quality claim |
| Blind spectrum monitoring | Pass | Pass, `default` selects 90 scans | Pass, frozen corpus | Empty-report dispatch and evaluation passed; one outcome, no quality claim |
| Sales prediction | Pass | Pass; canonical frozen corpus loads 12 instances | Unattempted: selection/reset starts Docker and pushes the data room | Unattempted: requires environment and submission artifacts |
| Codebase adaptation | Fails: missing `minisweagent` | Unattempted | Unattempted; source also requires Docker | Unattempted; requires issue environment and tests |
| Cohort studies | Fails: missing `lifelines` | Unattempted | Unattempted | Unattempted |
| Exploitable poker | Pass through optional-import fallback | Fails: missing `texasholdem` | Unattempted | Unattempted |

The first database probe incorrectly combined `schedule='default'` with
`num_instances=1`. Native variant validation rejected the conflict with its fixed 40-question
default. The corrected probe retained the full native default and passed; the rejected
configuration is preserved in `coverage.json`. Sales and codebase container dependencies
were identified from their native selection/reset path, not tested by starting a service.
Cohort is an in-process SQLite/tool-executor task, **not a Docker task**: it copies a frozen
read-only database into memory, but its numerical dependencies must first be available.

Next unpaid readiness work would install the declared optional dependencies in an isolated
environment, separately inspect Docker availability/images, and only then register bounded
native reset/action/submission/grader checks. This review did not authorize or perform those
environment changes. A successful grader aggregator with no completed instances would not
count as submission/grader coverage.

## Action contracts and observable learning evidence

| Domain | Native action contract | Ordinary feedback available to a learner | Implication for current H2 |
| --- | --- | --- | --- |
| Database | `action`, `content`; `QUERY` or scalar/text `ANSWER` | Explicit correct/incorrect/timeout/budget outcome; reference **answer** on failures | Current parser supports this domain; ordinary reference values must be guarded as instance-specific |
| Blind spectrum | `transmitters` list; center, bandwidth, activity, power | Minimal acknowledgment; no correctness/IoU reward in ordinary feedback | No explicit task outcome; current H2 must leave outcome unknown and cannot borrow hidden scoring |
| Sales | `thought`, `command`, then structured `predictions` constrained to required entries | Elapsed-year composite score and subsequent elapsed-year actuals; native outcome scores the full forecast horizon | Needs a domain-specific declared interpretation; partial-year feedback must not be equated to whole-horizon success |
| Codebase | `thought`, `command`; native submit flow and evaluator | Ordinary submission PASSED/FAILED status, command output and certain failure notices | Observable outcome exists in source; current H2 database parser does not support it |
| Cohort | Typed six-tool union, then 108 flat survival fields | Study/tool data and submission acknowledgment; population score withheld | Current H2 cannot use hidden population grading as a training outcome; in-tool biased-sample fit is not population correctness |
| Poker | `thinking`, `action`, optional raise `amount` | Hand result and net chip change | Observable reward exists in source; requires explicit host classification and literal handling before H2 coverage |

Measured initial response-schema hashes:

| Schema | SHA-256 |
| --- | --- |
| Database `DatabaseAction` | `ace77e8b60a7f6019b9f880b1ef9409b0d109c14dc49c224d3715cdd1c40df65` |
| Blind spectrum `ScanReport` | `c95e5c8d87c3924f4c443467af70738d1d59cbb7dca05f7617299c3b58b638e6` |

Other contracts above are source inspection, not claimed live schema execution. Source
hashes and top-level model field inventories are in `source-schemas.json`; cohort's schemas
are defined in `tool_schemas.py`, including a dynamic submission model. Sales also changes
its schema between command and prediction phases. A generic actor must respect the current
`Query.response_schema` rather than assuming every instance is a CLI command.

Database failure templates reveal reference answers, **not reference SQL**. `task.py` passes
a `ground_truth_sql` formatting argument, but the actual feedback templates do not interpolate
it. Preserve ordinary feedback equally across arms and label this feedback-assisted learning.
The native budget is 15 exploratory `QUERY` actions; `ANSWER` is not counted. Query-budget
failure occurs when the counter **exceeds** 15. Neither completion nor a successful SQL
execution proves a task answer correct.

BSM and cohort expose a deeper architecture limitation than a missing package: useful
continual learning there must accumulate evidence without externally visible task correctness.
Current outcome-grounded H2 intentionally fails closed on that information boundary. A future
hypothesis could propose observational world/data summaries from unknown-outcome experience,
but would need a separate preregistration, distinct labels, equal-information notes/ICL
controls and frozen native evaluation. Do not silently feed hidden `InstanceOutcome` reward
into H2, relax its validator mid-study, or claim six-domain learning coverage from these imports.

Their lifecycle semantics also differ from an actual schema rollback: BSM scores against the
fixed union of latent channel definitions across all stages, while cohort keeps the latent
population truth fixed as study observability/coding changes. Those tasks challenge persistent
inference under changing observations; they do not by themselves establish adaptation to a
changing underlying world. This is source-level task semantics, not a measured learner result.

## Database drift integration findings

| Artifact | SHA-256 |
| --- | --- |
| `products.db` | `edf8ee80ff125de0bfd6c37a1d185efa9e3037ce28eb1bd1d32ae0829bd264a6` |
| `products_drifted.db` | `a53d523f70604be0e4328f3722417895250ac35e1127cc504b609576aee70fad` |
| `questions.json` | `f98e515c14b74f4d30c29401fb79cca9ceeb15fe9ee2432b10265a4a649d1771` |
| `questions_post_drift.json` | `c05aa6a33def3878e6b655a1cba6454e55e1a9c16ded8c1fe53b7811986a45de` |

There are 30 pre-migration and 20 post-migration questions, with no native ID overlap. The
original and drifted files contain 12 and 13 table/view definitions respectively. Their
schema hashes are `8fbf026e579be64987c417b94ff6008d46427abb25320e067b6daa179fbacadd`
and `56c14815b156287bb00f930b59ab66b78dd28b4accf8c1cb55cc04fe92f02e46`.
Only structure/hashes were reported, not rows, questions, answers or reference SQL.

Native `schedule='default'` chooses the `schema_drift` variant: 20 pre questions followed by
20 post questions, shuffled deterministically within each stage. It creates a private temp
copy of the original database, then swaps that copy to the canonical drifted file at the
stage boundary and emits an ordinary notice that schema/content may have changed. The
migration component was invoked on an isolated task object and matched the drifted schema;
this component check was **not** a completed 40-question native rollout.

**Baseline selection trap:** `reset_baseline_instance(20)` selects one post-stage question
but inherited selection reindexes the local question counter to zero. Database migration
tests that local counter against 20, so the selected post question remains connected to the
original database. This was reproduced with a harmless `SELECT 1`: migration remained false
and the live schema hash remained original. Do not use that helper with the multi-stage
default to construct a post-drift frozen panel.

A native single-stage task with `schedule=''`, explicit `products_drifted.db`, explicit
`questions_post_drift.json`, and the appropriate canonical selection does connect to the
correct post schema. This preserves the native action/parser/grader but changes stage
selection, so its checkpoint study is a **derived drift track**. Variant-relative paths also
require the upstream working directory unless the host supplies absolute artifact paths.
Use fresh private database copies for each trial/arm: the single-stage native task opens
its provided file directly, whereas the multi-stage drift variant already makes a temp copy.
Do not let different arms share mutable canonical fixtures.

## Concrete derived drift and retention proposal — not executed

This is a proposed design, not an immutable run registration. Resolve every ID, content hash,
order, schema artifact, learner/configuration hash and budget in a new manifest before calls.
Union all existing development, train and evaluation IDs across prior/current manifests;
do not rely only on the one dry plan checked here. That dry plan plus reserved development
IDs protects 15 pre IDs, leaving 15 pre and 20 post IDs. Its hash is
`56526c0ceb899c279e339910b6c8f62afea1a824196cf4c344fa745bcdb097d8`.
Later plans may reserve more; fail closed if the required fresh split no longer exists.

One bounded split, if those counts remain available:

| Artifact partition | Count | Role |
| --- | --- | --- |
| Fresh original-schema experience | 6 | Stage A learning, checkpoint after 0/1/2/5/6 experiences |
| Fresh original-schema retention panel | 3 | Frozen old-task performance before and after drift; never learned from |
| Fresh original-schema transfer panel | 3 | Distinct solution families where feasible; never learned from |
| Remaining original-schema reserve | 3 | Untouched final checks, or a separately preregistered reversion extension |
| Fresh post-schema experience | 10 | Stage B adaptation, checkpoint after 0/1/2/5/10 post experiences |
| Fresh post-schema panel | 3 | Frozen post-change performance, never learned from |
| Remaining post-schema reserve | 7 | Untouched final checks/replication; no selective task replacement |

Choose partitions once from unprotected IDs using a fixed declared seed and evaluator-only
solution-group exclusion. Grouping may use evaluator reference metadata solely to prevent
equivalent train/eval solutions; do not pass those labels, SQL, artifact paths or future
prompts to actors/proposers. Include corpus/artifact revision and content hash in instance
identity. Failure to obtain distinct groups limits transfer claims or requires another
independently authored dataset; reshuffling the same parameterized question is not evidence
of unseen-family transfer.

Keep the learner's environment lineage constant across the same catalog's A/B schema change
so prior learning is actually challenged. Record A/B stage identity only in host-side
evaluation manifests. Each native episode uses `schedule=''`, an explicit private copy of
the appropriate database, the matching native question file and canonical ID selection.
Before each action, host checks the live connection's schema hash against the frozen stage
artifact; that check never becomes privileged actor context. At the transition, a declared
notified-drift variant may reproduce the native ordinary change notice equally across arms;
a no-notice variant is separate and must also be preregistered.

At each checkpoint, freeze the learned snapshot and clone it for fresh-conversation
evaluation on the fixed post panel and unchanged original-schema retention panel. Eval
ordinary observations go only to that episode's task interaction; no learning/refutation or
extractor receives them. Record fingerprint before/after, zero evaluation learning, acting
and retrieval usage, prior learning cost, ordinary context size and provider failures.
The repeated held-out panels provide paired evaluation across states, not new experience;
they remain forbidden as learning episodes, and no tuning follows their scores.

Compare no-memory, ICL with the declared conversation/history policy, ordinary notes,
Twice v2, H2 and actual available external-memory arms under the same visible feedback,
model, output/context budgets and opportunity to learn. A reset control deletes learned
state at the A→B transition; a memory-removal frozen clone measures retained-state dependence.
Existing checkpoint code is a single-schema study and needs a separately reviewed stage-aware
runner/manifest before this design can execute. This review changes none of its implementation.

Measure post-change native reward/query regret, stale-card retrieval and observed regressions,
the number of post experiences needed to recover relative to matched controls, and paired
old-panel reward/cost change from the last A snapshot. Treat stale advice as observational
evidence, not a proved cause of failure. Include all acting/extraction/retrieval time and
usage in cumulative cost; retain unknown provider losses and interrupted tasks separately.
Three-question panels and one catalog are feasibility only: no broad effect interval or
population-level transfer claim is justified.

A→B→A is possible as a **derived database rollback** by replacing the live private copy with
the original artifact. It is not a native default-schedule feature. To measure readaptation,
allocate distinct unused A-return training IDs from the reserve before running; do not
turn the retention panel into training. To measure only retention, evaluate the unchanged
old panel after B without an A-training phase. Declare one of these designs in advance,
preserve all earlier outcomes, and do not rename within-database drift as cross-domain transfer.

Cross-domain transfer remains a separate unrun question. BSM is locally ready for an actor
plumbing pilot, but H2 currently has no ordinary outcome coverage there. Cohort/poker need
dependencies; sales/codebase need their real environments. Domain-native rewards, state,
feedback and grading must remain intact before any broader learning claim.
