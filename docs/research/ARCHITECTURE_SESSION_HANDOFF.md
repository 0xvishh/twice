# Architecture session handoff — 2026-10-01

**The large CL-Bench run was cancelled at the user's request. Do not resume it,
activate its standby, or start another large experiment.** The remaining session
scope is two native episodes to check adapter/grading/persistence/frozen mechanics,
then preserve, commit and push the work. The two-episode validation is now complete
and passed; no benchmark process remains running. Broader architecture decisions belong
in the next session.

## Read these first

1. [EVIDENCE_AUDIT.md](EVIDENCE_AUDIT.md): architecture and evidence at named revisions.
2. [MEMORY_LANDSCAPE.md](MEMORY_LANDSCAPE.md): primary-source benchmark research.
3. [CONTINUAL_PROTOCOL.md](CONTINUAL_PROTOCOL.md): prospective methodology, controls and limits.
4. [TRAINING_MECHANISM_REVIEW.md](TRAINING_MECHANISM_REVIEW.md): why the first training episodes produced little useful procedure knowledge.
5. [COHORT_CANCELLED_PARTIAL.md](COHORT_CANCELLED_PARTIAL.md) and [COHORT_SMALL_VALIDATION.md](COHORT_SMALL_VALIDATION.md): current stopping boundary and narrow validation.

## What the architecture does, and what needs challenging

Production v1 normalizes agent activity into canonical events, persists an
append-only ledger, derives episodes/incidents and lessons, and supplies context
or approved interventions at hook/proxy/SDK boundaries. Provenance and operational
controls are reusable. They do not identify causal improvements by themselves.
The later successful-command learner is narrow; most knowledge still concerns
local failure recovery.

The separate v2 branch compiles successful trajectories into procedure cards.
Its goal vocabulary, lexical slicing and scope restrict what becomes a procedure.
A shared `/app` path incorrectly conflates unrelated task environments. Its old
verification counted formation evidence, matched unordered step sets and sometimes
inferred savings from slice size rather than execution. The
[V2 attribution patch](V2_ATTRIBUTION_PATCH.md) corrects several attribution
contracts and passes 35 core tests; it is preserved as a research patch, not
promoted to production. Sandbox replay, incumbent regression checks and causal
benefit verification remain unimplemented.

Experimental experience cards, notes and grounded beliefs under `scripts/` are
separate hypotheses. A belief's exact quotation/provenance proves its source;
it does not prove the belief's interpretation or usefulness. Retrieval, delivery,
ordered execution, successful reuse and causal savings are distinct observations.

No evidence establishes substantial general compounding improvement, superiority
to well-configured native memory systems, or a positive net learning-cost return.
The scripted lab reproduces its modeled arithmetic, but success is saturated and
its character/tick costs are not actual agent costs. The held-out model-driven
studio result favored situational memory over Twice. SWE/TB2 exposed little
headroom and/or no delivered knowledge. Keep those losses and zero-delivery
results visible; do not repeat a saturated split to manufacture a win.

## Completed and unfinished experiments

| Study/work | Preserved observation | Limit / next-session status |
| --- | --- | --- |
| Seven-arm database checkpoint study | 39/175 completed: 21 cold evaluations, 7 training, 11 checkpoint-1 evaluations; terminal provider timeout | Only cold panel complete; no complete learning curve. [MAIN_STUDY_PARTIAL.md](MAIN_STUDY_PARTIAL.md) |
| Six-arm spectrum study | 15/165 cold evaluations, zero training; HTTP 500 | Even cold panel incomplete. [BSM_PARTIAL_STUDY.md](BSM_PARTIAL_STUDY.md) |
| Original cohort study | First trial invalid native action after 3 HTTP 200 responses; zero native grades/training | Preserve null grade, original sources and unused standby. [COHORT_SCHEMA_FAILURE_PARTIAL.md](COHORT_SCHEMA_FAILURE_PARTIAL.md) |
| Projected-schema public gate | Both original strict fixture checks failed; fixed Gemini 3.7 separately covered six native branches and final report | Engineering admission, not a retrospective fixture pass or task result. [PROJECTED_SCHEMA_CAPABILITY.md](PROJECTED_SCHEMA_CAPABILITY.md) |
| New transaction cohort | User cancelled: 3/165 graded cold trials, 1 interrupted, 161 unattempted, zero training | No arm ranking/panel means/learning efficacy. [COHORT_CANCELLED_PARTIAL.md](COHORT_CANCELLED_PARTIAL.md) |
| Two-episode validation | Completed: one beliefs learning episode, persisted close/reopen, one frozen evaluation; mechanics passed | Plumbing only; no controls or learning-effect estimate |
| Drift/retention and external transfer | Planned, unrun | No authorization to launch now |

Cancelled cohort grades are notes −0.001713, native Mem0 procedural 0.014552,
ICL −0.017936, all at cold checkpoint 0/index 3. A completed native negative
reward is valid grading, not an infrastructure failure. Seventy finalized
provider sends were retained (47 generation, 23 retrieval embeddings). Known
estimated generation subtotal is $0.215629125; six failed sends, one unresolved
captured invocation and unquoted embeddings prevent complete monetary accounting.
An unresolved capture is not proof that a wire send started. No failed answer
was repaired or assigned a zero grade.

