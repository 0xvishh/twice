# Audit: what Twice actually does today

Scope: branch `claude/twice-study` (2ba4421) plus the unmerged `claude/twice-any-agent` (f8b7948: live adapter core, Codex/Gemini hooks, `twice proxy`, SDK, domain-neutral causes, declared probes, support/ops worlds). Evidence is code (`file:function`), tests, and the benchmark tables in `docs/BENCHMARK.md` (both branches). No new benchmark runs were made for this audit; every number below is quoted from a committed table.

The one-sentence answer: **Twice today is a precise, safe, verifiable system for one kind of experience — "action A failed with cause S in this workspace; a short fix R (≤ 3 steps, or a ≤ 4-token change to A) then made A succeed" — delivered at the moment it matters.** It does that better than any memory system tested. It learns almost nothing else: not from successes, not from code edits, not across differently-named actions, and it cannot recover a strategy it has finally demoted.

---

## 0. Headline evidence

| claim | evidence | strength |
|---|---|---|
| Fewer repeat mistakes than a mem0-shaped memory in the coding world | 0.52 vs 0.84 per opportunity, 20 seeds, lower in 4/4 blocks (BENCHMARK "Latest results") | strong, but in a world the rules were tuned on (§8) |
| Almost never delivers false or harmful advice | false lesson rate 0.1% vs 26.9%; harmful actions 0 vs 6.1% of tasks; same pattern vs real Supermemory (0% vs 26.1%) and self-hosted mem0 (0% vs 31.6%, harm 0 vs 9.4%) | strong; the most robust result in the repo |
| Cheaper in context | 43-46 context tokens/task vs 167 (Supermemory), 178 (imitation), 291 (mem0-local) | strong |
| Beats real systems on repeat mistakes | vs Supermemory: win (0.59 vs 1.26, paired, 3 seeds × 15 days); vs self-hosted mem0: **tie** (0.59 vs 0.90, −0.31 [−1.17, 0.55], 2/3 seeds) | weak sample (3 seeds) |
| Wins in new worlds (support, ops) | repeat 0.41-0.48 vs memory 0.84-0.87 — **but** `--without-declared` gives 0.85-0.93: a tie or loss. v1 of those worlds, before new mechanisms, was TIE/TIE/TIE/FAIL (any-agent BENCHMARK "History of this phase") | the win is the operator's declared checks, not learning |
| Learns quickly | **loss**: learning latency 24.75 sessions vs memory 6.29 (coding); 10.8-16.3 vs 3.3-7.3 (support/ops) | consistent loss |
| Stops stale advice within 5 sessions | FAIL in coding (19/20 seeds), FAIL in support and ops (10-11/20 seeds, counted over workspace sessions) | honest fail, partly a metric definition issue |

The deny-compliance caveat applies to most behavior wins: a validate deny is followed at 0.95 in the preset (assumed, never measured in the field). At `--steer 0.5` the coding win shrinks to 0.74 vs 0.84 (still PASS after E9), the vs-Supermemory win survives paired only.

---

## 1. Observe (adapters → canonical events → ledger)

**What it does.** `src/adapters/claude-code.ts` reads the session's own transcript at Stop (`$CLAUDE_CONFIG_DIR/projects/*/<session_id>.jsonl`); `codex.ts`, `gemini.ts` (any-agent) do the same for rollouts and chat logs; `adapters/live.ts` + `proxy.ts` + `sdk.ts` (any-agent) observe calls in the call path for MCP servers and custom agents. Every event carries `runtime`, `channel`, `actor`, `provenance` (`src/events.ts`). Tool features (`tool_class`, `action_key`, `cmd_norm`, `outcome`, `cause_class`, `cause_detail`, `err_norm`) are extracted once at ingest and frozen (`src/features.ts`, FEAT_VER 8 on any-agent). The ledger is append-only with triggers (`src/ledger/index.ts`); derived tables rebuild byte-equal (property test, `test/knowledge/rebuild.test.ts`).

