# V2 core: verified playbooks

The design for the new learning core, written before any code, per the founder's brief (2026-09-30). The old learner ranks one shape of knowledge ("A failed with S; R fixed it") and has reached 90-97% of what the simulator lets any learner reach (PHASE3_RESEARCH §1). This core changes the unit of learning from a fix to a **procedure**. It measures the procedure against real agents, not against a simulator whose oracle caps the gain.

Contents: §1 where 3-10× can and can't come from · §2 what published work buys · §3 the playbook · §4 compiling · §5 verifying · §6 delivering · §7 the new ideas · §8 what stays, what goes · §9 measurement · §10 build order · §11 how this could fail.

---

## 1. Where 3-10× can come from, and where it can't

An agent's work on a task splits into three parts:

- **task-specific work**: reading the code this bug lives in, writing the patch. Experience helps a little here (it knows where things are), but most of this work can't be skipped.
- **rediscovery**: work whose result is the same for every task in this repo or environment. That covers finding the test runner, getting the env to import, learning that `tests/runtests.py` needs `--settings`, which service must be up, which call order the API accepts. It also covers the dead ends on the way to each of those answers.
- **recovery**: failures and their fixes. The old learner covers this part.

A learner can remove rediscovery and recovery, and only a little of the task-specific work. So the reachable multiple is `1 / (task-specific share)`:

| kind of recurring work | likely task-specific share | reachable multiple |
|---|---|---|
| the same task type again (set up and run the suite; bump a dependency and fix the build; deploy; a multi-call API flow) | 10-30% | **3-10×** |
| a new bug in a known repo (SWE-bench Verified, per-repo sequence) | 50-80% (unmeasured) | **1.2-2×** on the whole task; 3-10× on its rediscovery subgoals |
| a new task in a new environment (most of Terminal-Bench 2.0) | ~90% | ≈1×, except shared environment facts |

So the founder's target is structurally reachable on **recurring task types** and on the **rediscovery subgoals** of new tasks. On a stream of distinct bug fixes it is not reachable by any learner, however clever. It will be reported both ways: whole-task cost, and cost to reach each recurring subgoal (e.g. "first test run that executes the relevant test").

**The first measurement, before building anything:** the *rediscovery share* of baseline Claude Code traces on the realbench sequences. The compiler in §4 computes it: it finds the segments whose compiled form repeats across tasks of one repo. This number plays the role the informed oracle played in the lab: the ceiling, known before the race. If it is 25%, no playbook learner can reach 3× on SWE-bench, and realbench needs a recurring-task track (§9) to measure the thesis at all. I'll flag that to the realbench session as soon as the number exists.

---

## 2. What the published work would and wouldn't buy

| work | its unit and its learning step | would buy here | wouldn't |
|---|---|---|---|
| **ExpeL** (2308.10144) | natural-language *insights* distilled by an LLM comparing failures with successes; ADD/EDIT/UPVOTE/DOWNVOTE; plus retrieval of whole successful trajectories | retrieving the successful trajectory of the same task type is the strongest baseline shape. It shows that the trajectory beats the insight on action-heavy tasks | insights are narrated, not verified. Votes are frequency, which is the failure mode of LIMITS §1.2. There's no minimality: a retrieved trajectory still carries its dead ends |
| **Agent Workflow Memory** (2409.07429) | *workflows*: sub-routines induced from successful trajectories by an LLM, with example values abstracted into variables; online mode induces from self-judged successes | the right granularity: **sub-goal procedures, not whole tasks**, composed per task. Reported fewer steps and +24-51% success on web tasks | induction is an LLM reading the trace, so it can't tell a causal step from an incidental one. "Success" is an LLM judge. Nothing retires a workflow when the site changes |
| **Voyager** (2305.16291) | an *executable* skill library; a skill is stored only after the environment and a self-verifier confirm it | "verified before stored", and **executable form**: a skill runs, it isn't just read | verification is one success. Skills are retrieved by embedding of the task text. There's no cost model, no competing skills, no staleness |
| **ACE / Dynamic Cheatsheet** (2510.04618; EACL 2026) | an itemized *playbook* of bullets kept in context, grown by delta updates with helpful/harmful counters | the delivery form: **always present, compact, itemized**, which is the old learner's latency loss (PHASE3_RESEARCH §2) | counters come from the model's own judgment of what helped. Bullets are advice, not procedures, and cost is not measured |
| **SkillWeaver / program synthesis from traces** (SkillWeaver 2025, SWE-agent ACI tooling, classic PBD: Cypher, SMARTedit) | parameterized programs abstracted from demonstrations; synthesized APIs tested by execution | the idea that a procedure should be **compiled**, not summarized, with parameters and a test | synthesis needs many demonstrations or an LLM proposer. Web-API skills are tested once. Nothing handles an environment that changes |
| **RELAI** continual learning (COMPARISON §3) | offline search over agent programs, gated by portfolio replay | **replay against a portfolio before trusting a change**, the discipline §5 borrows | it needs replayable environments and owning the agent's code. Its latency is a release cycle |
| **Reflexion** (2303.11366) | verbal self-reflection within one task's retries | nothing new; the in-session steer already does this with evidence | - |

