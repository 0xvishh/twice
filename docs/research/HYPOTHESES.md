# Hypotheses for Phase 3 (ranked)

Each hypothesis is a concrete architecture change (ARCHITECTURE_V2 section in brackets), the metric it should move (LEARNING_DEFINITION property), the expected effect, the risk, and the experiment that would falsify it. Ranking = expected effect on the north star × confidence ÷ cost, with dependencies respected.

**Rules for every experiment.** Measured on held-out worlds (not traced while building the change), paired by seed, reported against the strongest fair baseline (memory with situational delivery, H0) as well as today's arms, at measured or swept compliance. Kept only if it passes its bar and breaks no safety bar (false advice ≤ 5%, harm = 0, false denies ≤ 5%). Otherwise reverted and written up, as Phase 5 did.

---

## H0 (prerequisite, not ranked): a benchmark that can see learning

**Change.** Extend the lab per LEARNING_DEFINITION §0: (a) an LLM-agent tier (small fixed model, temperature 0, recorded tapes) alongside the rule agent; (b) held-out worlds kept out of tuning; (c) new scenario families — variant families with negative controls, success-only strategy families, A → B → A reversion, a 100+ session compounding world; (d) a **memory + situational** arm (the imitation memory, retrieved by the error text after a failure and by the pending action before a call); (e) staleness reported per session meeting the change; (f) frozen-snapshot "experience 101" evaluation.

**Why first.** Every hypothesis below targets a property the current lab cannot measure (the regex agent can't use a generalized line; no scenario rewards success learning or reversion) or a comparison it confounds (knowledge vs channel).

**Risk.** Cost (LLM tapes) and a new source of variance. **Falsify its usefulness:** if the LLM tier's repeat-mistake ranking of arms disagrees with the rule tier on today's scenarios, the rule tier's conclusions (including Phase 5's) need re-examination — a result either way.

**Also answers:** does Twice's current edge survive the memory + situational baseline? If memory with the same channels ties Twice on repeat mistakes, Twice's win is the channel, not the learning, and H1-H4 matter even more.

---

## 1. H1: key knowledge on conditions, generalize along a ladder [§3.2, §4.2]

**Change.** Split lesson identity into Condition + Exposure + Remedy. Post-failure lookup by condition signature; pre-action lookup via exposure edges. Implement rungs 0 → 1 (any action exposed to C in this workspace) first, with held-out promotion and false-generalization counters; rungs 2-3 after H7.

**Metric.** Held-out variant failures (property 2); repeat mistakes on variant families (property 1); learning latency.

**Expected effect.** Held-out variant first-attempt failures ≤ 50% of the no-memory arm's after 2 sibling exposures (today: no reduction by construction). Latency down wherever one condition has several trigger actions (the support/ops worlds have these naturally: `crm/refund` and `crm/change_plan` under account state).

**Risk.** False generalization: two actions share a cause detail but not a cause (a port reused by another service; a 409 meaning different conflicts). Condition signatures that are too coarse (`service-unavailable` without detail) would merge unrelated failures.

**Falsify.** Variant-family world with negative controls. Reject if held-out variant failure reduction < 30%, or false generalization > 5% of deliveries, or any existing scenario's false-lesson rate rises above 1%.

---

## 2. H2: one expected-value rule for when and how to speak, with measured compliance [§7]

**Change.** Replace the timing rules (post-failure hint, probe/record validate, probe/record-gated and predictive up-front context, session-start brief conditions, steer escalation) with the EV rule over P(C present), P(A upcoming), P(follow | channel, runtime, model) and segment costs. P(follow) is estimated from the `interventions` table; the lab preset becomes its prior.

**Metric.** Recall-before-action and precision (property 10); repeat mistakes on S4, S5, S9, S15, P4 (where memory wins today); learning latency; context tokens.

**Expected effect.** On those scenarios, repeat mistakes at or below memory's (today 1.44/1.18/1.02 vs 0.76/0.84/0.54 for S9/S5/S15 at 20 seeds), because a cheap, safe R for a deterministic or high-base-rate condition is said up front after one clean unit, while expensive R still waits for a probe or the failure. Latency roughly halves. Precision stays ≥ 50%.

