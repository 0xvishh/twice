# Research: Phase 1 study

The study the architecture redesign rests on. Read in this order:

1. [AUDIT.md](AUDIT.md): what Twice actually does today, subsystem by subsystem, with evidence.
2. [COMPARISON.md](COMPARISON.md): Supermemory, Mem0 and RELAI from their real code, at pinned commits.
3. [LIMITS.md](LIMITS.md): the fundamental limits of each approach, Twice included.
4. [LEARNING_DEFINITION.md](LEARNING_DEFINITION.md): genuine agent learning as ten measurable properties, with fair measurement and pass bars.
5. [ARCHITECTURE_V2.md](ARCHITECTURE_V2.md): the proposed architecture, each part tagged with the hypothesis it tests.
6. [HYPOTHESES.md](HYPOTHESES.md): ranked, falsifiable changes for Phase 3.
7. [BENCHMARKS.md](BENCHMARKS.md): industry memory and agent-learning benchmarks, what vendors report, and which to run first.

No `src/` or `test/` changes were made. No benchmark was re-run; every number is quoted from a committed BENCHMARK.md table (both `claude/twice-study` and `claude/twice-any-agent`).

## Independent audit and evaluation, 2026-10-01

The paragraph above describes the earlier Phase 1 study. Start the current review with
[EVIDENCE_AUDIT.md](EVIDENCE_AUDIT.md), which distinguishes code contracts, modeled lab
results and actual agent outcomes at specific revisions. [MEMORY_LANDSCAPE.md](MEMORY_LANDSCAPE.md)
reviews current primary-source evaluations, and [CONTINUAL_PROTOCOL.md](CONTINUAL_PROTOCOL.md)
sets the learning/evaluation splits, controls, cost accounting and limits before new experiments.

[CLBENCH_INTEGRATION_REVIEW.md](CLBENCH_INTEGRATION_REVIEW.md) and
[CLBENCH_VERTEX_ADAPTER.md](CLBENCH_VERTEX_ADAPTER.md) describe the pinned native integration.
[GEMINI_PILOT.md](GEMINI_PILOT.md) reports measured feasibility results, including zero advice
delivery and the stronger reset control. These results do not establish a product win.
The corrective v2 changes are isolated in the attached evaluation worktree; the generic
experience-card learner is a separate experimental benchmark arm.