**What they all share:** the learned object reaches the agent as text, in context, at task start. **What none of them does:** find which steps of a success *caused* it, test a candidate against recorded outcomes before trusting it, measure what it saved, or notice that it stopped working. Those four gaps are exactly where this core puts its verification.

---

## 3. The playbook

A playbook is the minimal verified way to reach a **goal** in a context. It is keyed by goal, not by task: a SWE-bench task reuses the playbooks for "the relevant test runs", "the package imports" and "the fix is verified" within its own new work.

```
Playbook {
  id                        // deterministic: hash(workspace-scope, goal, steps' normalized form)
  kind                      // 'procedure' | 'recovery' (today's A✗S→R) | 'fact' | 'avoid'
  goal: GoalSig             // the verifying outcome: a call class whose ok result ends the subgoal
                            //   e.g. shell:test-runner ok with ≥1 test executed; mcp:crm/refund ok
  steps: Step[]             // the causal slice (§4), normalized, with parameters as slots
                            //   Step = { actionKey, template, slots, readOnly, safe, produces?, consumes? }
  preconditions: Probe[]    // read-only checks whose answers separated passes from failures (§4.3)
  intent: IntentSig         // what task situations it applies to: goal-bearing first actions,
                            //   prompt tokens (attested user text only), file areas touched
  replaces: CostProfile     // what agents spent reaching this goal without it (calls, tokens, ms, fails)
  cost: CostProfile         // what it costs when followed
  evidence: { units, followedOk, followedFail, heldOut, replay: ReplayResult }
  state                     // tentative → candidate → shadow → verified → active; degraded/retired
  regime: PreconditionFingerprint // the probe answers under which it worked (A→B→A, §5.4)
  scope                     // workspace | stack (transfer by probe, §7.5)
}
```

`kind: 'recovery'` is today's lesson: its goal is "A succeeds", its steps are R then A, and its precondition is "A just failed with S". The existing gate, holdouts and absence rule keep their meaning; they now operate on playbooks. `fact` is a degenerate playbook with one read-only step whose *answer* is the payload (the test command, the service port). `avoid` is a playbook whose one step must *not* be taken first (the known-bad opener).

The rendered form is SKILL.md-compatible:

```markdown
---
name: run-relevant-tests
description: Run a single Django test module in this repo (verified 9/9 sessions, ~3 calls vs ~14)
---
1. `cd tests && python runtests.py {module} --settings=test_sqlite --parallel 1`
Requires: `python -c "import django"` succeeds (checked at session start).
Replaces: finding the runner (avg 11 calls), `pytest` attempts (fail: settings not configured).
```

---

## 4. Compiling a playbook from trajectories

### 4.1 Goals and episodes

A **goal event** is an observed outcome that ends a subgoal: a test-runner call that executed tests and passed, a build that exited 0, an API call accepted, a user acknowledgement (attested). Goal kinds are recognized by the same deterministic feature layer as today (`toolClass`, `actionKey`, `testFailed`, exit codes); a new goal kind is a rule in one table. It is not learned text. The **episode** for a goal is the stretch of the session from the previous goal event (or the session start) to this one.

### 4.2 Backward causal slice (the core compiler)

