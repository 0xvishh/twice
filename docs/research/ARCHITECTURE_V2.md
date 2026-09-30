# Architecture v2 (proposal)

A proposal for Phase 3, grounded in AUDIT, COMPARISON and LIMITS, and measured by LEARNING_DEFINITION. Every proposal carries a tag **[Hn → metric]**: the hypothesis it tests (ranked in HYPOTHESES.md) and the benchmark metric it must move. A proposal that doesn't move its metric on held-out worlds is reverted, as Phase 5 did with E3, E5 and E8.

## 0. The thesis

Today Twice learns one shape of experience (A failed with S; short R fixed it), keys it on the surface (the exact action), verifies it slowly, and speaks through a set of hand-made rules. It wins on safety and precision and ties memory on repeat mistakes wherever no probe or record can see the condition.

v2 keeps the parts that make Twice trustworthy — the ledger, provenance, outcome grounding, safety classes, censoring, per-cell evidence, action-time channels, determinism — and changes four things:

1. **Key knowledge on conditions, not actions**, and generalize along an evidence-bounded ladder.
2. **Learn from segments of work, not only failure chains**, so successful strategies are learnable and comparable by cost.
3. **Replace the rule soup with two calibrated quantities** — belief (with change points and dormant regimes) and an expected-value rule for when and how to speak.
4. **Gate every learned change against a portfolio replayed from the ledger** before it acts: RELAI's regression discipline, done online and locally, which Twice's determinism makes cheap.

## 1. The loop

```
 observe ─► understand ─► learn ─► verify ─► retrieve ─► act ─► measure ─► update
   │           │            │         │          │          │        │          │
 L0 ledger   segments,    hypotheses  posterior, situation  EV rule  holdouts,  change points,
 (unchanged) conditions,  on the      held-out,  → ranked   picks    compliance, dormancy,
             exposures    ladder      portfolio  candidates channel  learning   promotion,
                                      replay                         curve      compilation
```

Every arrow stays deterministic. An LLM may *propose* (a cause cluster name, an abstraction, a phrasing, a procedure summary); its output is stored as an `llm-proposed` ledger event, so rebuild stays deterministic, and it never changes a state, score or level (unchanged rule, LEARNING_MODEL §10).

## 2. Observe (keep)

Keep L0 exactly: append-only ledger, canonical events, `channel` + `provenance`, attestation, tamper flags, `[twice:id]` censoring, frozen features, redaction, rebuild equivalence. Keep all adapters (Claude Code, Codex, Gemini, proxy, SDK).

Add to the frozen features (content-free, digests only where content is sensitive):
- **Edit summaries**: files touched, their kind (source/test/config/lockfile/infra), hunk counts. Enough to recognize "edited config, then A passed" without storing code. **[H4 → cost per success on strategy families]**
- **Environment fingerprint** at session start: lockfile top-level dependencies, compose services and ports, runtimes and versions, CI config names, git remote. Recorded as an `env_snapshot` event (the kind already exists). **[H7 → same-stack transfer, negative transfer]**
- **Goal markers**: the outcome signals episodes already compute (tests pass, commit, deploy ok, user ack, correction, revert), promoted to first-class events so segments can end on them. **[H4]**

## 3. Understand: segments, conditions, exposures

### 3.1 Segments replace incidents as the unit of experience

A **segment** is a maximal run of actions within an episode that ends in a goal marker or a failure the episode never recovers from. It records: the goal kind (test-pass, build, deploy, commit, tool-call success, user ack), the step keys in order, each step's outcome, the cost (tokens, calls, wall time, human interventions), and which steps were Twice's doing (censored). Today's incidents become one segment type (`recovery`: a failure of A, then steps, then A ok); `code-change`, `exploration` and successful segments with no failure are no longer discarded. **[H4]**

### 3.2 Conditions, separated from actions

Today a lesson's identity fuses the trigger action with the cause (`lessons.ts: lessonOf`). v2 separates them:

```ts
Condition  { id, causeClass, causeDetail, signature /* masked error template */, probe? }
Exposure   { conditionId, actionKey, workspace, runtime, n, lastLts }   // A has failed with C here
Remedy     { id, conditionId, kind: 'prerequisite'|'variant'|'procedure', steps, safety }
```

A condition is "PostgreSQL not accepting connections on :5432" (`service-unavailable`, `5432 postgresql`), whatever action met it. An **exposure edge** records that `pnpm test` (and later `pnpm migrate`, `psql`) has failed with it. Retrieval at pre-action asks "which conditions is this action exposed to here, and which might it be exposed to?"; post-failure lookup is by condition signature, so a lesson learned on `pnpm test` answers `pnpm migrate`'s identical failure at once. **[H1 → held-out variant failures, repeat mistakes]**