The schema projection changes finite native string/number `const` tags to
singleton enums while retaining native validation, optional arguments and defaults.
The transaction runner separates assigned opportunities, completed episodes and
committed learner updates; rejected updates roll back, evaluations clone frozen
state, and integrity/provider exhaustion stops execution. Exact projected actor
requests correlate with actual metered attempts. These are validated engineering
contracts, not evidence that a learner is good. Their combined offline batch
passed 59 tests with zero skips; the two-episode helper passed five independently
reviewed native mocked tests, and cancellation analysis passed ten offline tests.

Two-episode registration:
[cohort_small_validation_registration_20261001.json](../../results/research/cohort_small_validation_registration_20261001.json).
Terminal mechanics evidence is recorded in
[COHORT_SMALL_VALIDATION_RESULT.md](COHORT_SMALL_VALIDATION_RESULT.md). Three belief
revisions were accepted; all eleven frozen interactions had mechanical source
mapping. The private frozen native grade was negative and remains preserved; the
public receipt reports finite grading and a zero native-success count.
State stayed unchanged with zero extraction. These are mechanics observations,
not beneficial reuse or learning efficacy. The inherited
`actor_actual_generation_sends` field includes writer transport sends on training
rows; the result reports actual acting/writer purposes separately. A future
registered revision should clarify that name without rewriting frozen evidence.

## Comparator and external-evaluation readiness

- **Mem0:** genuine pinned native SDK, fact/procedural implementations, actual extraction/retrieval and snapshot/frozen checks. Transport changes are separate; embedding monetary quotation remains unresolved. [REAL_MEMORY_COMPARATORS.md](REAL_MEMORY_COMPARATORS.md), [BOUNDED_TRANSPORT_POLICY.md](BOUNDED_TRANSPORT_POLICY.md).
- **Supermemory:** native server integration/capability work exists, but its latest public-donor live gate stopped with an unknown read-timeout bill. Complete native frozen/search admission remains unproven; zero scored task trials. Do not label an imitation or failed service as an empty-memory competitor.
- **RELAI:** Apache-2.0 public SDK and separate terminal artifacts exist; artifact licensing, hosted optimizer access and complete optimizer checkpoint/freeze remain unresolved. No service/model calls or scored trials. [RELAI_READINESS.md](RELAI_READINESS.md).
- **SkillLearnBench:** candidate external transfer suite, 20 families/100 tasks; all-family isolation, runtime admission and verifier separation remain unfinished. Docker/Colima are installed but the VM is stopped. Gemini CLI gateway support is source-reviewed, untested. No VM/cloud launch or transfer run. [SKILLLEARN_READINESS.md](SKILLLEARN_READINESS.md), [SKILLLEARN_LOCAL_EXECUTION_REVIEW.md](SKILLLEARN_LOCAL_EXECUTION_REVIEW.md).
- **Codex/GPT:** local authenticated CLI readiness reviewed; no controlled actor generation, task transfer or hidden-retry accounting proved. A Pro subscription is not API credits. [CODEX_ACTOR_READINESS.md](CODEX_ACTOR_READINESS.md).
- **Behavior annotation:** codebook and private evidence packet prepared; no independent human annotation or causal reuse/harm estimate completed. Old trials lack exact actor-input evidence needed for some metrics. [BEHAVIOR_ANNOTATION_CODEBOOK.md](BEHAVIOR_ANNOTATION_CODEBOOK.md).

## Code and preservation boundaries

Primary branch: `claude/gracious-mendel-1agnus`. Product change: explicit
`ingest --path ROOT` scans that Claude root only; default ingest still discovers
supported locations. Tests run sequentially to avoid worker contention; latency
assertion limits were not relaxed. Fresh `pnpm check` passed lint/typecheck/build
and **421/421 tests, zero skips**. This is not proof that every measured percentile
meets its product budget; existing latency assertions include slack.

Raw traces, actual request bodies, checkpoints, manifests and source/runtime
archives stay private. The original `/private/tmp` namespaces remain unchanged.
Durable ignored copies of completed/interrupted studies are under
`/Users/vishruthsk/Desktop/twice-oss/.private-research/session-20261001/`, with
byte inventories. These copies are for audit; absolute archived runtime paths
may still refer to the original environment and must not be mistaken for portable
resumable runs. Only safe counts, hashes, protocols, source/tests and research
patches are committed. No credentials or real user transcripts belong in Git.

The isolated v2 worktree stays dirty with preserved corrective work at
`/Users/vishruthsk/.codex/worktrees/learning-evaluation/twice-oss`; the committed
patch includes its untracked verifier regression test. Its previous whole-suite
failures remain documented. Do not silently merge it or archive/delete it.

## Decisions for the next architecture session

Decide the learner's unit and acceptance criterion before more infrastructure
or large studies: reusable procedure versus fact/summary, observable environment
identity, typed arguments/preconditions, independent validation, retirement on
contradiction, and what delivery can legitimately execute or merely suggest.
Inspect the funnel from observations through detected goals, candidate formation,
eligibility, delivery, execution and task outcomes. The prior database v2 stream
produced no goals/lessons despite successful actions; paying for more evaluation
would not explain that extraction gap.

Review whether deterministic slicing earns its complexity against full successful
trajectory retrieval and a simple notes/summary control. Separate representation
from delivery-channel benefit. Establish untouched task families and real
independent environment streams; this inspected cohort is development data with
one latent population, not broad transfer evidence. Design a small discriminating
experiment only after choosing the architecture hypothesis and demonstrating a
nonempty learning/delivery opportunity. Nothing here automatically authorizes a
new large run, restart, standby activation, drift study or transfer study.