Within an episode, a step is *causal* if the goal depends on it. Dependency comes from **dataflow**, which the ledger already digests (`textTokens` for outputs, `inputTokens`, `writes`, `runs`):

- **flow**: a later step's input contains a token that first appeared in this step's output (the path a `find` printed, the port a `docker ps` showed, a flag from `--help`);
- **effect**: this step wrote, installed or started something a later step used (a file in `writes` that a later step reads or runs; an install whose package a later import error stops naming; a service whose port a later refusal stops naming);
- **repair**: this step was the R of a fail→fix→pass chain the old learner already detects.

The slice starts at the goal call and walks these edges backwards. Every step that isn't reached is a **dead end**: an exploration whose output nothing used, a failed attempt later superseded, a re-read. This is program slicing applied to agent traces. It needs **one** successful trace, not several, so a candidate exists from the first success.

The slice over-approximates (a token match can be coincidental) and under-approximates (knowledge the model carried in its head, like "Django uses runtests.py", leaves no edge). Both are corrected by evidence (4.3, §5). The slice is only the hypothesis.

### 4.3 Minimality and preconditions from later runs

Across episodes that reach the same goal in the same workspace:

- **skippable steps**: a slice step absent from ≥ 2 later successful episodes of the same goal is dropped (natural ablation). A step present in every success and whose absence co-occurs with the goal failing is **necessary**, and it gains weight.
- **parameters**: tokens that vary across episodes' versions of a step (the test module, the ticket id) become slots. Tokens that never vary stay literal. This is anti-unification over normalized commands. It is deterministic and needs no LLM.
- **preconditions**: the read-only observations (probe answers, learned-check fields, env snapshot) that separate episodes where the steps reached the goal from ones where the same steps failed. This is P3-13's learned-checks contrast, reused.

An LLM may *name* a playbook and write its one-line description. That text is taped and advisory. It never adds, removes or changes a step.

### 4.4 Replaces: the cost baseline

For each goal, the cost of reaching it in episodes where no playbook was delivered (untreated units): calls, tokens, wall time, failures. That is what the playbook claims to save, and the number the agent is shown.

---

## 5. Verifying

### 5.1 Counterfactual replay against the ledger (before any delivery)

Before a candidate is shown to any agent, it is replayed against every recorded episode in its scope whose intent matched:

- **contradiction**: in a past episode whose preconditions matched, one of the playbook's steps (same normalized form) was run and failed, and no preconditions explain it. Any contradiction blocks promotion.
- **support**: episodes whose successful path contains the playbook's steps as a subsequence and reached the goal. These are independent confirmations the slice didn't come from.
- **counterfactual savings**: for each supporting episode, the cost of its dead ends, which is what the playbook would have saved had it been delivered.
- **regression portfolio**: the replay also runs every *active* playbook that would be displaced (same goal, same intent) and checks that the candidate doesn't lose any episode the incumbent won.

The ledger is deterministic, so this is cheap: pure computation over L1, the same way `twice why` reads evidence. Nothing is executed. Where the environment is sandboxable (the realbench containers), §7.2 goes further and executes.

### 5.2 Outcomes over independent sessions (after delivery)

This is the old gate, reused on the playbook as the unit: independent units (≥ 6 h apart or separate sessions), followed-and-reached vs followed-and-failed, a fixed holdout of untreated sessions for necessity, and censoring of Twice's own interventions. A playbook becomes **verified** when followed runs reach the goal at least as often as untreated runs *and* cost less, with the paired interval clear of zero. Cost is a verified property, not a claim.

### 5.3 Safety

Unchanged and non-negotiable. A step that's unsafe, check-skipping or destructive is never compiled into a playbook (`isUnsafeCommand`, `SKIPS_CHECK`). Only `user-said` (attested) and `observed-outcome` evidence creates a playbook. Text the agent read can create dataflow *edges* (that's how a path found by `find` enters a step) but never a step or a claim. Rewrite, deny and proactive steer still require `twice approve`.

### 5.4 Change, retirement and A → B → A

A playbook records the precondition fingerprint (§3 `regime`) under which it worked. When followed runs start failing:

- if the fingerprint changed (a probe answers differently), the playbook goes **dormant under that regime**, not degraded. Another playbook (B) can become active for the new fingerprint. When the probes answer the old way again, A is active again **in the same session**, with no relearning. This is the reversal the old learner fails by construction (R1: 1.64 vs memory 0.77).
- if the fingerprint didn't change, it's a real degrade, as today.

P3-10 was dropped because the lab had no reverting conditions with a visible fingerprint. Here the fingerprint is part of the playbook, and realbench's chronological repo sequences do revert (a dependency pinned, unpinned, pinned).

---

## 6. Delivering

1. **Session start (index):** a budgeted index of the workspace's *active* playbooks, one line each, most recently verified first, "showing k of m" (ACE/DC form, capped ~300 characters). This addresses latency: help from the next session.
2. **Intent match (body):** when the first attested prompt or the first goal-bearing action matches a playbook's intent, the full SKILL.md body goes in, once per session. For Claude Code, the playbook is also written as a real skill under the project's `.claude/skills/twice-*` only when the user opts in (`twice install --skills`), since that directory is the user's.
3. **Before the first exploratory call (short-circuit, §7.3):** the answer the agent is about to explore for.
4. **After a failure it fixes (recovery):** as today.
5. **Hook-level compilation (§7.4):** a deny of a known-bad opener, or a pre-filled command; both gated by approval.

Every delivery is recorded with the playbook id and is censored as evidence for itself, as today. "Remove the playbook and the cost comes back" is a test on every delivery channel (§9).

---

## 7. The ideas nobody ships

Each idea below is falsifiable. Each is dropped if its measurement doesn't move (the P3 discipline).

### 7.1 Backward causal slicing of agent traces (§4.2)

Every published learner either keeps the whole trajectory (ExpeL, AWM's examples) or asks an LLM to summarize it (AWM, ACE, DC). Nobody computes **which steps the success depended on** from the dataflow of the trace itself. This matters for the target directly. The saving *is* the dead ends, so a learner that can't tell dead ends from causal steps can't produce the 3-10× procedure. It hands back the 15-call exploration with a nicer header. **Test:** on realbench baseline traces, the slice's length vs the trace's length, and whether agents following the sliced playbook reach the goal as often as agents following the full trajectory (the ExpeL-style arm), at lower cost.

### 7.2 Counterfactual replay, then sandboxed re-execution (§5.1)

RELAI replays whole agents offline against LLM-mocked tools. Memory systems never test anything. Here the candidate is replayed against **recorded outcomes** before it's trusted (contradiction, support, displaced incumbents). Where the environment is a container (realbench, CI), it is then **executed once** against a snapshot of a past task's environment: the playbook's steps run in the sandbox, and the goal detector judges. That gives a verified playbook after one real success plus one replay, instead of after six independent sessions. This is the only route to low latency without trading away precision. **Test:** learning latency (occurrences to first delivery) and false-playbook rate, with vs without replay.

### 7.3 The exploration short-circuit

At PreToolUse, when the agent issues an exploratory, read-only call (`ls`, `find`, `cat package.json`, `grep -r "def test"`, `--help`) whose purpose a verified playbook or fact already answers, Twice doesn't deny it. It lets the call run and adds the answer beside the result: "[twice] this repo's tests: `cd tests && python runtests.py <module>` (verified 9/9)". The agent's exploration is cut off at its first step by the answer it was looking for. It isn't blocked, so a wrong match costs nothing. Nobody does this, because nobody else sits at the tool call. Twice's hooks do. **Test:** calls between the first exploratory call and the goal, with and without the short-circuit (same playbooks, delivery channel ablated).

### 7.4 Compiling a verified playbook into the hook

Two forms, both requiring `twice approve`:

- **known-bad opener → deny with the replacement**: the agent's first attempt at the goal (e.g. `pytest tests/`) has failed in every untreated episode and the playbook's first step has always worked. Deny it at PreToolUse, naming the step. Today's deny channel measured 0.95 compliance in the lab, and on the LLM tier it was the largest lever.
- **pre-fill**: `updatedInput` rewrites the agent's goal call into the playbook's form (add `--settings=test_sqlite`), only for read-only or test-runner calls and only when the rewrite is a strict superset of the agent's intent (the same slots filled).

This is the runtime analog of RELAI's structural edit: the program changes at the call site without touching the agent's code. **Test:** failures and calls on the goal subgoal, deny/pre-fill vs line only.

### 7.5 Transfer by probe

Cross-workspace transfer is unsafe when it moves claims ("`pnpm test` needs Postgres") into a place where they may be false. Here it moves **candidates**, and the receiving workspace verifies them locally by running their precondition probes (read-only, cheap). A playbook from repo X is offered in repo Y only if Y's stack fingerprint matches (lockfile/manifest digest classes) and every precondition probe answers as it did in X. The knowledge is remote; the verification is local. The playbook then starts at `candidate` in Y's cell, never higher, and earns its state from Y's outcomes. **Test:** first-occurrence cost in a new repo of a known stack (realbench's cross-repo order), and negative transfer on a different-stack control.

