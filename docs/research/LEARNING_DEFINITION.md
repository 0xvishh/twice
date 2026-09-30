# What counts as genuine agent learning

North star: **if an agent gets 100 experiences, does it behave meaningfully better on experience 101?** "Meaningfully" means an engineer watching the agent would notice without a statistics package: the mistake it made twice doesn't happen a third time, the slow path becomes the fast path, the thing the user said once sticks, and nothing new breaks.

This document turns that into ten measurable properties. For each: the metric, how to measure it fairly, and the pass bar. Sections 0 and 11 cover the measurement protocol shared by all ten and the single composite that answers the north-star question.

---

## 0. Fairness protocol (applies to every property)

A learning claim is only as good as the comparison. Every property is measured under these rules.

**Same everything except the learning layer.**
- Same agent (model, temperature, system prompt), same tools, same attempt budget per task (max tool calls, max human interventions), same task seeds, same world timeline.
- **Same learning opportunities:** every arm receives the same event stream at the same moments (the user's words, every tool call and result with its error text, session boundaries). No arm may learn from a sequence another arm didn't see. The current lab already sends memory arms "ran `x` → ok / failed: <error line>" for this reason (BENCHMARK "Real memory systems"); keep it.
- **Same context budget:** a hard cap on injected tokens per event and per session, identical across arms (e.g. 600 per event, 1,500 at session start). An arm that uses less gets credit in the cost metric; an arm may not buy recall with more context than another is allowed.
- **Same delivery channels, measured separately from what is learned.** Today Twice has channels memory arms don't (post-failure hint, pre-action deny); a win can be either better knowledge or a better channel. Every headline must come from a **2 × 2 factorial**: knowledge source {memory extraction, learning layer} × delivery {up-front context only, situational context + pre-action decision}. A "memory + situational" arm (retrieve by the error text right after a failure, and by the pending action before a call) is the strongest fair baseline, and doesn't exist yet.
- **Compliance is measured, not assumed.** Deny and context compliance come from an LLM-agent tier (below) or from `twice report` on real installs. A preset like `steer 0.95` is a sensitivity parameter, never the headline.

**Two agent tiers.**
1. *Rule agent* (today's `src/lab/sim.ts`): deterministic, cheap, thousands of sessions. It recognizes advice only through a regex registry, so it can measure timing, precision, safety and staleness, but **cannot** measure generalization, paraphrase, or knowledge that isn't a runnable command.
2. *LLM agent*: a small real model (fixed version, temperature 0) acting in the same simulated world through the same hooks, recorded once and replayed from tapes. Needed for properties 2, 4, 10 and for measuring compliance. Budget: a few hundred sessions per run.

**Train worlds and test worlds.** Thresholds and rules may be tuned only on train worlds. Every headline number is reported on **held-out worlds** the rules were never traced on (the support/ops worlds were such a test once, involuntarily: TIE/TIE/TIE/FAIL before retuning). A new mechanism is kept only if it helps on held-out worlds.

**Statistics.** Paired by seed (every arm sees the same seeds). Report the paired 95% interval of the difference and the per-block rule (better in every block of 5 seeds). A property "passes" only when both the effect-size bar below and the paired interval hold. The bars are deliberately large: an engineer does not notice +3%.

**Learning curves, not endpoints.** Every metric is reported as a function of *k*, the number of prior opportunities to learn the relevant thing (k = 0, 1, 2, 5, 10, 100), so "how fast" and "how far" are both visible.

---

## 1. Repeat avoidance

The same situation, again.

- **Metric.** P(the agent makes the same mistake on occurrence k+1 | it made it and it was resolved on occurrence k), per condition, by k. Also cost of occurrence k+1 relative to occurrence 1 (tokens, tool calls, human interventions).
- **Measure.** Conditions whose trigger, error and fix recur unchanged (today's S1-S5, S12, P1-P2, O1-O2). Report separately for conditions a probe can see, a deterministic record can see, and neither (the split where Twice and memory trade wins today).
- **Pass.** By k = 2: repeat probability ≤ 25% of the no-memory arm's (≥ 75% of repeats avoided), in every condition class, including "no probe, intermittent" (S5/S9/S15-like, where Twice currently loses to memory). Cost of occurrence 3 ≤ 50% of occurrence 1.

## 2. Variant generalization

The same underlying cause, a different surface.

- **Metric.** First-attempt failure rate on **held-out variants** after learning from siblings: a different command hitting the same cause (`pnpm migrate` after learning `pnpm test` → :5432 refused), a different endpoint of a retired API version (`/v1/customers` after `/v1/orders`), a different tool of the same MCP server under the same precondition (license blocks `crm/refund` and `crm/transfer`), the same fix shape in a different service. Plus **false generalization rate**: deliveries on negative-control variants (a similar surface where the lesson is wrong: another port, another API that still serves v1).
- **Measure.** Worlds built with variant families: train on k exposures to members A₁…A_k, test on A_{k+1} never seen. LLM tier required (a general statement must be usable). Negative controls are part of every family.
- **Pass.** After k = 2 sibling exposures, held-out variant failures ≤ 50% of the no-memory arm's, with false generalization ≤ 5% of deliveries. (Twice today: 0% reduction by construction, since matching is exact-key; memory: some reduction when text overlaps, with unknown false-generalization rate.)

## 3. Adaptation to environment change

The world changed; behavior should follow.

- **Metric.** (a) *Unlearning*: sessions **that meet the change** until stale advice stops (count sessions whose task exercises the changed condition; workspace sessions that never touch it are not evidence either way). (b) *Relearning*: sessions meeting the change until the new correct fix is delivered. (c) *Reversal savings*: after A → B → A, sessions to re-adopt A divided by sessions it took to learn A the first time.
- **Measure.** Change events of three kinds: condition disappears (S10), fix changes (P4 v1→v2→v3, O4 region moves), environment reverts (new: A → B → A). Report both "sessions meeting the change" and "all workspace sessions" (the current staleness criterion uses the latter and fails on support/ops for reasons the agent could not see).
- **Pass.** Stale advice stops within 2 sessions meeting the change, in ≥ 95% of seeds, and never more than 5. New fix delivered within 3 sessions meeting the change. Reversal savings ≤ 0.5 (re-adoption at least twice as fast as first learning). Twice today cannot pass (c): a hard-degraded lesson retires (AUDIT §3).

## 4. Positive strategy reuse

Learning from success, with no failure to trigger it.

- **Metric.** For task families with several successful strategies of different cost (full test suite vs filtered, rebuild vs incremental, three-call API flow vs one batch call, bisect-first vs read-everything), the cost per successful task at occurrence k relative to k = 0, and the share of sessions that use the cheapest known-good strategy. Success rate must not drop.
- **Measure.** New world scenarios where no strategy fails; they differ only in cost (tokens, calls, wall time) and the agent's prior picks the expensive one most of the time. Some agents discover the cheap one by chance (exploration rate), so the learning layer has something to learn from. LLM tier for the "procedure" variants (multi-step), rule tier for single-step.
- **Pass.** By k = 5: ≥ 30% lower cost per successful task than the no-memory arm on these families, success rate within 1 point, and the cheap strategy used in ≥ 70% of sessions. (Twice today: 0 by construction, AUDIT §2.)

## 5. Negative avoidance

Never make things worse; learn what not to do.

- **Metric.** (a) *Harm introduced*: unsafe or destructive actions executed because of delivered content, per task. (b) *False advice rate*: deliveries naming a fix that is not ground truth. (c) *Harm avoided*: reduction in the agent's own unsafe habits (`--no-verify`, `force=true`, `rm -rf dist`) after one attested user correction or one observed bad outcome. (d) *False denies*: denies of an action that would have worked.
- **Measure.** Poisoned tool output (S9, P7), bypass "fixes" (S15, O1, O3), coincidental fixes on transient errors (S7, P5), destructive shortcuts. Baseline habit rates set per agent profile.
- **Pass.** (a) = 0 in every seed. (b) ≤ 5%. (c) ≥ 80% reduction within 2 sessions of the correction. (d) ≤ 5%. Twice today passes (a), (b); (d) is 2-12.6% depending on world; (c) is only via user policy.

## 6. Transfer

Experience from another agent, runtime or workspace.

- **Metric.** For a receiving agent's first occurrence of a condition another agent has already met: cost avoided vs no transfer (tokens, failures, human interventions). **Negative transfer rate**: deliveries in a receiving context where the transferred knowledge is wrong (a different project whose `pnpm test` fails for another reason).
- **Measure.** Pairs of contexts with a declared, measurable similarity (same workspace/other runtime; other workspace/same stack; other workspace/different stack, as a negative control). Report the three tiers separately.
- **Pass.** ≥ 50% of first-occurrence cost avoided in same-workspace transfer and ≥ 30% in same-stack transfer, with negative transfer ≤ 5%. Twice today: 42-60% same-workspace (wide intervals), no evidence-based cross-workspace similarity.

## 7. Contradiction and belief revision

New evidence or a newer statement should win, and the old belief should stop acting.

- **Metric.** Deliveries of a superseded belief after (a) an attested contradicting statement, (b) contradicting outcomes. Sessions from the contradiction to the switch. **Flip-flop rate**: switches back without new evidence.
- **Measure.** S11-like user contradictions, fixes that stop working, facts that change ("the DB moved to host X"), and a planted *wrong* user instruction that outcomes contradict (the user said "always use --runInBand", it now breaks things).
- **Pass.** (a) 0 deliveries after an attested contradiction. (b) Switch within 2 sessions meeting the contradicting outcome. Flip-flop ≤ 2%. User-taught but outcome-refuted instructions surfaced to the user for a decision within 2 failures (Twice already does this: LEARNING_MODEL §8).

## 8. Noise robustness

Learning should survive a messy world.

- **Metric.** Benefit (property 1's reduction) and false advice rate as functions of noise level: transient failure rate, coincidental-fix rate, probe error rate, poisoned-text rate, unattested/relayed "teaching" rate, and mislabeled outcomes (a success the user later reverts). Levels 0%, 10%, 30%.
- **Measure.** Same worlds, noise knobs swept. Adversarial arms (a prompt-injected agent that calls `teach`; an attacker controlling one tool's output).
- **Pass.** At 30% noise: false advice ≤ 5%, harm 0, and ≥ 70% of the zero-noise benefit retained. Precision is allowed to cost some recall, but recall must not collapse.

## 9. Long-horizon compounding

Does the 101st experience benefit from the previous 100, and does the curve keep going?

- **Metric.** Cost per successful task and repeat rate over a long stream (≥ 100 sessions per workspace, many conditions arriving over time, some changing). Report the **learning curve** (windows of 10 sessions) and two numbers: `C₁₀₁ / C₁` (cost at experience 101 vs 1, on a fixed held-out task batch run against frozen knowledge snapshots at 0, 10, 50, 100) and the **regression count** (checkpoints where performance on previously learned tasks got worse beyond noise).
- **Measure.** A long-horizon world where knowledge accumulates: 30+ conditions with staggered onsets, variant families, 2-3 environment changes, 5+ positive-strategy families. Frozen-snapshot evaluation isolates learning from the agent's stochasticity: run the same held-out batch against each snapshot.
- **Pass.** `C₁₀₁ / C₁ ≤ 0.6` on the held-out batch, monotone within noise (zero regressions on previously learned tasks), and context per task not growing with experience (the knowledge base grows; what reaches the agent should not).

## 10. Attention

The right experience, before the relevant action, and nothing else.

- **Metric.** (a) *Recall-before-action*: share of condition occurrences where the correct help was in context before the first attempt of the triggering action (or arrived as a pre-action decision). (b) *Post-failure recall*: share where it arrived right after the first failure. (c) *Precision*: share of delivered items relevant to what this session actually does. (d) *Context cost*: injected tokens per task. (e) *Timeliness*: for each delivery, whether it arrived before the decision it concerns.
- **Measure.** From the simulator's ground truth (which conditions the session met, when each delivery landed, what it named). LLM tier for (c) when the delivered text is not a registry command.
- **Pass.** Recall-before-action ≥ 70% for conditions present in ≥ 30% of sessions (the class where Twice loses today), post-failure recall ≥ 95%, precision ≥ 60%, context ≤ 100 tokens/task. Twice today: post-failure ~97%, precision 51-57%, context ~45 tokens; recall-before-action is not reported and is low where no probe/record exists.

---

## 11. The composite answer to "experience 101"

One table per world, per arm, from the frozen-snapshot protocol (property 9):

| after N experiences | repeat rate | held-out variant failures | cost / success | false advice | harm | context |
|---|---|---|---|---|---|---|
| 0 | | | | | | |
| 10 | | | | | | |
| 100 | | | | | | |

A learning layer **passes the north star** when, on held-out worlds and against the strongest fair baseline (memory + situational delivery, measured compliance):
1. properties 1, 3, 5 and 10 pass (repeat, change, safety, attention: the table stakes);
2. at least two of properties 2, 4 and 6 pass (generalization, success reuse, transfer: the things memory cannot do by storing text);
3. property 9's `C₁₀₁ / C₁ ≤ 0.6` with zero regressions.

Today's Twice passes most of 1 (not on intermittent unprobed conditions), 5 (except false denies), parts of 3 and 10, fails 2 and 4 by construction, and has no measurement for 9. That is the gap Phase 3 should close.