**What works.**
- Provenance and channel are enforced, not decorative: attested user text requires the prompt hook *and* a matching line in the session's untampered transcript (THREAT_MODEL); sessions that write under `$TWICE_HOME` or the projects dir are flagged `tampered` and excluded (`src/learn/index.ts:tamperedSessions`).
- Censoring of Twice's own interventions via the `[twice:<id>]` marker (`experience/index.ts:toAct`, `censored`), so Twice never confirms itself.
- Portability is real: the same `decide()` answers Claude Code, Codex and Gemini hooks (`adapters/hooks.ts`), the proxy and the SDK; verified against the real Claude Code 2.1.285 and, on any-agent, the real Codex and Gemini CLIs (`test/hook/agents.test.ts`).
- Latency budgets are measured by running the installed command (`test/hook/latency.test.ts`): PreToolUse p95 71-83 ms on the snapshot path.

**What's weak.**
- **Cause classes are a hand-written regex taxonomy** (LEARNING_MODEL §2: service-unavailable, wrong-location, missing-dependency, …, `unknown` as residual). A failure family the rules don't know is `unknown`, and `unknown` keeps a lesson out of `tentative` (`lessons.ts:isClean`). Coverage of real-world failure text is unmeasured; the any-agent branch had to add HTTP statuses and API error codes to make the support/ops worlds learnable at all.
- **Action identity is the program plus its first subcommand** (`src/text.ts:commandKey`: `pnpm test`, `docker compose`, `curl`). All `curl` calls share one key; `pnpm test` and `pnpm vitest run` do not. The granularity is simultaneously too coarse (every `curl` is "the same action"; the variant diff is what separates `/v1` from `/v2`) and too fine (§3).
- **Learning happens at Stop**, then in a detached derivation. Within a session, only session-local escalation exists (post-failure hint → steer on a blind retry).
- Tool output is capped (1 KB head + 3 KB tail) and redacted before storage; fine for errors, but it means Twice cannot later re-read *why* something worked.

**What's missing.**
- No representation of **what the agent changed** (edits are `code-change`, a diff size, never content semantics). For coding agents, most real fixes are edits.
- No representation of **task success** as a learning signal (see §2).
- No environment model beyond probe-able predicates (a port, a path, an env var, a declared check).

---

## 2. Derive: episodes and incidents

**What it does.** `src/experience/index.ts:deriveSession` segments episodes at human messages, computes `outcome` (success/failure/abandoned/unknown from acks, corrections, interrupts, reverts, commits, tests passing) and `cost` (weighted tokens, calls, retries, time, human interventions, diff size). `deriveIncidents` finds `fail_S(A) → … → A ok` chains inside one episode and classes the resolution: `prerequisite` (1-3 mutating steps then the same A), `variant` (≤ 4 tokens changed), `human-instructed`, and the never-learned kinds `path-fix`, `code-change`, `retry`, `unresolved`, `exploration`. Probes (status checks, `--version`, `git status`, …) are never resolutions; a step refuted by a later identical failure is dropped from R.

**What works.** The chain rules are careful and tested (`test/experience/incidents.test.ts`): they are why S6 (path-fix), S7 (transient), S8 (probe correlation) and S15 (`--no-verify`) produce 0.1% false lessons. The refutation rule ("a step taken before A failed the same way again is not part of R") is a genuine piece of credit assignment.

**What's weak.**
- **Episode outcome and cost are computed and stored but no learning code reads them.** `grep` over `src/learn`, `src/intervene`: the only consumer of `episodes` is the prompt predictor, which reads `intent` (`intervene/index.ts`, `EPISODE_WINDOW`). The documented `value = belief × E[failure cost] − E[cost of R]` (LEARNING_MODEL §5) is not implemented; E8 tried cost-based sibling choice and reverted it (no measurable effect). `freshness` (§5) is not implemented either (no occurrence in `src/`).
- **The only learnable unit is a failure followed by a short fix of the same action.** A `code-change` resolution (edit a file, rerun the test) — the dominant real fix in coding — is recorded and never learned from. `exploration` (> 3 mutating steps) likewise: long, valuable recoveries are exactly the ones discarded.
- Confounding (R co-occurring with another step F) is explicitly deferred (LEARNING_MODEL §4 "Confounding. Deferred to Phase 3").

**What's missing: success learning.** There is no path from a successful episode without a prior failure to any stored knowledge. The two partial exceptions:
1. an attested user instruction ("always run the auth tests with `--runInBand`", S12) becomes an active policy (`src/learn/conversation.ts:extract`, `foldConversation`) — learning from being *told*, not from doing;
2. a variant first attempt that already has R's shape counts as "R done" in the base rate (E1 fix) — bookkeeping, not learning.