**Error signatures.** Keep the deterministic cause rules as tier 1. Add tier 2: `err_norm` templates with numbers, paths, ids and hashes masked, clustered by exact template; a cluster that recurs with the same remedy becomes a condition even when the cause class is `unknown` (today `unknown` can never reach tentative). An LLM may propose a name and a probe for a cluster (`llm-proposed`), never its evidence. **[H9 → learnable conditions on held-out worlds without new regex rules]**

## 4. Learn: hypotheses on a generalization ladder

### 4.1 Hypothesis kinds

| kind | form | learned from |
|---|---|---|
| **remedy** (today's lesson) | condition C blocks exposed actions; remedy R clears it | recovery segments |
| **strategy** | for goal kind G in scope, procedure P reaches G at cost c_P vs alternatives | successful segments with the same goal kind |
| **avoidance** | action X in situation S leads to a bad outcome (revert, correction, harm, a costly failure) | segments ending in a failure marker; attested corrections |
| **precondition** | before X, check Q (a probe or a read-only call) | remedies whose condition has a probe; declared checks; user teaching |
| **invariant** | never/always X (block, validate) | user-approved only |

**Strategy learning** (new). Group successful segments by (goal kind, workspace, first-step family); mine their step-key sequences (contiguous n-grams, deterministic); compare cost distributions of competing procedures with the same goal marker. A procedure that is cheaper with non-overlapping cost intervals over ≥ N independent units becomes a strategy hypothesis ("in this repo, `pnpm test --filter <pkg>` reached test-pass at 0.2× the time of `pnpm test`"). Selection bias is handled as for remedies: units, not sessions; agents who chose each procedure are recorded (propensity by agent profile), and the comparison is only between procedures chosen by overlapping agent populations. **[H4 → cost per success −30% on strategy families, success rate unchanged]**

### 4.2 The generalization ladder

Every hypothesis lives at one rung and is promoted one rung at a time, only on **held-out instances** (instances outside the set that formed the current rung):

| rung | scope of the claim | promotion evidence | example |
|---|---|---|---|
| 0 exact | this action key, this workspace | (formation) one clean unit | `pnpm test` ↔ :5432 ↔ `docker compose up -d` |
| 1 local | any action exposed to C in this workspace | ≥ 2 held-out actions (not in formation) where R cleared C | `pnpm migrate` hits :5432, same R works |
| 2 skill | a parameterized remedy/procedure across workspaces sharing the relevant fingerprint features | ≥ 2 held-out workspaces with the feature, success; ≥ 1 negative control (workspace without it) where the claim was not delivered or was correctly silent | "compose-managed Postgres down → `docker compose up -d <svc>`" |
| 3 rule | cause class → remedy template, across stacks | held-out successes across ≥ 3 stacks, zero false-generalization on negative controls | "service-unavailable on a compose-declared port → start that compose service" |
| 4 invariant | always/never, enforced | user approval (unchanged) | block `curl … \| sh` |

Demotion is symmetric: a failure on a held-out instance at rung k sends the claim back to k−1 for that instance's scope (the exact cells keep their own evidence throughout). False-generalization rate is a first-class counter per rung, reported by `twice why`. **[H1 → held-out variant failures ≤ 50% of none's, false generalization ≤ 5%]**

This replaces LEARNING_MODEL §9's "abstraction hypotheses are cut": they are allowed, and bounded by evidence exactly like everything else.

## 5. Verify: three layers

1. **Evidential (keep, simplify).** Per (hypothesis, rung, cell): the treated/untreated contrast on trials (today's §4 tables and pooled prior) and delivered-outcome evidence feed one Beta posterior on efficacy `P(R clears C)` and one on presence `P(C present | situation)`. The z-gate and lift threshold remain as the *promotion* test to `verified`, unchanged; what changes is that *speaking* no longer waits for it (§7).
2. **Interventional (extend the holdout).** Today's deterministic 10% holdout (`sha256(session ‖ lesson) mod 10`) becomes a policy: withhold where the posterior is uncertain and the expected cost of withholding is low; never withhold an unsafe-avoidance or a user invariant. For sibling remedies/strategies, choose by **deterministic Thompson sampling** (seeded by session and hypothesis id) restricted to safe options with a regret cap per workspace. This is the exploration Twice lacks (BENCHMARK E8). **[H5 → share of sessions on the cheapest known-good strategy, cost per success, bounded extra failures]**
3. **Portfolio regression gate (new).** Because derivation and `decide()` are deterministic, Twice can replay any past situation in the ledger through a candidate knowledge state. Before a hypothesis is promoted a rung, or a new level/timing is allowed, replay the workspace's (and, for rung ≥ 2, the portfolio's) logged situations with and without it and count: decisions it would have added where the logged outcome shows it wrong (a deny where A then passed untreated; advice on a session that never met C), and protected cases it would have changed (situations the user approved or corrected). Promotion requires zero protected-case changes and a false-fire rate under the bar. This is off-policy evaluation over logged data, RELAI's "reject during search" applied to learned policies, and needs no simulator. **[H3 → false denies ≤ 3%, stale deliveries, and lower learning latency at equal precision]**