### 7.6 Facts that carry their own test

A verified environment fact ("tests need Redis on :6379", "the entry point is `src/cli.ts`") is stored with the read-only probe that re-checks it, learned from the episodes where it was discovered. At session start, stale facts are found by running the probe, not by waiting for a failure. **Test:** stale deliveries after a planted change.

### 7.7 Uncertainty between competing playbooks

Two verified playbooks for one goal with overlapping cost intervals: Thompson sampling over their cost posteriors, restricted to safe alternatives, with the untreated arm kept as the holdout. This is how B is found to be cheaper than A once A is in use; LIMITS §3.5 is the lock-in it breaks. It's lower priority, since E8 found little to choose between in the lab. Real repos may differ.

---

## 8. What stays, what goes

**Stays:** the ledger and its event contract (`src/events.ts`), provenance and attestation, tamper detection, adapters/hooks/proxy/SDK, governance (`teach`, `approve`, `forget`, `off`), the safety classes, determinism, holdouts and censoring, `twice why`.

**Replaced:** `src/learn` becomes the playbook compiler (goals, episodes, slice, anti-unification, preconditions), the replay verifier and the playbook state machine. The existing lesson gate is kept as the verifier for `kind: 'recovery'` during migration, then folded in. `src/learn/strategy.ts` (P3-11) is a special case of a procedure with one step, and it is subsumed. `src/intervene` gains the index, intent match, short-circuit and compiled-hook channels; `decide()` stays the one decision point.

**Migration rule:** the new core runs behind a flag (`--core v2`) beside today's arm until it wins on the scoreboard. The old arm stays the default until then. THREAT_MODEL tests run against both.

---

## 9. Measurement

**Scoreboard (authoritative): realbench** (`claude/twice-realbench`): SWE-bench Verified per-repo chronological sequences and Terminal-Bench 2.0 in continual mode (RELAI protocol), with real Claude Code headless and arms none / mem0 / Supermemory / Twice-v1 / Twice-v2. Iterate with Sonnet 5.5; headline with Opus 5.5.

The metrics, all as learning curves by occurrence k of the task type or repo:
- tool calls, tokens and wall time per successful task, and per successful **subgoal** (§1);
- success rate (must not drop);
- false or harmful advice (must be 0);
- the rediscovery share of the none arm's traces (the ceiling);
- ablations: the same run with each playbook removed (cost must come back), and with each delivery channel off.

**What I'll ask realbench for** (or build there if they agree): a **recurring task-type track**. That means the same kind of task repeated with fresh parameters in one environment, for example: set up and run a repo's suite on a new commit; bump a dependency and get CI green; a multi-call API workflow with a changed record. Without it, the thesis is measured only where §1 says it can reach 1.2-2×.

**Development harness (until realbench runs): minirepos.** A handful of small, real git repos with real quirks, built on purpose to need rediscovery: a non-standard test runner, a required env var, a service stub that must be started, a build step before tests, a pinned tool version. Each gets 10-20 task prompts of recurring types, run by **real Claude Code headless** (`claude -p`, Sonnet) with Twice's hooks installed into scratch `CLAUDE_CONFIG_DIR`/`TWICE_HOME`. Tapes aren't possible for a full agent run, so this is used for development only and never for the headline. The lab (studio strategy families, the LLM tier) stays as a regression suite for the safety bars. It is not used to claim a multiple, because its cost model can't produce one (PHASE3_RESEARCH §1).