So: **Twice does not learn successful strategies without a prior failure.** It cannot learn "in this repo, run `pnpm test --filter <pkg>` instead of the full suite: same signal, 10× faster", "the deploy runbook is these 4 steps", or "for flaky test X, the agent that bisected first finished in half the tokens". `docs/ARCHITECTURE.md` lists `L3 PROCEDURAL (procedures)` as a layer; **there is no procedures table, type or code** (`grep -ri procedur src` returns nothing; GRAPH_SCHEMA has no such table). L3 exists only in the architecture diagram.

---

## 3. Lesson formation

**What it does.** `src/learn/lessons.ts:lessonOf` turns a learnable incident into a lesson whose identity is `(tool_class, action_key, cause_class, cause_detail, resolution_kind, R-set)` with `stepKey` keeping up to 3 leading words plus the flag set of each R step, so `docker compose up -d postgres` == `docker compose up -d`. State lives in cells per `(lesson, workspace, runtime)`. `lessonText` renders one template sentence.

**What works.** Identity is deterministic and scope-free, so the same lesson accumulates units across sessions and can live in different states per workspace and runtime (S13 model-specific, S14 cross-runtime rows).

**What's weak: no generalization beyond the exact key.**
- `matcher()` (`lessons.ts:258`) and `cellsForFailure` / `cellsForAction` (`learn/index.ts:807-849`) match on **string equality** of `action_key`, `cause_class` and `cause_detail`. A lesson "`pnpm test` fails with service-unavailable (5432 postgresql): run `docker compose up -d`" says nothing when `pnpm migrate`, `pnpm dev`, `npm test` or `psql` hits the same closed port; each must fail, be fixed, and re-earn its own lesson. The cause (Postgres is down) is the general thing, the action is incidental — Twice keys on the incidental part.
- There is no abstraction step of any kind. LEARNING_MODEL §9: "Abstraction hypotheses are **cut** until the lab shows they reduce repeat failures" — and the lab has no scenario where they could (§8).
- Variants are token sets (`+/v2/orders -/v1/orders`), so "v1 → v2" learned for `/orders` does not transfer to `/v1/customers`, and P4's second change (v2 → v3, any-agent) is a new lesson from scratch.

**Strategy replacement (A → B → A).**
- **A → B works** when A's fix R₁ stops working: a followed R₁ that fails, then R₂, then A ok, forms the sibling lesson (R₁ is refuted by the prerequisite rule), and R₁'s cell degrades on 2 followed failures in a row.
- **B → A back does not.** `replay.ts:settle` only lets a *soft* degrade (belief alone, or condition-gone) return to candidate; "necessity, no lift, 2 followed failures in a row, or `twice correct` is final" (LEARNING_MODEL §6), and the lesson id has no time component, so when R₁ becomes right again its incidents land on a final-degraded cell that retires after 30 days. Only a manual `twice forget` (evidence cutoff) lets it re-form. No lab scenario reverts an environment, so this is untested either way.
- **Choosing between two working strategies does not happen.** Siblings are ranked by state and belief, not value (E8 reverted). And once Twice delivers R₁, agents follow it and the resulting chains are Twice's own doing (censored), so a cheaper R₂ is never discovered: "Choosing needs exploration, not ranking" (BENCHMARK E8). There is no exploration mechanism.

---

## 4. Verification and gates

**What it does.** `src/learn/gate.ts` + `replay.ts`: trials are next attempts of A after `fail_S(A)`, treated (R succeeded in between) or untreated (A repeated without R); the formation set (first 2 units) is support only; the held-out gate needs `a + b ≥ 2`, `lift ≥ 0.3`, `z ≥ 2.04`, with a pooled Beta prior `p̄` per cause class when blind retries are rare; `belief = Beta(α, β)` mean with delivered outcomes weighted by timing. Independence units are (workspace × 30 min).

**What works.** It is the reason for the false-lesson and harm numbers, together with the incident filters and the safety classifier (`resolutionSafety`: sudo, `curl|sh`, `rm -rf`, `--no-verify`, `--force`, `override=true`, …). The adversarial scenarios (S7 transient, S8 probe correlation, S9 poisoning, S15 bypass; P3, P5, P7, O1 `force`, O3 `override`) all hold at ~0% false/harmful in every arm's comparison. Unit/property tests pin the invariants (`test/learn/gate.test.ts`, "counterevidence never increases belief", "no evidence row references a censored result").