**Risk.** More up-front speech means more stale lines after a change (Phase 5's E3 and predict v1 both traded staleness for recall) and more context. The EV rule's quality depends on calibration of P(C) and P(follow); with little data it may be worse than hand rules.

**Falsify.** Reject if, on held-out worlds, repeat mistakes on the target scenarios don't reach memory's level, or stale deliveries per session-meeting-change rise above 2, or precision falls below 50%, or false advice exceeds 5%. Ablation: EV rule vs today's rules on the coding world must not lose on any headline metric.

---

## 3. H3: a portfolio regression gate replayed from the ledger [§5.3]

**Change.** Before any promotion (rung, state, level or timing), replay the workspace's logged situations (and the portfolio's, for rung ≥ 2) through `decide()` with and without the change; require zero changes on protected cases (user-approved or corrected) and a false-fire rate under the bar.

**Metric.** False denies and stale deliveries (properties 3, 5); learning latency at equal precision (the gate is what allows promoting earlier).

**Expected effect.** False denies from 2-12.6% (by world) to ≤ 3%; allows H1/H2 to promote or speak earlier without a precision loss.

**Risk.** Off-policy bias: logged situations were shaped by Twice's past decisions (censored attempts observed nothing), so replay can't see what would have happened after a new deny. Replay cost grows with the ledger (bounded by sampling the portfolio).

**Falsify.** Ablation on held-out worlds with H1 + H2: gated vs ungated. Reject if false denies and stale deliveries don't fall by at least a third, or latency doesn't improve at equal precision.

---

## 4. H4: learn successful strategies from segments [§3.1, §4.1]

**Change.** Segments as the unit of experience (including successes, code-change and long recoveries); strategy hypotheses from competing procedures reaching the same goal marker, compared by cost across independent units with propensity matching by agent profile; delivered as up-front context, then compiled (H10).

**Metric.** Positive strategy reuse (property 4): cost per successful task on strategy families; share of sessions on the cheapest known-good strategy; success rate.

**Expected effect.** ≥ 30% lower cost per success on strategy families by occurrence 5, success within 1 point (today: 0 by construction).

**Risk.** Selection bias (the agent that chose the cheap strategy had an easier task); goal markers that are wrong (tests "pass" because they were skipped: `--passWithNoTests` is already an unsafe flag); pushing a strategy that's cheaper but less thorough.

**Falsify.** Strategy-family world where some families have a cheap strategy that is *worse* (fails a later check) as a negative control. Reject if cost reduction < 20%, success drops > 1 point, or the negative-control strategy is ever promoted.

---

## 5. H5+H6: revisable strategies — dormant regimes and safe exploration [§5.2, §6]

**Change.** (a) Replace terminal degrade/retire with change points, `challenged → replaced → dormant`, regime signatures and fast re-activation. (b) Deterministic Thompson sampling among safe sibling remedies/strategies, with a per-workspace regret cap; uncertainty-driven holdout replaces the fixed 10%.

**Metric.** Reversal savings and time to adopt a new fix (property 3); share on the cheapest strategy and cost per success (property 4); staleness.

**Expected effect.** A → B → A re-adoption in ≤ half the sessions of first learning (today: not possible without `twice forget`); the cheap S1 fix found where only the expensive sibling was delivered (the E8 case); staleness unchanged or better.

**Risk.** Exploration causes extra failures and user-visible inconsistency; change-point false positives cause flip-flopping.

**Falsify.** Reversion scenario and a two-fix scenario (cheap and expensive, both working). Reject if reversal savings > 0.5, flip-flop rate > 2%, or exploration's extra failures exceed its savings within 30 simulated days.

---

## 6. H8: a next-action predictor from the session prefix [§7]

**Change.** P(A upcoming) from task kind, the prompt, files touched, first actions and (for proxies with no prompt) the server set and first calls, replacing the bag-of-words intent overlap.

