# Two-episode terminal mechanics result — 2026-10-01

**The minimum live validation passed, and its process exited 0.** Exactly two
native episodes ran: beliefs learning on canonical index 1, then a fresh frozen
evaluation on canonical index 7 after writing and reopening the learned state.
No larger schedule was resumed or launched.

The [safe result](../../results/research/cohort_small_validation_result_20261001.json)
is bound to the separate
[pre-call registration](../../results/research/cohort_small_validation_registration_20261001.json),
plan `135aab32f47dd57e1c6eb3efddd967e76fa658a6f7769434f98c09204fe302a9`.
The [protocol](COHORT_SMALL_VALIDATION.md) and helper were frozen before calls;
the result exporter independently checked exact plan/record identities, native
outcomes and trace hashes, checkpoint file/canonical hashes, unchanged frozen
fingerprints and additive actual-send IDs. Raw data remains private.

| Check | Observed result |
| --- | --- |
| Native learning grading | Actual finite grade; 1 native success; 4 interactions |
| Native frozen grading | Actual finite grade; 0 native successes; 11 interactions |
| Learning lifecycle | 1 assignment, 1 native-completed experience, 1 committed update |
| Accepted belief revisions | 3 |
| Persistence | Saved checkpoint byte hash and canonical digest match reopening |
| Frozen state | Exact before/after fingerprint equality with the committed training state; persisted bytes unchanged |
| Frozen learning | 0 extraction events; 0 learning wall time |
| Direct-advice source mapping | 11 frozen interactions with mechanically linked earlier ordinary same-arm source quotations |
| Actual sends | 18 generation sends: 17 acting, 1 writer; 2 failed acting sends have unknown billing |
| Elapsed | 710.888 seconds, approximately 11.85 minutes |

Exact native grades and raw outcome payloads stay private under the frozen
protocol. The public result exposes finite-grade checks and success counts; the
negative frozen grade is preserved in the private evidence. Finite actual grades and correct
lifecycle behavior were the engineering pass criteria, not positive reward.
The two tasks differ and there is no control arm: these rewards are not a
before/after learning-effect estimate. Three accepted revisions and eleven
mapped advice deliveries prove neither correctness, actual adherence, beneficial
reuse, improved task success, transfer nor net savings. This prototype remains
separate from production Twice.

Known rate-estimated generation cost is **$0.102856425**: acting $0.088904175,
writer $0.01395225. Two failed sends have unknown quantities/billing, so complete
cost is null rather than zero. The failed no-usage normalizer's historical default
zero fields were kept unknown in the analytical copy; original evidence is
unchanged. The record field `actor_actual_generation_sends` includes writer
transport sends during training; per-phase/purpose accounting supplies the
accurate separation above. Model aliases are not immutable weights; estimates
are not invoices.

Five independently reviewed native mocked helper tests and ten cancellation
analysis tests passed; the final root batch passed all fifteen with networking
denied and zero model calls. The prior frozen runner/projection/analysis batch
passed 59 tests. Fresh product `pnpm check` passed all 421 tests, lint, typecheck
and build; the isolated v2 patch separately passed 35 core tests. See
[handoff_checks_20261001.json](../../results/research/handoff_checks_20261001.json).

Private originals are at `/private/tmp/twice-cohort-small-validation-20261001`.
A byte-verified ignored copy, including the safe-export derivation script, is at
`/Users/vishruthsk/Desktop/twice-oss/.private-research/session-20261001/twice-cohort-small-validation-20261001`.
Do not resume or overwrite either completed namespace. No model, benchmark,
transfer or drift experiment remains scheduled by this session.