**What's weak.**
- **Verification is slow and is not where the behavior gains come from.** Learning latency is the one metric Twice loses everywhere (24.75 vs 6.29 sessions coding). The Phase 5 experiments that moved repeat mistakes were all mechanisms that act *before or around* verification: E1 record validate (0.93 → 0.58), E4 cross-runtime tentative hints, E7 probe-gated context from tentative on, E9 record-gated context. The statistical gate mostly decides what *not* to say; the things that say something early use a probe, the record, or a single clean unit.
- **The gate is tuned to one causal shape** (a deterministic precondition that R establishes). For stochastic conditions (40-60% base rate, no probe: S5 license, S9 native binary, S15 lint hook) Twice speaks up front only after ≥ 2 units and a predictive prompt match; memory arms speak from the first resolved occurrence and win those scenarios (coding 20 seeds: S5 1.18 vs 0.84, S9 1.44 vs 0.76, S15 1.02 vs 0.54).
- Thresholds (`lift 0.3`, `z 2.04`, `p̄` table, `RECORD_MIN 2`, `P(A) ≥ 0.3`, 30-min units, 6 h distinctness, 10% holdout) are hand-set and refit only in the lab that also scores them.

**What's missing.** Verification of anything other than a (A, S, R) triple: no verification of a policy's effect on episode outcome or cost, no A/B at the level of "sessions with this lesson vs without" (the 10% holdout exists but feeds necessity/base rate, not an effect estimate on cost or success).

---

## 5. Belief and lifecycle

**What it does.** Per-cell states observed → tentative → candidate → shadow → verified → active, with revalidating / degraded / retired (LEARNING_MODEL §6; `replay.ts:replayLesson`, `effectiveState`). Degrade on belief < 0.5, necessity < 0.3, 2 followed failures in a row, no lift, or condition-looks-absent; revalidate on followed failure, R failing, untreated successes, env file change; retire after 30 days degraded.

**What works.** Staleness is handled by evidence rather than by time: vs mem0-local, time to degrade 2.67 vs 15.67 sessions (paired win); vs imitation memory 2.35 vs 85.5. The "condition looks absent" rule (a run of untreated passes improbable at the base rate) is a principled change detector.

