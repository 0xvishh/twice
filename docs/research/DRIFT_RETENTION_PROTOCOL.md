# Separate derived native database drift/retention protocol

This protocol extends [CONTINUAL_PROTOCOL.md](CONTINUAL_PROTOCOL.md) and the unpaid
[NATIVE_RUNTIME_COVERAGE.md](NATIVE_RUNTIME_COVERAGE.md) review. It is independent of the
seven-arm pre-migration study: no shared actor, learner, SDK, checkpoint or production-core
implementation is changed. `scripts/clbench_drift.py plan` freezes a new private manifest
before calls; `run` is a separate explicitly invoked operation. Implementation/offline
checks alone establish no performance gain.

## Question and preregistered interpretation

Does experience learned on the original catalog improve fresh native questions, survive a
schema migration, adapt after 0/1/2/5/10 new post-migration experiences, and preserve reward
and efficiency on unchanged old questions? Retrieved advice or accepted cards are not success.
Measure actual later native reward, success, executed QUERY/ANSWER actions, actor/retrieval/
learning usage, full native episode wall time and study lifecycle overhead. Include acting
on training episodes in learning-acquisition cost, alongside extractor/storage/retrieval
costs. Keep interrupted tasks and unknown billing; do not turn infrastructure failure into
zero-cost or fabricated native task failure. H2 cards remain observational, never causal proof.

This is an exploratory one-catalog, one-order, one-repeat derived experiment. There is no
cross-domain transfer claim, official CL-Bench score or population effect claim. Normalized
reference-SQL grouping is evaluator-only split metadata: a different group is a useful
within-database transfer probe, not proof of an unseen conceptual task family. Later
replication needs independently authored environments/streams and cluster-level uncertainty.

## Frozen identities and untouched splits

Always supply both existing protected manifests, including failed/zero-call plans:

- `/private/tmp/twice-native-checkpoints-seven-20261001/manifest.json`
- `/private/tmp/twice-native-checkpoints-seven-wrapper-revision-1-20261001/manifest.json`

Add every other prior/current study manifest. Reserved feasibility IDs 1 and 2 remain
protected even when a model failed. The planner takes the union of prior learning, evaluation
and reserved IDs; prior derived drift plans also protect their full reserve. Unknown manifest
formats fail closed. No donor history or ID from the earlier pre-migration study trains or
evaluates this separate experiment. The planner records prior manifest byte hashes and
rejects changed protection manifests at execution.

The default seed is fixed at 48017. From remaining native IDs, lock:

| Partition | Count | Role |
| --- | --- | --- |
| A learning, original DB | 6 | Checkpoints 0/1/2/5/6 |
| Original-schema old retention | 3 | Same frozen old-task panel before/after new experiences |
| Original-schema transfer | 3 | Held-out solution-group panel |
| Original-schema reserve | 3 | Unexecuted reserve; optional rollback allocation decided before calls |
| B learning, drifted DB | 10 | Checkpoints 0/1/2/5/10 post-change experiences |
| Post-schema transfer | 3 | Frozen post-change panel, including before post learning |
| Post-schema reserve | 7 | Unexecuted reserve |

All partitions have distinct native IDs and content hashes. Every panel has distinct
solution groups excluded from all learning stages, including an optional return stage.
Insufficient groups/IDs terminate planning; no reroll, replacement or post-result choice.
This makes the exact solution easier to rule out, but does not remove all possible semantic
similarity. The untouched reserve is explicit in the immutable manifest and is not silently
included in the run schedule.

`--rollback` allocates two previously unused original-schema IDs to an A-return learning
partition before execution. It leaves one original-schema reserve and introduces checkpoints
0/1/2 after returning to the original artifact. Without that flag there is no A-return phase.
The return is a derived restoration of the original DB bytes, not a native default-schedule
feature; retention panels never become training data.

## Native selection and feedback