[REAL_MEMORY_COMPARATORS.md](REAL_MEMORY_COMPARATORS.md) documents genuine SDK/native
comparators, transport adaptations and measured capability gates.
[NATIVE_RUNTIME_COVERAGE.md](NATIVE_RUNTIME_COVERAGE.md) records unpaid domain checks
and the database drift selector bug that the derived drift study must avoid.
[COHORT_READINESS.md](COHORT_READINESS.md) and
[COHORT_PROVIDER_CONTRACT.md](COHORT_PROVIDER_CONTRACT.md) distinguish native offline
readiness from measured live schema compatibility; neither is a task-performance result.
[FALLBACK_PROVIDER_CAPABILITY.md](FALLBACK_PROVIDER_CAPABILITY.md) verifies the
user-authorized Gemini 3.7 Flash fallback on two public synthetic requests, with
separate fixed-model study activation rather than within-run model mixing.
[BELIEF_LEARNER_HYPOTHESIS.md](BELIEF_LEARNER_HYPOTHESIS.md) describes a separate
source-linked belief learner and the notepad control it must outperform. It does not
change the database study or claim an improvement from contract tests.
[UNKNOWN_OUTCOME_CAPABILITY.md](UNKNOWN_OUTCOME_CAPABILITY.md) reports bounded live
writer compatibility and unchanged frozen retrieval, without a task-performance claim.
[BSM_CHECKPOINT_PROTOCOL.md](BSM_CHECKPOINT_PROTOCOL.md) specifies the separate native
spectrum pilot, including unknown-outcome learning and memory-removal controls.
[MAIN_STUDY_PARTIAL.md](MAIN_STUDY_PARTIAL.md) preserves the terminal database
study's coverage and partial costs; its incomplete panel establishes no learning gain.
[BSM_PARTIAL_STUDY.md](BSM_PARTIAL_STUDY.md) preserves the spectrum run's 15 completed
cold-start trials and provider failure, with no training or whole checkpoint panel.
[ACTOR_INPUT_CAPTURE.md](ACTOR_INPUT_CAPTURE.md) describes exact private actor inputs
and mechanically linked belief sources for future registrations.
[BOUNDED_TRANSPORT_POLICY.md](BOUNDED_TRANSPORT_POLICY.md) specifies future-only
metered infrastructure retries. [COHORT_CHECKPOINT_PROTOCOL.md](COHORT_CHECKPOINT_PROTOCOL.md)
defines the prospective native cohort comparison; admission and execution status
must be checked before interpreting it as an experiment result.
[COHORT_SCHEMA_FAILURE_PARTIAL.md](COHORT_SCHEMA_FAILURE_PARTIAL.md) preserves
the first cohort trial's invalid native action, null grade and measured cost.
[COHORT_NATIVE_SCHEMA_AUDIT.md](COHORT_NATIVE_SCHEMA_AUDIT.md) and
[COHORT_SCHEMA_MECHANISM_REVIEW.md](COHORT_SCHEMA_MECHANISM_REVIEW.md) independently
review the possible provider schema gap.
[COHORT_SCHEMA_PROJECTION.md](COHORT_SCHEMA_PROJECTION.md) defines the separate
const-to-enum compatibility adapter and its native equivalence checks; it is
not evidence of learning or a retrospective repair to the failed study.
[PROJECTED_SCHEMA_CAPABILITY.md](PROJECTED_SCHEMA_CAPABILITY.md) retains the
public gate's strict instruction failures and actual native branch coverage;
the post-gate engineering review admits a fixed Gemini 3.7 study without
relabeling those failures or treating them as task scores.
[COHORT_TRANSACTION_PROTOCOL.md](COHORT_TRANSACTION_PROTOCOL.md) defines the
new frozen failure and commit policy. Its separately
[registered Gemini 3.7 study](../../results/research/cohort_transaction_study_registration_20261001.json)
was cancelled by the user after three cold native grades and zero training;
[COHORT_CANCELLED_PARTIAL.md](COHORT_CANCELLED_PARTIAL.md) preserves the prefix
and unknown costs. No complete panel or learning curve is established.
[BEHAVIOR_ANNOTATION_CODEBOOK.md](BEHAVIOR_ANNOTATION_CODEBOOK.md) defines independent
coding, explicit opportunity denominators and unavailable-evidence handling.
[TRAINING_MECHANISM_REVIEW.md](TRAINING_MECHANISM_REVIEW.md) traces the first completed
training episodes through goal detection, candidate formation and native memory updates;
it uses no frozen-panel answers for learner recommendations.
[SKILLLEARN_READINESS.md](SKILLLEARN_READINESS.md) preserves full external transfer
admission and the verifier-isolation blocker. [CODEX_ACTOR_READINESS.md](CODEX_ACTOR_READINESS.md)
records local authenticated CLI availability without claiming model access or transfer.
[RELAI_READINESS.md](RELAI_READINESS.md) distinguishes its public SDK and learned
artifacts from the access-dependent hosted optimizer and unresolved checkpoint interface.


## Current stopping boundary and handoff

Start the next session with [ARCHITECTURE_SESSION_HANDOFF.md](ARCHITECTURE_SESSION_HANDOFF.md).
The large run is stopped; no large experiment or standby is to start automatically.
[COHORT_SMALL_VALIDATION.md](COHORT_SMALL_VALIDATION.md) specified exactly
one training episode and one persisted frozen evaluation; both are now complete
and mechanics passed.
[COHORT_SMALL_VALIDATION_RESULT.md](COHORT_SMALL_VALIDATION_RESULT.md) records its
terminal mechanics result. [V2_ATTRIBUTION_PATCH.md](V2_ATTRIBUTION_PATCH.md)
preserves isolated corrections without claiming production integration or efficacy.
[SKILLLEARN_LOCAL_EXECUTION_REVIEW.md](SKILLLEARN_LOCAL_EXECUTION_REVIEW.md)
documents source-reviewed, unexecuted local transfer options.