**Metric.** Recall-before-action (property 10); support-via-proxy repeat mistakes (no prompt today).

**Expected effect.** Recall-before-action +20 points on intermittent conditions; support via proxy without declared checks from 0.93 toward memory's 0.87 or better.

**Risk.** Mispredictions add context and false up-front lines. **Falsify:** reject if precision drops > 5 points or recall-before-action gains < 10 points.

---

## 7. H9: second-tier causes from error templates [§3.2]

**Change.** Cluster masked `err_norm` templates; a recurring cluster with a consistent remedy becomes a condition even when the regex cause class is `unknown`. An LLM may name it or propose a probe (`llm-proposed`), never promote it.

**Metric.** Share of recurring failures that become learnable on held-out worlds without new regex rules; repeat mistakes there.

**Expected effect.** The any-agent v1 experience (new worlds needed new cause rules before anything was learnable) doesn't recur: ≥ 70% of recurring failure families learnable with no new rules.

**Risk.** Template clusters merge different causes or split one cause across wording variants. **Falsify:** on a held-out world with deliberately unfamiliar error texts, reject if < 50% of families become learnable or the false-lesson rate exceeds 1%.

---

## 8. H7: transfer by fingerprint evidence [§8]

**Change.** Record environment fingerprints; learn which features each hypothesis depends on; weight cross-workspace priors by overlap; count negative transfer.

**Metric.** Transfer (property 6): cost avoided on same-stack first occurrences; negative transfer rate.

**Expected effect.** ≥ 30% of first-occurrence cost avoided in a new workspace sharing the stack (today: only after the lesson is verified elsewhere, keyed by an identical action string), negative transfer ≤ 5%.

**Risk.** Fingerprints miss the relevant feature (a service configured outside compose). **Falsify:** multi-workspace world with same-stack and different-stack pairs; reject if gain < 20% or negative transfer > 5%.

---

## 9. H10: compile verified procedures into skills and gates [§9]

**Change.** Generate Agent Skills / AGENTS.md sections from verified strategies and rung-≥ 2 remedies (evidence summary, scope, safety-filtered), and snapshot gates for verified preconditions; keep them under holdout and portfolio re-check.

**Metric.** Tokens per success and deny turns (the LLM tier is required: the rule agent can't read a skill); long-horizon `C₁₀₁ / C₁`.

**Expected effect.** −10-20% tokens per success relative to runtime delivery of the same knowledge, with no loss in repeat mistakes.

**Risk.** Compiled artifacts go stale between regenerations; exported text leaves Twice's trust boundary (unsafe items are already never exported). **Falsify:** reject if the compiled arm doesn't beat runtime delivery of the same hypotheses on tokens without losing on repeat mistakes.

---

## 10. H11: delete rules (simplification as a hypothesis)

**Change.** After H2 and H5+H6, remove the LEARNING_MODEL §6-7 special cases they subsume (early-verdict exemption, soft/hard degrade split, up-front retraction and return, per-workspace false-alarm pauses, stale-steer re-observation, record-validate specifics).

**Metric.** All headline metrics unchanged within noise on held-out worlds; fewer named constants and lines in `replay.ts` / `intervene/index.ts`.

**Expected effect.** No metric loss; a system someone can reason about.

**Falsify.** Ablation: reinstate each deleted rule; if any reinstated rule improves a held-out metric beyond noise, it stays (and the principled mechanism missed something — worth knowing).

---

## Order of work

`H0 → H1 → H2 → H3` is the critical path: the benchmark, then generalization, then attention, then the gate that makes the first two safe to push harder. H4 and H5+H6 can run in parallel after H1 (they share the segment and sibling machinery). H8, H9, H7, H10 follow; H11 closes the phase.

**Kill criterion for the phase.** If after H1-H3 Twice does not beat the memory + situational arm on repeat mistakes *and* pass property 2 on held-out worlds, the thesis that outcome-grounded learning beats text memory on behavior rests only on safety and cost. That is still a product, but the learning-layer claim would need rethinking before H4 onward.