Pin upstream `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`, original database SHA-256
`edf8ee80ff125de0bfd6c37a1d185efa9e3037ce28eb1bd1d32ae0829bd264a6` and drifted database
`a53d523f70604be0e4328f3722417895250ac35e1127cc504b609576aee70fad`. Archive and hash both
question files and both schemas. Every episode uses the actual native database task with
`schedule=''`, the correct explicit question file and a new private copy of the appropriate
database. Check selected native ID, complete question content hash and live schema hash
before any model response. This avoids the reproduced native default baseline helper trap
that selects a post question while leaving the original connection active. Original fixture
bytes remain isolated from actors and other arms.

Preserve the native parser, SQL execution, grading, response timeout and 15 exploratory
QUERY allowance. ANSWER is not counted in that allowance; failure occurs after the QUERY
counter exceeds it. Track actual invoked native steps separately from model requests and
from the scorer's implicit final-answer accounting. Failure feedback supplies the ordinary
reference **answer**, not reference SQL. All arms receive this same feedback; report this
as feedback-assisted learning. Reference values, hidden task outcomes/metadata, future
prompts, stage labels and artifact paths are never supplied to proposers as privileged
learning evidence.

Use one constant observable environment lineage for the same catalog across migration and
rollback. A/B host stage identities stay in manifests/results. This is a notified-drift
variant: the first B/return learning episode receives the native ordinary migration notice.
Every frozen post panel receives the same notice at every checkpoint. Original retention
and pre-transfer prompts remain unchanged across checkpoints. There is no hidden true-schema
label in the actor prompt. A no-notice experiment would require another registration.

## Genuine arms and controls

The default actual factories are `none`, `icl`, `v2`, `reset`, `experience`, `mem0_fact` and
`mem0_procedural`. `none` and `icl` are mandatory; absent genuine comparators must be omitted
explicitly, never simulated. `v2/reset` require the real declared Twice source/bridge;
Mem0 requires the real isolated installed SDK, pinned dependencies and warmed artifact cache.
Supermemory is unimplemented, not represented by another arm.

- Carry: each selected arm learns its own A and B experiences; preserve its native state.
- Transition reset: ICL, v2, H2 and real Mem0 each receive an additional fresh-state branch
  beginning at B. This is equivalent to deleting learned A state before B; A acting cost is
  not billed twice for that control. It then genuinely learns B experiences and is paired
  on the same held-out panels.
- Per-episode reset: selected `reset` uses the actual Twice bridge and erases its learned
  store after every completed episode, including learning overhead in accounting.
- Memory removed: at the last A and B checkpoints, each carry learner also evaluates a
  genuine empty-state snapshot with the same actor/retrieval interface. No training transcript
  is re-ingested; native external-memory query costs still count.

ICL preserves actual earlier training conversations. All frozen evaluations start a fresh
episode from a native read-only snapshot; within-episode task interaction remains available.
Fresh clones prevent evaluator feedback entering the next panel or learning stream. Assert
identical learned fingerprints before/after every eval, no learning records and zero learning
wall delta. Keep the unfrozen trainer separate; it never observes evaluation feedback.
At each checkpoint, serialize every trainer snapshot first, then randomize the arm/branch
order within each exact panel question using the frozen seed. All calls are sequential.

Model/project and pricing quotes are explicit plan inputs, not defaults. Actor and H2
proposer output limits are fixed at 8192; same-model native Mem0 extraction inherits the same
limit. Temperature is zero and existing provider-default thinking is unchanged. Native SDK
transport settings, including its existing top-p, remain those of the hashed shared wrapper.
All arm implementation/configuration hashes are frozen; do not tune after panels. Native
retrieval/context policies remain those of the shared factories and must be reported as
part of their interfaces; this is not a claim that all systems have identical internals.

## Source archive, schedule and failure policy

The plan privately archives all adapter/accounting sources, native task/runtime code and
prompt templates, Twice source/lockfiles when used, both full native data artifacts, imported
Python packages/stdlib/interpreter and explicit additional runtime-code roots. Runtime roots
must include the actual isolated SDK site-packages. The direct Node executable and Twice
source are archived automatically; installed Node dependencies are included when present or
declared by production dependencies. The current bridge uses Node's built-in TypeScript
support and has no external production package. Any additional loaders/native dependencies
must be supplied as runtime roots. SDK cache/model/tokenizer artifacts must be supplied as dependency artifacts.
Copy source bytes with before/after hashes; retain original and archive hashes. No raw corpus,
answer, secret or actual transcript belongs in public docs or the repository.

