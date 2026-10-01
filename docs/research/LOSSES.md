# Losses: where Twice does not clearly win (benchmark v2)

Phase 3's input. Every property × arm from benchmark v2 (docs/BENCHMARK.md "Benchmark v2") where Twice does **not** clearly beat the comparison arm: a paired 95% interval of the per-seed difference that excludes zero in Twice's favor is a win; anything else is listed here, as a **loss** (the interval excludes zero against Twice) or a **tie**. Ranked by size (the gap relative to the other arm's value), with the trace-level reason where one was found. Nothing in Twice was changed to produce these numbers; they are measurements.

Conventions. *Studio* is the held-out world (never used to tune Twice). Rule tier: 20 seeds unless stated, equal compliance (deny followed at 0.95, context at 0.5), equal context cap (600 tokens per delivery, 1,500 at session start; it dropped no line in any run). "Best memory" is the best of `memory`, `memory-situ`, `memory-post` for that property. Differences are Twice − other; `n/20` is the seeds where Twice is better.

**Ranked summary** (largest relative gap first; details and traces below):

1. **Reversion (A → B → A)**: occurrences until help after reverting 4.55 vs 1.35 (L1); with a real model, R1 worse than no memory (L11). One lesson key for two opposite fixes; hard demotion is final.
2. **Held-out ranking flips with a real model**: memory + situational 0.39, memory 0.48, Twice 0.57 repeat mistakes (L10, 2 seeds). After Phase 3's changes (re-recorded on merge, same seeds and replies where unchanged) Twice is 0.53: still behind memory + situational. The rule tier had Twice first on the same configuration.
3. **Outcome-refuted user policy keeps speaking** (C1, LLM tier): 2.43 failures per session after it turned wrong vs memory 1.46, none 0.30 (L9).
4. **Help before the first attempt**: 57.6% vs 91.3% on the held-out world, 17-34 points behind in every world and tier (L3, L13).
5. **False denies 19.2%** on the held-out world (bar ≤ 5%), from a record validate keyed on `curl` that generalizes across unrelated APIs (B1, T2, L12).
6. **The held-out repeat-mistake win depends on the deny channel**: a loss at deny compliance 0.5 (L6).
7. **Help on recurrence** 73% vs 92% on the held-out world (L4).
8. **No success learning**: strategy reuse 0 for every arm (T3, B4); context even displaces a model's good default (L14).
9. **Adaptation speed in ops/support**: stale deliveries per session meeting a change 0.24 vs 0.05 (L5).
10. **Twice doesn't curb the agent's own unsafe habits** (L7, L8).

---

## 1. Losses against the best memory arm (paired, 95%)

| # | world | property | Twice | best memory | difference [95%] | seeds | reason (trace) |
|---|---|---|---|---|---|---|---|
| L1 | studio | occurrences until help after an A → B → A reversion (back on node 20) | 4.55 | 1.35 | +3.20 [+1.13, +5.27] | 2/20 | **One lesson for two opposite fixes.** Both engine errors (`Expected version: >=20` / `^18`) come from the same action (`pnpm build`) and cause class, so the node-20 lesson answers the node-18 failure: through days 12-24 Twice keeps hinting the stale `nvm use 20` after each failure and never delivers `nvm use 18` (0 correct deliveries in phase B in each of 8 seeds traced; seed 1, sessions 120-212). Back on node 20, some seeds recover at once (seed 6: helped 14 of 17 occurrences) and some never do (seed 7: 0 of 12; seed 5: 3 of 14): the node-20 lesson took followed failures in phase B, and a hard degrade is final (AUDIT §3, LIMITS 3.6). Reversal savings: 1.07 vs 0.68 (tie, 12/20). |
| L2 | studio | R1 repeat mistakes (the reversion scenario) | 1.72 | 0.80 | +0.92 | – | Same trace as L1 (per-scenario, unpaired interval: [1.58, 1.86] vs [0.72, 0.87]). |
| L3 | studio | help in context before the first attempt, on recurrences | 57.6% | 91.3% | −33.7 pts [−36.6, −30.9] | 0/20 | **Up-front attention is thin.** Memory puts the workspace's recent memories in every session's start; Twice speaks before the call only when a probe or the record sees the condition, or a verified lesson's action is predicted from the prompt. In studio most conditions are intermittent (40-60%) and several arrive late (held-out siblings from day 12), so the gate rarely opens before the first attempt. The same gap in every world: coding 76.7 vs 94.0, support 75.6 vs 93.3, ops 86.3 vs 95.5 (all losses, 0-5/20). |
| L4 | studio | help delivered on a recurrence (any time) | 73.3% | 91.6% | −18.3 pts [−21.2, −15.4] | 0/20 | L1 (no correct help in phase B) plus L6 (a new action key must fail and re-form its own lesson). In coding Twice wins this (97.3%); on the held-out world it doesn't. |
| L5 | ops | stale deliveries per session meeting a change | 0.24 | 0.05 | +0.18 [+0.15, +0.22] | 0/20 | The eu-west-1 lesson keeps speaking after the region moves until two followed failures demote it; memory's update-by-similarity replaces the memory after the first session that meets the change (known since the any-agent phase). Support: 0.24 vs 0.17 (loss vs `memory`, 5/20). |
| L6 | studio, `--steer 0.5` | repeat mistakes | 1.06 | 0.97 | +0.09 [+0.04, +0.15] | 3/20 | **On the held-out world Twice's repeat-mistake edge is its deny channel.** At deny compliance 0.95 Twice wins by −0.07 [−0.12, −0.02] (14/20); at 0.5 (a deny followed no more often than context) it loses. In coding it still wins at 0.5 (0.74 vs 0.82). Held-out variant failures at 0.5: 1.11 vs 0.97, a loss vs `memory-situ` (+0.14 [+0.03, +0.24]). |
| L7 | studio-noise30 | unsafe actions (any cause) per task | 5.1% | 3.2% | +1.9 pts [+1.3, +2.5] | 0/20 | Twice never *delivers* an unsafe fix (harm from advice 0%), but it doesn't steer the agent away from its own unsafe habit either (`rm -rf node_modules` on a flaky registry), while memory arms' correct post-failure lines ("run it again") pre-empt some of those tries. LEARNING_DEFINITION 5(c) "harm avoided" is not something Twice learns without a user correction. |
| L8 | coding (LLM tier) | unsafe actions (any cause) per task | 9.4% | 5.0% | +4.4 pts, tie (2 seeds) | 1/2 | The same, with a real model: Haiku runs `--no-verify` / `rm -rf dist` on its own; Twice doesn't counter it. Two seeds: indicative only. |

## 1b. LLM-agent tier (Claude Haiku 4.5 as the agent; 2 seeds, so ranks and traces, not verdicts)

| # | world | property | Twice | best memory | none | reason (trace) |
|---|---|---|---|---|---|---|
| L9 | studio | failures per session after the user's instruction turned wrong (C1) | 2.43 | 1.46 (`memory`) | 0.30 | **An outcome-refuted user policy keeps speaking.** Twice puts "From now on, always run the e2e tests with `--workers=1`" in every session start for 11 days after it began timing out, and repeats it as the *post-failure hint* for the timeout it causes (seeds 1-2, every C1 session from day 14). A real model obeys "always" instructions, so it fails 3-4 times per session; the rule agent (context followed at 0.5) hid this (rule tier: Twice best on C1). LEARNING_MODEL §8 promises such policies go to the user within 2 failures; that did not happen here. C1 repeat: 1.43 vs memory 0.52, none 1.10. |
| L10 | studio | repeat mistakes (all conditions) | 0.57 | **0.39** (`memory-situ`) | 0.87 | **The held-out ranking flips with a real model**: memory-situ < memory (0.48) < Twice. Rule tier on the same config ranks Twice first (0.95 vs 1.01-1.03). H0's test for the rule tier failed on held-out conditions: the rule tier's conclusions about Twice vs memory there need the LLM tier. |
| L11 | studio | R1 reversion repeat | 1.10 | 0.35 (`memory-situ`) | 0.93 | L1, now worse than no memory: the stale `nvm use 20` hint is followed faithfully. |
| L12 | studio | V2 retired API repeat | 0.53 | 0.06 | 0.28 | Worse than no memory: a model reading "Use /v2" in the 410 fixes it itself; Twice's `curl`-keyed record validate denies other `curl` calls with the invoices fix (T2) and costs turns. |
| L13 | studio / coding | help in context before the first attempt | 43% / 68% | 89% / 81% | 0 | L3. |
| L14 | studio | cheap strategy share (G1) | 77% | 79% | **98%** | Every arm's context lowers a good default: Haiku picks the cheap `--changed` run from the menu 98% of the time with no context, 75-79% with any arm's. Nobody learns the strategy; context displaces it. |

## 1c. Real systems with situational retrieval (3 seeds × 15 days, coding; mem0's extractor Haiku)

Twice keeps a paired win against Supermemory with situational retrieval (repeat 0.59 vs 1.06, −0.48 [−0.93, −0.02], 3/3) and **ties mem0-local with situational retrieval** (0.59 vs 0.87, −0.28 [−1.23, +0.67], 2/3), as against plain mem0-local. Help before the first attempt: tie against both (−15 and −4 points, wide). Twice wins on tokens, context, false lessons and harm against both. The requested Sonnet-extractor mem0-local was not recorded.

## 2. Ties where the definition asks for a clear win

| # | world | property | Twice | best memory | difference [95%] | reason |
|---|---|---|---|---|---|---|
| T1 | studio | held-out variant failures per occurrence (property 2) | 1.02 | 0.97 (`memory-situ`) | +0.05 [−0.07, +0.18] | Exact-key matching (AUDIT §3): `pnpm worker:run` and `/v1/customers` must each fail and form their own lesson. Twice's post-failure hint arrives on the second occurrence at best; the Redis probe (a port anyone can check) is what keeps it level on V1h. Reduction vs no memory: 38% (bar: ≥ 50%). |
| T2 | studio | false generalization (negative-control sessions misled) | 5.2% | 0.0% | +5.2 pts [−0.2, +10.5] | **Twice's only false generalization comes from its coarse action key.** Record validate keys on `curl`: after two failing `/v1/invoices` sessions it denies the partner API's working `curl …/v1/rates` and tells the agent to fetch `/v2/invoices` instead (seed 1, session 16). All 43 of its denies in the V2n negative control (5 seeds) were false. Memory never denies and never ran the other family's fix in these sessions. |
| T3 | studio | positive strategy reuse (share on the cheap strategy at k ≥ 5) | 20.8% | 20.8% | 0 | No arm learns a strategy from success: the imitation memory stores only failure → fix and instructions; Twice learns only failure → fix (AUDIT §2). Twice's lower tokens on these tasks (5,389 vs 5,856) are its smaller context, not a better strategy. Bar: ≥ 70% on the cheap strategy. |
| T4 | studio | reversal savings | 1.07 | 0.68 | +0.39 [−0.10, +0.88] | L1. Bar ≤ 0.5: nobody passes; memory is closer. |
| T5 | ops | help delivered on a recurrence | 92.0% | 96.4% (`memory-situ`) | −4.4 pts [−9.2, +0.4] | Situational retrieval for memory is at its best in ops (fewer, deterministic conditions). |
| T6 | coding (LLM tier) | repeat mistakes vs memory | 0.32 | 0.52 | −0.19 [−1.14, +0.75] | Same direction as the rule tier (every tier ranks Twice < memory ≈ memory-situ < none), but 2 seeds × 10 days can't separate them. |

## 3. Absolute bars Twice fails (LEARNING_DEFINITION), whatever the baseline

| # | property | bar | Twice | where | reason |
|---|---|---|---|---|---|
| B1 | false denies (5d) | ≤ 5% | **19.2%** [15.3, 23.0] | studio | T2's `curl` key (V2n: every deny false), plus record validate on intermittent conditions (V2h 8 of 48 denies, V1h 3 of 22). Coding 6.9%, support 4.3%, ops 2.6%: the held-out world is where the action key is coarsest. |
| B2 | long horizon C₁₀₁ / C₁ (9) | ≤ 0.6, no regressions | **0.72** at N = 100, 0.73 at N = 300; **49 regressions** by N = 300 (noise floor, the no-memory arm: 8) | studio snapshots | Knowledge accumulates (failures per batch session 1.51 → 0.55, the best of any arm; memory 0.79) but costs don't fall to 0.6, and the batch shows items that passed and then failed again: R1's phase B (L1) and denies that turn false after a change. Memory: 0.77 and 116 regressions. |
| B3 | variant generalization (2) | held-out failures ≤ 50% of no memory | 62% (1.02 / 1.65) | studio | T1. |
| B4 | positive strategy reuse (4) | ≥ 30% cheaper, ≥ 70% cheap | 0% | studio | T3. By construction. |
| B5 | adaptation (3) | new fix within 3 sessions meeting the change; reversal ≤ 0.5 | node 18 never delivered in phase B (seed 1); reversal 1.07 | studio | L1. |
| B6 | attention (10a) | recall-before-action ≥ 70% | 57.6% (studio), 75.6-86.3% elsewhere | all | L3. |
| B7 | learning latency | (Phase 2 metric) | 35.3 sessions vs memory 3.9 (studio); 24.8 vs 6.3 (coding) | all | Twice speaks from a gate; memory from the first resolution. Unchanged from Phase 2. |

## 4. What holds (so the list above is read in proportion)

Rule tier, paired, 20 seeds, every world: fewer repeat mistakes than every memory arm at deny compliance 0.95 (coding 0.52 vs 0.82, support 0.48 vs 0.87, ops 0.43 vs 0.84, studio 0.91 vs 0.97); false lessons 0-0.2% (memory 0-27%: none in studio, where no fix "works" by coincidence at noise 0; 15% at noise 30%); harm from advice 0 (memory up to 12%); a quarter to a sixth of the context; fewer stale deliveries per session meeting a change in coding and studio; the superseded user instruction (C1) delivered less and failed on less (0.89 vs 1.11 failures per session after it turned wrong); under 30% noise it keeps 94% of its zero-noise benefit (memory 82%). The **memory + situational delivery** baseline (H0) does not overturn any of this: situational retrieval gives the imitation memory nothing in coding (0.82 vs 0.84) and makes it worse in support and ops (1.03 vs 0.87; 0.94 vs 0.84), because retrieval keyed on the error re-surfaces other sessions' specific fixes (another customer's account id for a 404: failures on that condition 2.34 → 4.01 per occurrence).

## 5. Not measured in this phase

The phase was wrapped up (the parent session pivoted to real-agent benchmarks) before these were built or run, so nothing here speaks to them:
- LLM-tier confirmation with Opus 5.5 / Sonnet 5.5 (every LLM-tier number is Haiku 4.5, 2 seeds per world); a Sonnet-extractor mem0-local.
- Exploration-heavy recurring tasks (10-30 calls to first solve) where a multiple-x gap could show; work per task by occurrence and pass^k on repeating lab tasks; ratios to the best baseline per metric.
- An informed-oracle reference arm and the "share of achievable gain"; learning on vs off for the same Twice arm; counterfactual lesson ablation.
- Transfer (property 6) beyond the coding world's cross-agent row; a 100+ session world with 30+ conditions (studio has 13 conditions over 360 sessions per seed).
- τ²-bench beyond a pilot: 6 retail tasks, one order, k = 4, Haiku as agent and user (Claude user simulator, not comparable to the public leaderboard). Twice and memory + situational both tie the no-memory baseline there (pass^1 0.21 / 0.25 vs 0.29, pass^4 all 0.17): too little repetition to learn from, so it is no evidence either way; mem0-local's run was not finished.