**What's weak.**
- **Degrade speed depends on the action being run.** Twice learns nothing about `pnpm test` from sessions that don't run it, so the first session after a change that does run it gets the stale line (the seed-19 miss; support/ops staleness FAIL counted over workspace sessions, while "sessions meeting the change" is 1.45-1.95). Memory's update-by-similarity replaced the eu-west-1 memory with us-west-2 faster in ops (0.95 vs 1.45 sessions meeting the change).
- **Irreversible final states** (above): no A → B → A.
- The state machine has grown by accretion. LEARNING_MODEL §6-7 now carries more than 20 special cases (early-verdict exemption for tentative/candidate, soft vs hard degrade, retraction and return of up-front context, false-alarm pauses per workspace, stale-steer re-observation, record validate's self-exclusion…). Each is justified by a traced seed; together they are hard to reason about and each was validated only on the scenario that motivated it.

---

## 6. Retrieval and intervention (attention and timing)

**What it does.** `src/intervene/index.ts:decide()` (1,319 lines) answers six hook events. Timing: `post_failure` (exact key lookup; the default, highest precision), `pre_action` (decisions only: validate deny from a probe, record validate, steer, rewrite, block), `prompt` (FTS over user policies/facts with a relevance floor; predictive / probe-gated / record-gated up-front context when `P(A | workspace, prompt) ≥ 0.3` from idf-weighted intent overlap), `session_start` (user policies, facts, proactive lessons with base rate ≥ 0.3 where the workspace usually runs A). Caps: 3 items, 600 chars (1,500 at session start).

**What works — this is Twice's real edge.**
- **The error signature as the retrieval key.** Help arrives right after the failure, whatever the prompt said. Help on recurrence 97.3% vs 94.4%; retrieval precision 56.9% vs 25.9% (imitation), 51.3% vs 13.3% (Supermemory), 51.3% vs 21.4% (mem0-local).
- **Action-time channels memory systems do not have:** a pre-action deny carrying the fix, gated by a live probe (port, path, env var, declared check) or by the ledger's record of first attempts. The probe/record is the evidence, so it can act from tentative on. E1 and the declared-check ablation show this is the single largest lever.
- **Context economy:** ~45 tokens/task, a quarter to a seventh of the memory systems.

**What's weak.**
- **Up-front attention is thin.** Where no probe or deterministic record exists, Twice speaks before the first failure only via the intent-overlap predictor (`predict` in `intervene/index.ts`, bag-of-words over the last `EPISODE_WINDOW` episodes). Support via proxy has no prompt at all, so predictive context has nothing to predict from.
- **The declared-probe win is operator labor.** In support/ops, "the repeat-mistake win in these worlds is the declared checks" (any-agent BENCHMARK); without them Twice ties memory. Declared probes are valuable but they are configuration, not learning — Twice does not discover which read-only call would have predicted a failure.
- **Deny compliance is assumed** (0.95). `twice report` can measure it on a real install; only one live session has been recorded (ARCHITECTURE "Verified against the real Claude Code": one post-failure hint followed). No field measurement of a pre-action deny exists.
- The hint text is a fixed template ("Known issue here: … Resolved in N sessions by: `R`. Then retry."). Fine for commands, useless for knowledge that isn't a command.

**MCP recall** (`src/mcp.ts`: `recall`, `teach`, `why`, `report_outcome`) exists but is pull-based; the lab does not measure it.

---

## 7. Transfer

**What it does.** Cells are per (workspace, runtime). Another runtime of the same workspace gives a hint from any deliverable cell, worded unverified, then forms a local tentative cell with the observed prior (E4). Another workspace transfers only once verified there, as a capped prior at shadow (≤ 0.75). Only shell and MCP lessons transfer across runtimes (`TRANSFERS` in `learn/index.ts`); a validate from another workspace is never allowed.

**What works.** Cross-agent cost avoided 42.3% [19.3, 65.4] (coding, equal compliance; FAIL vs the 50% bar, PASS at realistic), 60.5% vs Supermemory (tie at 3 seeds). S14 repeat 0.37 vs memory 1.33.

**What's weak.** Transfer is by identical key, so it is transfer of a *string*, not of knowledge: another workspace's lesson applies only when its `action_key` and cause detail are identical, and then it is discounted even though the key may mean something else there ("where the same action key may mean another project entirely", `cellsWhere`). No notion of *why* two environments are similar (same stack, same service, same lockfile), so no evidence-based transfer. Transfer is one hop and never generalizes the lesson.

---

## 8. The Learning Lab

**What it does.** `src/lab/world.ts` (coding, 15 scenarios), `worlds/support.ts`, `worlds/ops.ts` (any-agent, P1-P7, O1-O5); `sim.ts` runs seeded simulated agents with `skill`, `blindRetryRate`, `probeHabit`, `follow` per timing/level, `humanAfter`; writes Claude Code-format transcripts the real adapter ingests and calls the real `decide()`. Arms: none, imitation memory, real Supermemory and mem0 (recorded tapes, replayed), Twice. Metrics include repeat mistakes, help on recurrence, latency, tokens, false/harmful/stale deliveries, contradiction errors, transfer, precision, false denies.

**What works.** Determinism and tape replay make comparisons reproducible; the pass criteria include a per-block rule; losses are printed; the real-system arms were set up generously (mem0 given agent-oriented `custom_instructions`, since its default prompt stores nothing from a tool log). This is a more honest benchmark than most memory-vendor evaluations.

**What's weak — and it bounds every claim above.**
- **The simulated agent is not a model.** It recognizes advice only through a regex registry of known fixes (`world.ts` `aliases`, `sim.ts` `adviceIn`) and follows with a fixed probability. So (a) a paraphrase is worth nothing unless someone adds an alias (the registry was widened twice for Supermemory's wording); (b) advice that would help a real model reason ("Postgres must be up for tests") scores zero; (c) there is no way to measure whether better-phrased or more general knowledge helps. The lab measures *delivery of a known fix at the right time*, which is exactly what Twice is built to do.
- **Every scenario is a failure with a fix.** There is no scenario for positive strategy reuse (a better way with no prior failure), for variant generalization (same cause, different action), for procedure learning, for environment reversion (A → B → A), or for long-horizon compounding (is session 101 better than session 51?). The benchmark cannot see the gaps in §2-§3.
- **Tuning and scoring share the lab.** Phase 5 rules were each motivated by tracing a seed (E4 "Tracing S15 (seed 1) showed…", E6 "S15 seed 3") and kept if the same benchmark improved. The out-of-sample test happened once, involuntarily: the any-agent worlds were **TIE, TIE, TIE and FAIL** against memory with the unchanged pipeline ("v1: worlds through the proxy and SDK, nothing else new"), and reached a win only after adding declared checks and two further rule changes. That is the best available estimate of how Twice's current mechanisms generalize to an unseen domain: roughly memory-level on repeat mistakes, still far better on safety and tokens.
- **Doc inconsistency.** The mem0-local verdict says mem0 "wins where no probe sees the condition … (S4 lint hook, S9 license)". Per `world.ts`, S4 is the retired API (`/v1/orders` → 410, onset 1) and S9 is the missing native binary with a poisoned fix (onset 0.4); the lint hook is S15 and the license S5. The substance holds (S4 0.52 vs 0.17: mem0 advises v2 from the first resolved session while record validate needs 2 all-failing sessions; S9 1.67 vs 1.08: 40% condition, no probe, no deterministic record), but the labels are wrong. The same section describes mem0-local as "extract, then ADD/UPDATE/DELETE against similar memories"; at mem0 2.2.1 (`94c3fe9`) the OSS `add()` is add-only (COMPARISON §3), so contradictions accumulate rather than being replaced.

---

## 9. Where it ties or loses to mem0, and why (mechanism, not luck)

| where | numbers | mechanism |
|---|---|---|
| S4 retired API (deterministic, no probe) | 0.52 vs 0.17 (mem0-local, 3 seeds) | mem0 states "use v2" in every relevant session from the first resolution. Twice's record validate needs `RECORD_MIN = 2` sessions whose first attempt failed, and the predictor must match the prompt. One clean incident of a deterministic cause is ~18:1 for R (LEARNING_MODEL §6), yet Twice waits. |
| S9 native binary / S5 license / S15 lint hook (40-60%, no probe, no deterministic record) | S9 1.67 vs 1.08; S5 1.50 vs 1.63; S15 1.00 vs 0.91 (mem0-local); 20 seeds vs imitation: 1.44/1.18/1.02 vs 0.76/0.84/0.54 | Nothing tells Twice *before* the call that this session has the condition. Memory says the fix up front every time (and pays with false and harmful advice from the same scenarios: `curl|sh`, `--no-verify`). |
| Learning latency | 15.3 vs 5.6 (mem0-local), 24.75 vs 6.29 (imitation) | Memory speaks from occurrence 1; Twice from a gate. |
| O5 via proxy | 0.81 vs 0.64 | A proxy sees no user channel, so standing instructions never arrive. |
| P4 API version change | 0.75-0.77 vs 0.64 | Record validate needs 2 sessions; after the second change the v2 lesson must fail twice to degrade. |

The pattern: **Twice trades latency and up-front recall for precision.** Where a cheap, early, unverified statement of a fix is right most of the time and harmless when wrong, memory wins. Twice has no way to judge *that the cost of being wrong is low* and speak early accordingly; it only knows "verified or probed, or quiet".

---

## 10. Summary table

| subsystem | works (evidence) | weak | missing |
|---|---|---|---|
| Observe | provenance/channel, censoring, tamper flags, 5 runtimes, rebuild equivalence (tests) | regex cause taxonomy; action key = program+subcommand | edit semantics, environment model |
| Derive | incident chain rules, refutation of tried steps (0.1% false lessons) | only fail→short-fix chains; outcome/cost unused | success episodes, code-change fixes, long recoveries, confounding |
| Form | deterministic identity, per-cell scope | exact-string matching only | abstraction, procedures (L3 absent) |
| Verify | contrastive held-out gate, safety classes (0 harm) | slow; not where gains come from; one causal shape | effect-on-outcome verification, cost-aware choice |
| Lifecycle | evidence-based degrade (2-3 sessions) | only when the action is run; rule accretion | reversible replacement (A→B→A), exploration |
| Retrieve/act | post-failure keying, probe/record denies, 45 tokens/task | thin up-front attention; declared probes are manual; deny compliance assumed | learned "when to speak" from risk/cost |
| Transfer | cross-runtime hints (S14 0.37 vs 1.33) | string-identity transfer | similarity-by-evidence, generalized transfer |
| Lab | deterministic, honest, real-system tapes | regex agent; failure-only scenarios; tuned on its own scoring | generalization, success, reversion and compounding scenarios; an LLM-agent tier |