The runner checks the immutable manifest, prior protection manifests, both archived and
current code/data bytes, imported Python code and the complete expected trial schedule before
execution. Archives are provenance: imports still use the declared original paths, which must
match frozen bytes. Changing a dependency or fixing a learner requires a new plan; partial
runs cannot be silently restarted. The plan freezes every stage, branch, checkpoint, panel
and native ID before calls. Recheck subprocess artifacts and symlink resolution before each
trial; a file-stat cache permits reusing byte hashes only while device/inode/size/mtime/ctime
are unchanged. This is a language/runtime provenance archive, not a complete OS/container image.
Seven default arms without rollback imply 792 attempted native
trials if the entire exploratory study completes; this is not a request to launch those calls.
Offline `plan`/tests are the work authorized here. Real execution must follow the pilot's
approved staging, provider readiness and spend authorization.

Trial records preserve actual native outcomes and traces, raw actor/retrieval/extraction
usage, learning wall time, exact snapshot/fingerprint hashes and configuration identity.
`all-usage.json` includes setup/snapshot/cleanup operations outside episode slices.
`run-lifecycle.json` records all execution lifecycle wall time; planning/source-archive
work is unpaid and separate. Provider counts follow the shared wrapper's measured events;
retain its native SDK HTTP audits and unknown request counts rather than infer a zero.

Record SQL-error QUERY actions, repeated identical native-normalized SQL strings within an
episode, and actions receiving injected context from ordinary trace fields. These are
diagnostics, not semantic rediscovery counts or proof that advice caused harm. Exact repeated
strings retain SQL literal case. Compare them on paired questions against stateless, ICL,
transition-reset and memory-removed controls before attributing an observed regression.

Any provider, setup, schema/identity, learner, source/fingerprint, parser or cleanup failure
halts the incomplete study without retry, selective task replacement or fabricated native
reward. Preserve partial usage and terminal type/diagnostics. Completed task failures are
valid native outcomes and remain in the curve. Only a complete immutable expected trial
set earns `completion.json`. Report all earlier infrastructure losses separately when
interpreting cumulative session spend.

## Locked readout

Plot native success, native reward, executed QUERY count, actor/retrieval tokens/cost,
learning tokens/cost, and full wall time against local stage exposures. Include every valid
task failure in success/reward and unconditional cost curves; success-conditioned efficiency
is secondary. Unknown billing stays unknown. The shared checkpoint analyzer's single-stream
schema does not cover these branches: consume drift records by `(stage, branch, arm, panel,
stage_exposures, instance)` without pooling the unchanged and migrated databases.

The preregistered comparisons are A transfer at 0→6 experiences; zero-shot post-migration
carry versus transition-reset at B0; B adaptation at 0→1→2→5→10; and old-retention reward,
success and efficiency at B0→B10 paired to the identical old panel. A6→B0 old-panel equality
also checks snapshot/notice isolation. At A6/B10 compare carry versus genuine empty learned
state. Optional A-return measures 0→1→2 recovery after restoring original bytes. Report each
question and each matched control; three held-out questions in one catalog do not justify
significance, broad transfer, or universal forgetting claims. A learner earns no positive
claim merely because it produced/retrieved cards. Charge the complete acquisition cost of
its prior acting and learning operations when discussing amortized savings.

## Offline commands

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest scripts.test_clbench_drift -v
python3 scripts/clbench_drift.py plan --help
```

A real plan additionally needs explicit `--project`, `--model`, JSON `--pricing`, one or
more `--protect-manifest`, complete `--runtime-code-root` inputs, and real bridge/SDK
configuration for selected arms. `plan` never constructs a provider transport or a memory
worker, so no ADC refresh, model or embedding request is made. A later `run` consumes only
the frozen plan; it refuses overwrite/restart.
