# Fundamental limits

What each approach cannot do *because of what it is*, not because of a missing feature that a sprint would add. Each limit states the mechanism and the evidence. Strengths are stated first so the limits aren't read as strawmen.

---

## 1. Text memory (Supermemory, Mem0)

**What the architecture is good at.** It captures any knowledge that can be said in words, including knowledge that is not a command (architecture, conventions, preferences, "why"). It generalizes by meaning: a memory about Postgres is retrieved for any prompt about the database. It speaks from the first occurrence, so its latency is low (5.6 sessions for mem0-local vs Twice's 15.3). Supermemory's always-on profile covers relevance no query would predict. It is cheap to integrate and model-agnostic.

**Limits.**

1. **The learning signal is language about outcomes, not outcomes.** The extractor decides what happened by reading narration: mem0's core drops tool messages (`mem0/memory/utils.py: parse_messages`); its Claude Code plugin passes failures as prose appended to the assistant's message (`build_semantic_evidence`) and tells the extractor to trust the "agent's final response for conclusions"; Supermemory's middleware omits tool calls by default (`includeToolCalls=false`). Whether "X fixed Y" is true cannot be established inside the architecture, because nothing pairs a claimed fix with a later observation. The measured consequence: 26-32% of fix-naming lines false, 5.9-9.4% of tasks harmed (BENCHMARK, real systems). Better extraction prompts shift this number; they cannot remove it, since the information needed to verify a fix (did the same action succeed afterwards, would it have succeeded anyway) is not in the text.

2. **Frequency and recency stand in for truth.** Mem0 Platform decay reinforces by *retrieval* frequency; Supermemory's "preferences strengthen with repetition" and `sourceCount`. A wrong fix that recurs (the coincidental `rm -rf dist` after a transient EBUSY) is strengthened by exactly the process that should weaken it. There is no counterfactual: nothing asks whether the action would have worked without the fix.

3. **Retrieval is keyed to the prompt, but mistakes happen at actions.** Recall runs on the user's words (Supermemory every prompt, mem0's plugin once per session). The moment that matters — the agent about to run `pnpm test` with Postgres down, or just having seen ECONNREFUSED — has no retrieval trigger. So the systems either flood context up front (167-291 tokens/task, 13-21% precision) or miss the moment. Neither plugin emits anything on PreToolUse.

4. **Contradiction is semantic, not evidential.** Supermemory supersedes when an LLM judges a newer *statement* updates an older one; mem0 OSS keeps both. For behavioral knowledge, the trigger for revision is new *outcome evidence* (the fix stopped working after a dependency bump), which neither represents.

5. **Advisory only.** Behavior changes only if the model reads and heeds the line. There is no graded intervention and no measurement of whether a memory was followed, so the system can't learn which of its memories help.

6. **Growth without selection.** Add-only (mem0) or extract-everything ("When in doubt, extract") means the store grows with experience while nothing measures usefulness. Context stays bounded by top-k, so precision, not size, erodes: experience 101 is served from a larger, noisier pool than experience 11.

