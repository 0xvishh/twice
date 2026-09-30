# Phase 3 research: what the published learners would buy on Twice's targets

Time-boxed to one turn (the founder's guardrail), written after P3-1..13 (docs/BENCHMARK.md, "Phase 3 experiments") and before building candidate learners. It covers three things: what the strongest published approaches do, where the lab's ceiling is, and which two candidates to race next.

## 1. The ceiling first: what any learner can reach in this lab

An **informed oracle** (`scripts/informed-oracle.ts`) is an analysis reference, never a baseline. It knows every learnable condition's cheapest right fix from day 0 and knows which task a session is. It knows a condition is *present* only where a real system could: a deterministic condition, or one of the coding world's probes. It says the fix up front, denies before the call where presence is known, hints after a failure and steers the retry. It has no learning latency and no holdouts. `scripts/share-of-gain.ts` reports each arm's **share of achievable gain**, (none − arm) / (none − oracle).

Evaluation seeds 1-3 × 15 days, equal compliance, no declared checks (support/ops via the proxy, Twice with learned checks in support), repeat mistakes per opportunity:

| world | none | oracle | memory | mem0-local | Supermemory | Twice | Twice's share | ceiling vs memory |
|---|---|---|---|---|---|---|---|---|
| coding | 1.911 | 0.293 | 0.868 (64%) | 0.895 (63%) | 1.260 (40%) | **0.390 (94%)** | 94% | 3.0× |
| support | 1.633 | 0.498 | 0.837 (70%) | - | 1.089 (48%) | **0.533 (97%)** | 97% | 1.7× |
| ops | 1.486 | 0.526 | 0.778 (74%) | - | 0.795 (72%) | **0.621 (90%)** | 90% | 1.5× |

Other headline metrics, as Twice's share of the achievable gain (coding / support / ops):
- retries: 76% / 79% / 80%
- tool calls: 73% / 96% / 79%
- tokens per success: 65% / 85% / 67%
- human interventions: 66% / 85% / 81%

**Learning latency** (sessions from a condition's first occurrence to the first correct delivery anywhere): oracle 0; memory 1.2-2.1; Supermemory 0.9-11.2; **Twice 12.8-16.1**. This is the clearest loss.

What this means:
- **Repeat mistakes are saturated.** No learner can be more than 3.0× / 1.7× / 1.5× better than memory in these worlds, whatever its design, because agents follow a line up front half the time and three to five conditions per world show nothing before the call. Twice already takes 90-97% of what is possible.
- **Multiples need a different lever.** There are four:
  - new information before the call: declared checks, and now **learned checks** (P3-13: support without declared checks 0.93 → 0.46), plus probes;
  - a **channel** stronger than a line (a reflex that runs a cheap, safe fix before the call; the lab's simulator has no compound commands to measure it);
  - **latency**, where the gap to the oracle is large;
  - **work per task**, where a verified procedure can replace a long exploration. The lab has no exploration-heavy recurring tasks yet: studio's strategy family is 1 call vs 12 calls' worth of tokens, not 20 calls vs 3.

## 2. The published learners, at the level of their algorithms

| system | experience → knowledge | verification | delivery | reported result | what it would buy here |
|---|---|---|---|---|---|
| **Reflexion** (Shinn et al., 2023) | After a failed trial, the model writes a verbal self-reflection; it is kept in an episodic buffer (the last few). | None beyond the task's own success signal on the retry. | Prepended to the next trial of the *same* task. | Large gains on repeated attempts at the same task (HumanEval, ALFWorld). | Within-session retry help. Twice already has it, with evidence: the post-failure hint and the P3-1 in-session steer. Adds nothing across sessions. |
| **ExpeL** (Zhao et al., AAAI 2024) | Gathers trajectories over training tasks; an LLM extracts natural-language *insights* by comparing failures with successes, using ADD / EDIT / UPVOTE / DOWNVOTE operations on an insight list; stores successful trajectories. | Insights gain importance by votes as more comparisons support them; there is no statistical test. | Insights in the prompt, plus retrieval of similar successful trajectories as examples. | Performance rises with more experience, and transfers across tasks. | The "compare a failure with a success" step is Twice's incident/trial contrast. The insight vote is a weak version of Twice's belief. Worth taking: **retrieval of a successful trajectory as a procedure** (see AWM). |
| **Agent Workflow Memory** (Wang et al., 2024) | Induces reusable **workflows** (common sub-routines with variables abstracted) from successful trajectories, offline or online. | Online: only trajectories judged successful are used. | Workflows added to the agent's memory/prompt. | +51.1% relative success on WebArena, +24.6% on Mind2Web, **fewer steps** for successful tasks; 8.9-14.0 points over baselines as the train-test gap widens. | The closest match to the "work per recurring task" target: a verified multi-step procedure that skips exploration. It needs exploration-heavy tasks to show; the lab doesn't have them yet. |
| **Voyager** (Wang et al., 2023) | A **skill library of executable code**, added only after the environment and self-verification confirm success; skills compose. | Execution plus a verifier. | Retrieved by embedding for the next task. | Many-fold more items and faster milestones than baselines in Minecraft. | "Verified before stored" is Twice's rule already. The executable-skill form maps to H10 (compiled procedures, reflexes). |
| **Dynamic Cheatsheet** (Suzgun et al., EACL 2026) | After each solved problem, an LLM curates a persistent **cheatsheet** of strategies and code snippets (a cumulative variant, and a retrieval variant). | The model's own judgment of what worked; no ground-truth labels at test time. | The whole cheatsheet is in the prompt at every query. | Large jumps on math and puzzle benchmarks from test-time reuse. | A compact, always-present index of *verified* items: a candidate for Twice's latency loss (below). |
| **ACE** (Agentic Context Engineering, 2025) | An evolving **playbook**. A generator acts, a reflector distills lessons from execution feedback, and a curator merges **delta updates** (itemized bullets with helpful/harmful counters) with grow-and-refine deduplication, which avoids "context collapse". | Execution feedback (no labels). Counters per bullet. | The playbook in context. | Matches the top AppWorld agent with a smaller open model; +10.6% on agents, +8.6% on finance; lower adaptation cost. | **Itemized entries with helpful/harmful counters** are Twice's cells with belief. ACE's win comes from an *always-present, compact, itemized* playbook, the delivery form Twice lacks up front (latency). |
| **RELAI** continual learning (docs/research/COMPARISON.md) | Offline search over agent programs and prompts, gated by a regression suite. | Portfolio replay; changes rejected during search. | Edits the agent. | - | H3's portfolio gate. Not a runtime layer. |
| **Contextual bandits / safe exploration** (Thompson sampling with a regret cap) | - | Posterior per arm. | Choose among safe siblings. | - | E8 showed the lab has little to choose between (one cheap fix dominates). Low value here. |
| **Belief revision / change points** | - | Run-length tests. | - | - | Already there as the absence rule. P3-10 (dormant regimes) measured nothing to gain in these worlds. |
| **Procedure / program synthesis from traces** (AWM, Voyager, SkillWeaver-style) | Abstract a successful trace into a parameterized procedure; verify it by replay. | Execution. | A skill (SKILL.md-compatible) or a tool. | - | The same as AWM for our purposes. |

Also: Supermemory's company-brain (docs/research/COMPANY_BRAIN.md, read on `claude/gracious-mendel-1agnus`) does not learn from task outcomes. Its skills are drafted by a person and approved by one. The pieces worth testing are:
- a small **index up front with the body on demand**, with a budget and a truncation notice (item 7);
- **keys by argument shape and by error kind × tool family** (items 2-3);
- **success-gated trajectory checkpoints** as procedure input (item 4);
- **deterministic false-success detectors** (item 8).

**What all the strong published systems share and Twice lacks:** the learned knowledge is **always in front of the agent in a compact, itemized form** (ACE's playbook, DC's cheatsheet, AWM's workflows, company-brain's skill index). Twice instead speaks only when a predictor says the action is coming. That choice is what gives Twice its precision, context and staleness wins, and it is also the direct cause of its latency loss. None of these systems verifies statistically, measures compliance, keys by condition, or keeps unsafe items out: that stays Twice's edge.

## 3. Candidates to race (at most three; today's Twice stays the default)

- **v2a: the verified playbook index** (ACE / DC / company-brain item 7). At session start, a budgeted index of *every* deliverable, safe lesson and strategy of the workspace, one line each: `A ✗ cause → R`, most recently supported first. The index holds at most N lines and ~300 characters, with "showing k of m". The full line stays at the prompt, the action and the failure, as today.
  - Aimed at: learning latency (help from the next session, as memory does), and up-front help where the predictor misses (the proxy has no prompt).
  - Risk: context, precision and staleness (P3-8 put full lines in the proxy brief and lost at 30 days). Here the lines are short, capped, and only for items still deliverable.
  - Measured on: latency, occurrences until first help, repeat mistakes, context tokens, stale deliveries, all at 30 days.
- **v2b: condition-keyed lessons across actions** (H1; company-brain items 2-3). A lesson answers any action that fails with the same condition signature: same cause class and detail (a port, an error code) and the same tool family, in the same workspace. The post-failure lookup and the in-session steer use the condition, not the action key, so `pnpm db:seed` hitting :6379 gets the Redis fix learned on `pnpm test`.
  - Aimed at: held-out variant failures (studio V1h/V2h) and latency for sibling actions.
  - Risk: false generalization (V1n/V2n are the negative controls).
- **v2c (only if the benchmark gains exploration-heavy recurring tasks): verified procedures** (AWM / Voyager). A success-gated trace becomes a parameterized procedure, delivered as a skill-index entry.
  - Aimed at: work per task, the only place 3-10× is structurally possible and memory can't follow. Deferred until Phase 2 lands those tasks.

Every candidate:
- runs behind the same flags as today's arm;
- passes the THREAT_MODEL tests;
- reports learning curves (failures at the k-th occurrence), not only averages;
- is kept only on evidence from dev seeds, then evaluation seeds, and the held-out studio world.

## Sources

- Reflexion: https://arxiv.org/abs/2303.11366
- ExpeL: https://arxiv.org/abs/2308.10144
- Agent Workflow Memory: https://arxiv.org/abs/2409.07429
- Voyager: https://arxiv.org/abs/2305.16291
- Dynamic Cheatsheet: https://aclanthology.org/2026.eacl-long.333/ , https://github.com/suzgunmirac/dynamic-cheatsheet
- ACE (Agentic Context Engineering): https://arxiv.org/abs/2510.04618
- Supermemory company-brain: docs/research/COMPANY_BRAIN.md (branch `claude/gracious-mendel-1agnus`, commit 0a91d69)