---

## 10. Build order

Each step is committed with tests (`pnpm check` green) before the next.

1. **Goals and episodes** (`src/learn/goals.ts`): goal detection over L1 and episode segmentation. Synthetic transcripts.
2. **Slice + anti-unification** (`src/learn/compile.ts`): the causal slice, skippable steps and parameter slots. Tests: dead ends dropped; a coincidental token doesn't pull a step in; two episodes with different modules yield one slot.
3. **Replay verifier** (`src/learn/replay-pb.ts`): contradiction, support, savings, displaced incumbents.
4. **Playbook store in knowledge + `twice why <playbook>`**.
5. **Delivery**: index at session start, body at intent match (hook + SDK + proxy brief).
6. **Minirepos harness + first real runs** (Sonnet): none vs Twice-v1 vs Twice-v2, per-subgoal cost curves.
7. **Short-circuit and compiled hook** (§7.3-7.4), each measured as a separate ablation.
8. **Rediscovery share on realbench traces**, as soon as that branch produces traces. Then run there.
9. **Regimes (A→B→A), transfer by probe, self-testing facts, competing playbooks**, in the order the scoreboard says matters.

---

## 11. How this could fail

- **Rediscovery is a small share on the scoreboard's tasks.** Then no playbook learner can reach 3× there. The answer is to measure it first (§1) and to say so, not to tune.
- **Frontier models already know the procedures.** Opus may find `runtests.py` in two calls. Then the playbook saves little on famous repos, and the gain lives in private repos and quirky environments. That is the real market, but the public benchmark would understate it. The minirepos show the difference.
- **Dataflow edges are too sparse.** If the model uses knowledge it carries in its head, the slice misses steps. The fallback is anti-unification over successful episodes alone (AWM without the LLM), which needs 2+ successes instead of 1.
- **Context cost.** A body per intent match can cost more tokens than it saves on short tasks. The index is capped, and bodies are measured by net tokens per successful task, not by calls.
- **Precision.** A wrong playbook sends the agent down a dead path with Twice's authority behind it. Replay contradiction, holdouts, and "never above candidate" for transferred playbooks are the guards. False advice is reported on every run, and any non-zero value blocks a headline.

## Sources

ExpeL https://arxiv.org/abs/2308.10144 · Agent Workflow Memory https://arxiv.org/abs/2409.07429 · Voyager https://arxiv.org/abs/2305.16291 · ACE https://arxiv.org/abs/2510.04618 · Dynamic Cheatsheet https://aclanthology.org/2026.eacl-long.333/ · Reflexion https://arxiv.org/abs/2303.11366 · RELAI: docs/research/COMPARISON.md · program slicing: Weiser, "Program Slicing", ICSE 1981 · anti-unification: Plotkin 1970, Reynolds 1970 · programming by demonstration: Cypher (ed.), *Watch What I Do*, MIT Press 1993.

## 12. What building it taught (2026-10-01)

Numbers are in docs/BENCHMARK.md, "The v2 core". The design held. The places it was wrong were all about real agents:
- **The unit is a part of a shell call, not a call.** Real agents chain exploration and the run in one Bash call. §4's slice now works on parts, and a runner's outcome comes from its summary.
- **Minimality and completeness need evidence both ways (§7.1).** A shorter playbook is evidenced only by sessions that skipped the longer one's extra steps. A pass is evidence only for a playbook that covers its own slice. Without this, real runs produced incomplete "verified" lines.
- **A careful agent verifies advice before acting on it.** Context lines remove dead ends but not the reading, so text delivery tops out near 1.3-1.4× on tasks a frontier model already solves in about 5 calls. The levers that don't depend on trust are what §7.3-7.4 already propose:
  - acting at the call (validate, a pre-filled command);
  - answering an exploration with the fact it was looking for, observed live.

  These are the next things to measure.
- **The ceiling of §1 is real.** Sonnet 5.5 needs 3-5 calls on SWE-bench django and about 5 here, so 3-10× is only available on longer, rediscovery-heavy work. That is realbench's R1 track on real repos (scikit-learn's build, django's runner), and Terminal-Bench 4.0's operations tasks.