7. **Provenance is shallow.** Nothing separates what the user said, what the agent claimed, and what the agent *read* (a README, a tool's error text, a fetched page). Mem0's prompt explicitly mines shared documents; Supermemory flattens the transcript delta. Any text in the agent's context is a write path into future sessions.

---

## 2. Offline optimization (RELAI)

**What the architecture is good at.** It measures real counterfactuals (the same scenario under old and new agent versions); it can change the agent *program* (add a verifier step, a classifier, a recovery path), which no memory can; it controls regressions against a portfolio before shipping (VCL); it generalizes a failure into a scenario distribution; its output is reviewable. On Terminal-Bench it kept transfer positive where GEPA fell below baseline (72.7% vs 54.5%, baseline 56.8%).

**Limits.**

1. **It needs a replayable world with a reliable judge.** Their own paper: methods "assume that tasks can be executed repeatedly and that reliable evaluators or verifiers are already available", while production feedback is "a single observed agent trajectory, accompanied by incomplete information". The SDK's environment is LLM mocks fabricating tool output from docstrings (`MockTool`, `StatefulMocker`); a fix validated against a wrong mock is validated against fiction. Side-effecting actions (deploys, migrations, refunds) cannot be replayed for real.

2. **Learning latency is a release cycle.** Collect → reconstruct → hundreds of rollouts → PR review → redeploy. "Don't use npm here" takes effect next release, not next call.

3. **One global program.** The output is a single agent version. Workspace-specific facts (this repo's Postgres, this tenant's license rule) either bloat the global harness or are rejected by a regression gate that optimizes the average. There is no per-workspace cell.

4. **The judge is the ceiling.** Scores come from LLM evaluators, rubrics and annotations; optimization pressure goes wherever the judge is weakest (Goodhart). Small paired holdouts (≈ 4 cases per proposal in the SDK, 2 trials per task in the paper) detect large effects only; the rare, expensive failure is invisible.

5. **You must own the agent's code.** For an agent you can't patch (Claude Code, Codex as shipped), structure optimization has no target; only config and context remain — the runtime layer's territory.

6. **Closed core, not reproducible.** Proposer, reviewer and version selection run on `api.relai.ai`; `random_env_generator` is unseeded; traces must leave the environment.

---

## 3. Twice (today)

**What the architecture is good at.** It learns from observed outcomes with provenance, so it almost never learns something false (0.1% false lessons, 0 harm, across every world and against every baseline). It acts at the moment of failure and before the action, with a quarter or less of the context. It detects staleness from evidence. It is deterministic, local and auditable (`twice why`).

**Limits.**

1. **The hypothesis class is one shape.** Everything Twice can learn from experience is "action A, failing with cause S, is fixed by ≤ 3 steps R before A or a ≤ 4-token change to A". Excluded by construction: successes without a prior failure, fixes that edit code, recoveries longer than 3 steps, multi-step procedures, conditional strategies ("for a data migration, snapshot first"), cost preferences between working strategies, and any knowledge that isn't a command. L3 "procedures" exists only in the architecture diagram (AUDIT §2). For a coding agent, most of what an expert learns from 100 sessions is outside this class.

2. **Identity is surface, so there is no generalization.** A lesson is keyed by the exact `action_key` (program + subcommand) and cause detail (`lessons.ts: matcher`, `learn/index.ts: cellsForFailure`). The cause is the general thing; Twice keys on the incidental action. Each surface variant re-pays the full discovery and verification cost, and transfer between workspaces is transfer of a string whose meaning may differ.

3. **Perception is hand-written.** Cause classes and details are regex rules (FEAT_VER 8); anything unrecognized is `unknown` and can't reach tentative. Every new domain needs new rules (the any-agent branch added HTTP statuses, API error codes, MCP argument variants). Coverage on real, unseen failure text is unmeasured.

4. **Statistical verification needs repetition that small workspaces don't produce.** Held-out contrast needs several independent units (6 h apart) of the *same* failure in the *same* cell. The long tail of rare, expensive failures never gets there; the common ones get there slowly (latency 15-25 sessions). The design responded by adding pre-verification channels (tentative hints, probe/record gating, predictive context), which is where the behavior gains now come from: the gate mostly decides what not to say.

5. **No exploration, so it locks in.** Once Twice delivers R₁ and agents follow it, the resulting chains are its own doing and censored; a cheaper R₂ is never discovered (BENCHMARK E8: "Choosing needs exploration, not ranking"). Memory systems lock in the same way.

6. **Irreversible demotion.** A hard degrade (2 followed failures, necessity, no lift) is final and retires after 30 days; the lesson id is timeless, so an environment that reverts cannot bring the old strategy back without `twice forget` (`replay.ts: settle`).

7. **The largest lever is an assumed channel.** Most of the repeat-mistake win comes from pre-action denies (probe, record, declared check). Their compliance (0.95) is a preset; at 0.5 the win shrinks and against real systems it holds only paired. There is one live observation of Twice's effect on a real agent.

8. **Rule accretion fitted to its own benchmark.** LEARNING_MODEL §6-7 carries dozens of special cases, each motivated by a traced seed and kept if the same benchmark improved. On unseen worlds (support/ops v1), the unchanged pipeline tied memory on repeat mistakes and lost one arm; the win there came from operator-declared checks. The system's generalization is unproven, and each new rule makes the next harder to reason about.

9. **It can't change the program, only intercept it.** Twice can deny, rewrite a read-only call, or add a line. It cannot add a step the agent never takes (a completion check, a snapshot before a migration) unless a failure names it. RELAI's Terminal-Bench gains are exactly such structural additions.

10. **Refusing to read language loses knowledge.** The no-LLM stance keeps the pipeline deterministic and injection-proof, but a user's explanation ("tests need Postgres because of the integration suite") and a paraphrased fix are lost or reduced to a template line.

11. **Single-machine experience.** Verification is data-hungry, yet each install sees one user's sessions. The unit that would make verification fast (many agents, many workspaces sharing a stack) is exactly what trust boundaries forbid today (THREAT_MODEL "Out of scope").

---

## 4. Limits shared by all four

1. **Nobody measures learning.** Mem0 and Supermemory report QA recall; RELAI reports pass rate on a small task set; Twice reports behavior in a simulator with a regex agent. No one reports a learning curve over 100+ experiences on held-out tasks, with regression counts (LEARNING_DEFINITION §9).
2. **Long-horizon credit assignment is unsolved.** When a 40-step session succeeds, which step mattered? Twice solves it only for adjacent fail → fix → retry; the memory systems delegate it to an LLM's reading; RELAI to a proposer's reflection over traces.
3. **Model upgrades invalidate experience silently.** A lesson about what one model gets wrong may be unnecessary for its successor. Only Twice measures necessity (untreated trials), and only for its one lesson shape.
4. **Knowledge and behavior are different objects.** What is stored is not what changes behavior; all four systems' behavior gain depends on how and when the knowledge reaches the decision, which none of the memory systems measure.

---

## 5. What is still missing for genuine agent learning

1. **An outcome-grounded experience representation wider than (A, S, R):** episodes as state → action → outcome sequences with cost, including successful ones, edits, and long recoveries, so that strategies (not just fixes) can be compared.
2. **Credit assignment by intervention, not narration:** holdouts, natural experiments across sessions, contrast sets, and — where the world allows — sandboxed replay, to know which step made the difference.
3. **Evidence-bounded abstraction:** from exact memory to a rule over causes, promoted only as far as held-out variants support, with negative controls to stop over-generalization.
4. **Exploration with safety:** occasionally trying the alternative strategy where the downside is bounded, so a better way can be found and a stale one noticed.
5. **Reversible belief with regime memory:** a demoted strategy remembered with the conditions under which it worked, so A → B → A is fast.
6. **Learned attention:** predicting the next action and its risk from the situation (not the prompt's words), and speaking early exactly when the expected cost of a wrong early word is low.
7. **Program-level learning within the runtime:** compiling repeated, verified corrections into standing procedures or checks (skills, pre-action gates, runbooks) — the runtime analog of RELAI's structural edits.
8. **Regression control over the learned set:** every new or promoted item checked against a portfolio of past situations before it acts.
9. **A benchmark that can see all of the above:** LLM-agent tier, held-out worlds, success/variant/reversion/compounding scenarios, measured compliance (LEARNING_DEFINITION).