## 6. Belief revision: regimes instead of terminal states

Replace the terminal `degraded → retired` path and its special cases with a small state space over two posteriors, plus change detection:

```
emerging → confident → active ─► weakening ─► challenged ─► replaced ─► dormant
                         ▲                                              │
                         └──────────── re-activated (fast) ◄────────────┘
```

- **Change detection.** A run-length change-point test on the presence and efficacy streams (generalizing today's "condition looks absent" rule, LEARNING_MODEL §6, which is already a one-sided run test) marks a **regime boundary**. Evidence before a boundary is kept but down-weighted for the current regime.
- **Challenged / replaced.** When a sibling remedy or strategy's posterior dominates in the current regime, the incumbent is `challenged`, then `replaced` with a `replaced_by` edge (the `alternative_to` relation, GRAPH_SCHEMA, gets a direction and a regime).
- **Dormant, not retired.** A replaced hypothesis keeps its evidence and the **regime signature** under which it worked: the environment fingerprint features and presence pattern at the time. When the successor starts failing *and* the current fingerprint matches the dormant regime's, the dormant hypothesis is re-activated as a challenger with its old posterior as prior, so A → B → A costs one or two sessions, not a re-learning. **[H6 → reversal savings ≤ 0.5; stale advice stops within 2 sessions meeting the change]**
- **Retired** remains only for governance (`twice off`, `forget`) and for hypotheses whose regime never recurs within a long horizon (a storage policy, not a belief).

This removes most of §6's case list: early-verdict exemptions, soft vs hard degrade, retraction/return rules and false-alarm pauses become consequences of the posteriors, the change detector and the EV rule, not separate rules. Every one of today's §6 behaviors that the lab pins (`test/learn/*.test.ts`) must still hold, as tests of the new mechanism.

## 7. Retrieve and act: one expected-value rule for attention and timing

Today: post-failure hint; validate from a probe; record validate; probe-gated, record-gated and predictive up-front context; session-start brief rules; steer escalation — each with its own thresholds. v2 keeps the channels and replaces the rules with one decision, evaluated at each moment m ∈ {session_start, prompt, pre_action, post_failure} for each candidate hypothesis h:

```
EV(h, m, channel) = P(C present) · P(A upcoming | m) · P(follow | channel, runtime, model)
                    · (cost_fail(A, C) − cost(R))
                  − (1 − P(C present)) · P(follow | …) · cost(R)        // doing R needlessly
                  − P(ignore | …) · cost_channel(channel)                // a deny's lost turn, context tokens
                  − risk(R)                                              // ∞ for unsafe R: never
Speak at the earliest m where max_channel EV > 0, subject to the budget.
```

- **P(C present)** from the best available evidence: a probe or declared check (≈ 0.97 when it answers), the record (first-attempt failure history, today's record rule as a special case), the base rate with change points, the transferred prior.
- **P(A upcoming | m)** from a **next-action predictor**: at post_failure it is ~1; at pre_action it is 1; at prompt and session start it is learned from the session prefix and the workspace's history (prompt terms, as today, plus task kind, files already touched, first actions, the proxy's server set when there is no prompt). **[H8 → recall-before-action; support-via-proxy repeat mistakes]**
- **P(follow)** measured per channel, runtime and model from the `interventions` table's compliance (followed/ignored), not a preset; the lab's preset becomes a prior. **[H2]**
- **costs** from segment costs (the episode cost that is computed today and unused).

Consequences, each testable: a deterministic cause with a cheap, safe R speaks up front after one clean unit (S4 retired API: P(C) ≈ 1 from one observation, cost(R) ≈ 0 → speak; memory wins there today); an intermittent unprobed condition with a cheap R speaks up front when `P(C)·P(A)` is high enough (S5/S9/S15); an expensive or disruptive R waits for a probe or the failure; a deny is chosen over context only when P(follow | deny) − P(follow | context) pays for the lost turn. **[H2 → repeat mistakes on S4/S5/S9/S15/P4 ≤ memory's, precision ≥ 50%, false advice ≤ 5%]**

**Channels** (unchanged set, clearer roles):
- *context*: a line, weakest, cheapest; the default for anything unverified;
- *steer*: a deny carrying R; when a wrong call is costly and P(follow | deny) is measured higher;
- *reflex*: a compiled gate (validate, rewrite, block) that runs without re-deciding; only for verified, approved items (§9).

Budgets (3 items, 600/1,500 chars) stay; the EV rule orders candidates within them.

## 8. Transfer by evidence

A transferred prior is weighted by the **overlap of fingerprint features the hypothesis depends on**. Dependency is learned, not declared: for each rung-≥ 1 hypothesis, record which fingerprint features were present in every workspace where it held (and absent where it failed or never applied). Target workspaces with those features get the prior (capped, as today at ≤ 0.75); targets without them get nothing, and a delivery there is a negative-transfer event. Same-workspace, other-runtime transfer (E4) stays as it is. Cross-install transfer (a team, opt-in) would share only hypothesis skeletons, rung and evidence counts — never content — under THREAT_MODEL's rule that another party's experience is a prior, not authority. **[H7 → same-stack transfer ≥ 30%, negative transfer ≤ 5%]**

## 9. Learned-policy compilation

What has climbed the ladder and stayed stable should stop costing a decision at runtime and become an inspectable artifact:

| source | compiled to | runtime cost |
|---|---|---|
| verified precondition with a probe | pre-action gate in the snapshot (`hook-index.json`, today's path) | a probe |
| verified strategy (procedure) | an Agent Skill / AGENTS.md section / runbook, with its evidence summary and scope | zero per call |
| verified rung-3 rule | a portable rule pack (exported, safety-filtered as today) | zero |
| repeated correction the agent can't satisfy from context | for SDK agents: a suggested program change (a check step), as a reviewable diff | zero, after review |

Compiled artifacts remain under measurement (holdouts continue; the portfolio gate re-runs on each regeneration) and are withdrawn when their hypothesis weakens. Compilation is where Twice meets RELAI's "structural learning" without owning the agent's code: a skill or gate is the runtime-layer analog of a harness edit. **[H10 → tokens per success, deny turns, measured with the LLM-agent tier]**

## 10. Measure

- **In every install**: `twice report` extends to a learning curve from the user's own ledger — cost per successful segment by goal kind over time, repeat rate per condition, compliance per channel, false fires, the holdout contrast — i.e. LEARNING_DEFINITION §9 measured in the field.
- **In the lab**: the LEARNING_DEFINITION protocol — LLM-agent tier with tapes, held-out worlds never traced during tuning, new scenario families (variants with negative controls, success-only strategy families, A → B → A reversion, a 100+ session compounding world), and the 2 × 2 baseline (memory × {up-front, situational}). **[H0: prerequisite]**

## 11. What stays, what goes

| keep | replace | add |
|---|---|---|
| ledger, provenance, attestation, censoring, tamper flags | incident-only derivation → segments | edit summaries, env fingerprints, goal markers |
| safety classes; unsafe never delivered | action-keyed identity → condition + exposure | error-template clusters (tier-2 causes) |
| per-(workspace, runtime) cells | terminal degrade/retire → dormant regimes | strategy and avoidance hypotheses |
| contrastive held-out gate for `verified` | 20+ timing rules → one EV rule with measured P(follow) | generalization ladder with negative controls |
| post-failure keying; probes; record; declared checks | fixed 10% holdout → uncertainty-driven holdout + safe Thompson exploration | portfolio replay gate |
| determinism, rebuild equivalence | template-only text → structured advice (+ optional llm-proposed phrasing) | compilation to skills/gates |
| three-arm lab, real-system tapes | regex-agent-only lab | LLM tier, held-out worlds, 2×2 baseline |

## 12. Where the compounding moat really is

Not in storing memories: anyone can store text, and the evidence here is that stored text is 26-32% wrong. The compounding assets are the ones that get *more valuable per experience* and that competitors' architectures don't produce:

1. **The intervention ledger.** Every delivery with its channel, timing, compliance and outcome, plus holdouts — a growing dataset of *what saying what, when, did to which agent*. It calibrates P(follow) and P(C) (§7), which is what makes early speech safe. Memory systems log no compliance; RELAI's runs are offline.
2. **The portfolio of past situations.** Each experience adds a regression case; the portfolio gate makes each new learned rule safer than the last, so the rate of safe promotion rises with experience instead of noise rising with it (text memory's failure mode, LIMITS §1.6).
3. **Evidence-bounded abstractions.** Rung-2/3 hypotheses that held across held-out workspaces are reusable in the next workspace on day one. This is where experience 101 benefits from experiences 1-100 *that were not about the same action*. With opt-in sharing of skeletons and counts, it compounds across installs.
4. **Compiled procedures.** Verified strategies become skills and gates that cost nothing per call; the agent gets faster, not only less wrong.

The honest caveat: (1) and (2) are per install until there is a trust model for sharing them; (3) and (4) are unproven until the ladder shows held-out gains. That is what Phase 3 must measure first.
