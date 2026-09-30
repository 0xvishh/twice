# Industry benchmarks: where Twice should be measured

Twice's own Learning Lab (BENCHMARK.md) is behavioral but self-built and self-scored. This document covers the benchmarks the industry accepts: the memory benchmarks Supermemory and Mem0 advertise, and the agent benchmarks that experience-learning papers use. For each: what it measures, where data and scoring live, the protocol, what vendors report, and how Twice would be run fairly. Section 3 recommends which to run first, with exact protocols.

Every claim was checked against the benchmark's own repo or paper on 2026-09-30. Repos pinned where cloned:

| repo | commit |
|---|---|
| `xiaowu0162/LongMemEval` | `9e0b455f4ef0e2ab8f2e582289761153549043fc` |
| `snap-research/locomo` | `3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376` |
| `SalesforceAIResearch/ConvoMem` | `624f582ecf0d336ae1d4539d19186089800774b1` |
| `mem0ai/mem0` / `mem0ai/memory-benchmarks` | `94c3fe9f` / `4b61c5d3` |
| `supermemoryai/supermemory` / `supermemoryai/memorybench` | `ce4facf6` / `94e2af54` |

Agent benchmarks were verified from their READMEs and arXiv papers (ids given inline). Figures marked "~" were read off a paper's figure and are approximate.

---

## 1. Memory benchmarks: LongMemEval, LoCoMo, ConvoMem

### 1.1 What each measures

**LongMemEval** (Wu et al., ICLR 2025, [arXiv 2410.10813](https://arxiv.org/abs/2410.10813); MIT; data `xiaowu0162/longmemeval-cleaned` on HF, the cleaned 2025-09 release).
- **Questions:** 500, testing five abilities (information extraction, multi-session reasoning, temporal reasoning, knowledge updates, abstention; README l.18-26).
- **Type labels:** six `question_type` values: single-session-user/-assistant/-preference, temporal-reasoning, knowledge-update, multi-session. The 30 abstention questions are marked by an `_abs` id suffix, not a type of their own.
- **Sizes:** `longmemeval_s` ≈ 115k tokens and ≈ 40 sessions per question; `_m` ≈ 500 sessions; `oracle` = evidence sessions only.
- **Official QA scoring** (`src/evaluation/evaluate_qa.py`):
  - judge `gpt-4o-2024-08-06` with task-specific prompts (`get_anscheck_prompt`), reported as judged accuracy;
  - the reader model is not fixed by the protocol.
- **Official "Recall@k"** (`src/retrieval/eval_utils.py`, `run_retrieval.py`):
  - **retrieval** recall of the gold evidence (`answer_session_ids`, or turns with `has_answer`): `recall_any@k`, `recall_all@k`, `ndcg_any@k` for k ∈ {1, 3, 5, 10, 30, 50};
  - abstention questions are skipped.

**LoCoMo** (Maharana et al., ACL 2024, [arXiv 2402.17753](https://arxiv.org/abs/2402.17753); **CC BY-NC 4.0**).
- **Data:** 10 two-speaker conversations (≈ 19-32 sessions each), 1,986 QA items.
- **Categories:** 1 multi-hop 282, 2 temporal 321, 3 open-domain 96, 4 single-hop 841, 5 adversarial 446, of which 444 have no `answer` field, only `adversarial_answer`. The category names come from `memory-benchmarks/benchmarks/locomo/prompts.py`; the LoCoMo README doesn't document them.
- **Official scoring** (`task_eval/evaluation.py`):
  - token F1; category 1 uses a multi-answer F1;
  - category 5 is correct if the output says "no information available" or "not mentioned".
- **The "J" LLM-judge score** over categories 1-4 comes from the Mem0 paper, not from LoCoMo.
- **License caveat:** non-commercial, so no derived data can ship in a product.

**ConvoMem** (Pakhomov, Nijkamp, Xiong, Salesforce, [arXiv 2511.10523](https://arxiv.org/abs/2511.10523), "Why Your First 150 Conversations Don't Need RAG"; code Apache-2.0 at `SalesforceAIResearch/ConvoMem`, data `Salesforce/ConvoMem` on HF).
- **Data:** 75,336 QA pairs in six categories: user facts 16,733, assistant facts 12,745, changing facts 18,323, abstention 14,910, preferences 5,079, implicit connections 7,546.
- **Evidence:** 40% single-message, 60% spread over 2-6 messages. Items pass answerability and necessity filters.
- **Scoring:** judged accuracy by context size, default judge gemini-2.5-flash (`evaluation/MultithreadedEvaluator.scala`).
- **Headline:** full context scores 70-82% while **Mem0 scores 30-45%** on histories under 150 interactions (abstract), an independent result against RAG memory at small scale.
- **Link note:** the `github.com/Salesforce/ConvoMem` link in Supermemory's README does not resolve.

### 1.2 What vendors report, and how

**Every published Mem0 and Supermemory number is self-reported, from the vendor's own harness, with non-official scoring. No independent leaderboard exists** for any of the three benchmarks: none of the benchmark repos keeps one, and the two cross-provider harnesses are vendor-built.

**Mem0.**
- **2025 paper** ([arXiv 2504.19413](https://arxiv.org/abs/2504.19413)): LoCoMo J over categories 1-4, gpt-4o-mini, mean ± SD of 10 judge runs. Full context 72.90, Mem0g 68.44, Mem0 66.88, Zep (run by Mem0) 65.99, best RAG 60.53. **Full context beat every memory system.**
- **2026 "v3" numbers disagree across its own docs:**
  - `docs/migration/oss-v2-to-v3.mdx` l.23 says LoCoMo 71.4 → 91.6 and LongMemEval 67.8 → 93.4;
  - `README.md` and `docs/core-concepts/memory-evaluation.mdx` say 92.5 / 94.4, qualified as "Mem0's managed platform, which includes proprietary optimizations not available in the open-source SDK".
- **Harness** (`mem0ai/memory-benchmarks`):
  - answerer gpt-4o, judge gpt-4o, **top-k 200** (≈ 7k tokens per query);
  - LoCoMo judge template (`benchmarks/locomo/prompts.py` l.215-240) accepts one correct item of a list, dates within 14 days, durations within 50%, same-valence emotions, and "same referent" even with a wrong description;
  - the judge sees gold evidence text (`run.py` l.451-472);
  - LongMemEval uses its own prompts instead of the official `evaluate_qa.py`.
  - Its own README: "Benchmark scores are not absolute numbers."

**Supermemory.**
- **README (l.32-39):** "#1 on LongMemEval, LoCoMo, and ConvoMem"; "95% Recall@15 while adding only ~720 tokens … 99.4% context reduction"; "~50ms" profiles.
  - I found no report behind Recall@15 or the 720 tokens, and the README doesn't say whether "recall" is official evidence recall or LLM-judged relevance.
  - The ~50 ms profile latency is a hosted-service claim with no published measurement setup.
- **Research page** ([supermemory.ai/research/longmembench](https://supermemory.ai/research/longmembench/), May 2026): "97% Overall Recall@20 with aggregation" on LongMemEval_S, gpt-4o judge "with the benchmark's question-specific prompts". It is tabled next to Zep 71.2% and full-context 60.2%, which are **QA accuracies**. The same table gives Supermemory itself **84.6% (gpt-5) and 85.2% (gemini-3-pro)** accuracy, so the headline row mixes a retrieval metric with accuracy.
- **LoCoMo and ConvoMem:** "#1" with **no numbers or settings published**.
- **Harness** (`memorybench`):
  - search hardcodes `limit: 10, threshold: 0.3` (`src/orchestrator/phases/search.ts` l.57-61);
  - retrieval quality is scored by an **LLM relevance judge** (`phases/retrieval-eval.ts`), not by official evidence recall;
  - failed questions are excluded from accuracy.

**Disputes, as verified.**
- **Zep vs Mem0:** Zep ("Lies, Damn Lies, & Statistics", blog.getzep.com, May 2025) says Mem0 misconfigured Zep: both speakers were sent as user, timestamps went into the text, searches ran sequentially. Zep reports 75.14 ± 0.17 J for itself; the post carries a correction footnote on how that score was first computed.
- **Letta:** ("Is a Filesystem All You Need?", Aug 2025) gpt-4o-mini with plain file tools scored 74.0% on LoCoMo, above most memory products, and Letta concludes "current memory benchmarks may not be very meaningful".
- **ConvoMem's paper** independently finds full context far ahead of Mem0 at small scale.

**What follows.** Numbers from these harnesses are not comparable to each other or to the official protocols. A claim becomes comparable only when all of these are fixed and reported:
- the dataset variant;
- the official scorer (LongMemEval `evaluate_qa.py` with `gpt-4o-2024-08-06`; LoCoMo F1, with J beside it and category 5 stated);
- the reader model;
- the retrieval budget in tokens;
- the full-context baseline with the same reader.

### 1.3 Can Twice answer these today? No, and it shouldn't pretend to

These benchmarks ask *what was said*: "What did I say my sister's job was?", "Which restaurant did I mention after the move?". Twice's stores hold something else:

- **lessons:** action, cause, fix;
- **policies:** attested instructions, regex-extracted ("from now on", "always", "use X not Y");
- **facts:** only statements matching a few patterns ("our X is Y", "X moved to Y"), scoped to a workspace (`src/learn/conversation.ts: extract`).

Questions are rejected before extraction, assistant turns are never a source, and nothing keeps the conversation text in a retrievable, time-stamped form. The ledger has the raw turns, but `twice mcp recall` searches FTS over policies and facts, not over sessions.

Run as-is, Twice would score near zero on LongMemEval and LoCoMo QA, and a bit higher on the knowledge-update and preference slices where an explicit statement matches its patterns. That is the expected result for an outcome-learning system, not a finding about it, so **these numbers should not be published as "Twice on LongMemEval"**.

### 1.4 What a declarative-recall component would need to compete

If Twice adds recall (the thing memory systems do), it should be a separate component and measured on the official protocols:

1. **Store.** Every session turn kept verbatim in the ledger (already true), plus a session-date index, both roles, and speaker identity (LoCoMo's two speakers, which is Zep's complaint about Mem0's harness).
2. **Retrieval.** BM25 over turns and sessions (FTS5 exists), an optional embedding scorer behind the existing interface (ARCHITECTURE "No embeddings in the core… accepts a semantic scorer"), and a session-then-turn two-stage ranker. Measured by **official** `recall_all@k` and nDCG.
3. **Time.** Bi-temporal handling (event time vs record time; ARCHITECTURE's L2 already specifies `validFrom/validTo`), relative-date resolution against session dates, and supersession for knowledge updates (the `superseded_by` machinery exists for facts).
4. **Abstention.** Return nothing below a relevance floor, as Twice's prompt retrieval already does, so the reader can say "not mentioned".
5. **Provenance kept.** Recalled text is *read content* when it comes from the assistant or a document. It may inform an answer, but it never becomes a lesson or policy (THREAT_MODEL): recall must not open a write path into behavior.

**Fair run.**
- Same reader for every system (`gpt-4o-2024-08-06`, or a stated alternative), the official judge and prompts, `longmemeval_s_cleaned`.
- A fixed retrieved-context budget reported in tokens (e.g. ≤ 1k and ≤ 4k), with the full-context baseline on the same reader.
- Mem0 OSS and Supermemory run through the *same* script at the same budget, not their vendor harnesses.
- LoCoMo: F1 and J, with category 5 reported separately. Research use only (CC BY-NC).
- ConvoMem: its own evaluator and judge.

This is a hygiene benchmark for a recall component, not evidence of learning. The north-star question is about behavior (LEARNING_DEFINITION), and none of these three measures behavior.

---

## 2. Agent-learning benchmarks

### 2.1 The candidates

**τ-bench / τ²-bench** (Sierra; [arXiv 2406.12045](https://arxiv.org/abs/2406.12045), [arXiv 2506.07982](https://arxiv.org/abs/2506.07982); MIT; `sierra-research/tau-bench`, `sierra-research/tau2-bench`).
- **What it measures:** tool-agent-user conversations under a domain policy, with an LLM user simulator; grading compares the final database state with the goal state.
- **Tasks:** airline 50, retail 115, telecom 114 (τ²; telecom is *dual control*: the user also operates tools).
- **pass^k** = E_task[C(c,k)/C(n,k)]: the probability that all k trials succeed, a reliability metric.
- **User simulator:** gpt-4-0613 in τ; gpt-4.1-2025-04-14 at temperature 0 with 4 trials per task in τ².
- **Published results:** GPT-4o retail pass^1 61.2%, airline 35.2%, retail pass^8 < 25% (τ paper); GPT-4.1 pass^1 ≈ 56% airline, 74% retail, 34% telecom (τ² paper).
- **Cost:** ≈ $0.61 per retail task-trial with GPT-4o as agent and GPT-4 as user (≈ $200 per retail trial, τ paper).
- **Fit:** strong. Tasks in a domain share one policy and one API, so they form families; the grader is deterministic; repeated trials are native. Policy and API failures are exactly what Twice's SDK/proxy observes.

**Terminal-Bench 2.0** ([arXiv 2601.11868](https://arxiv.org/abs/2601.11868); Apache-2.0; `laude-institute/terminal-bench-2`, Harbor harness `harbor run --dataset terminal-bench@2.0`).
- **What it measures:** 89 Docker tasks with human-written verifiers; frontier agents score below 65%.
- **Fit:** deterministic grading, but heterogeneous tasks with few families, so transfer is mostly general terminal skill. Costly: heavy containers, timeouts up to 2 h.
- **The one published continual protocol on it is RELAI's** ([arXiv 2607.14004](https://arxiv.org/abs/2607.14004)):
  - phases: 12 tasks, then 10 more;
  - budget: 200 optimizer rollouts per phase, GPT-5.5 backbone, 2 trials per task;
  - metric: **lifelong average** = mean of phase-1 score, transfer score on the expanded set before re-optimizing, and post-phase-2 score;
  - results: VCL 76.4, GEPA 66.0, Meta Harness 64.6, baseline 58.7; the authors conclude gains "compounded only when regression control was built into the optimization loop".
  - Its artifacts repo's license could not be confirmed.

**SWE-bench** (MIT; `SWE-bench/SWE-bench`).
- **Sizes:** Full 2,294, Lite 300, Verified 500 (12 Python repos, django-heavy).
- **Grading and infra:** FAIL_TO_PASS / PASS_TO_PASS tests; local runs need ≈ 120 GB of disk (Modal and sb-cli for cloud).
- **Continual variant:** SWE-Bench-CL ([arXiv 2507.00014](https://arxiv.org/abs/2507.00014), CC BY 4.0) reorders 273 Verified tasks into 8 chronological per-repo sequences and defines forgetting, backward transfer and area under the learning curve, but **reports no results** ("evaluation is ongoing"): a protocol, not a baseline.
- **Published learning result:** ReasoningBank reports Verified 34.2 → 38.8 (Gemini-2.5-flash) and 54.0 → 57.4 (pro) with its memory.
- **Fit:** realistic for coding agents, where repo sequences form families, but expensive, and most fixes are code edits: the kind Twice can't learn today (AUDIT §2).

**AppWorld** ([arXiv 2407.18901](https://arxiv.org/abs/2407.18901), ACL 2024; `StonyBrookNLP/appworld`; Apache-2.0).
- **Environment:** 9 apps and 457 APIs.
- **Tasks:** **250 scenarios × 3 tasks**: train 105, dev 60, test_normal 168, test_challenge 417 (unseen apps).
- **Metrics:** TGC (task goal completion) and **SGC** (all 3 tasks of a scenario pass: consistency over related tasks); deterministic state tests including collateral damage.
- **Infra:** runs locally in Python, Docker optional.
- **Published results:** GPT-4o 48.8 TGC / 32.1 SGC on test_normal.
- **Data protection:** encrypted bundles, a canary string, and a README request to redistribute only encrypted. These are README requests, not LICENSE clauses, but they must be honored.
- **Continual use:** ACE ([arXiv 2510.04618](https://arxiv.org/abs/2510.04618)) runs it *offline* (learn on train, test) and *online* (sequential over test, with or without labels).
- **Fit:** the best of the set: cheap, deterministic, with built-in related-task structure, a train split, and a transfer split.

**ALFWorld** (MIT; its Fast Downward dependency is GPL-3.0). 134 unseen eval tasks in 6 types. Cheap and used by Reflexion and ExpeL, but saturated (Evo-Memory reports 0.92 success with Claude 3.7).

**WebArena / WebArena-Verified** (Apache-2.0).
- **Data:** 812 template-generated tasks on self-hosted sites.
- **WebArena-Verified** (ServiceNow, NeurIPS 2025): audits every task, makes evaluators deterministic, and adds a 258-task hard subset.
- **Used by:** AWM ([arXiv 2409.07429](https://arxiv.org/abs/2409.07429): SR 35.5 vs 23.5) and ReasoningBank ([arXiv 2509.25140](https://arxiv.org/abs/2509.25140): 684 tasks without the map site, 40.5 → 48.8 with Gemini-2.5-flash).
- **Infra:** Docker; state must be reset between tasks, which matters for continual runs.

### 2.2 How experience-learning papers evaluate

| pattern | papers | what carries over | weakness |
|---|---|---|---|
| same-task retries | Reflexion ([2303.11366](https://arxiv.org/abs/2303.11366)): ALFWorld 130/134 | reflections on one task | no transfer |
| train/eval split, offline learning | ExpeL ([2308.10144](https://arxiv.org/abs/2308.10144): fold split, ~ALFWorld 40 → 59), AWM offline, ACE offline, Agent KB ([2507.06229](https://arxiv.org/abs/2507.06229)) | insights, workflows, playbooks, KB | no learning curve |
| one streaming pass over the test set, self-judged labels | AWM online, ReasoningBank, Dynamic Cheatsheet ([2504.07952](https://arxiv.org/abs/2504.07952)), ACE online | strategies from successes and failures | order-sensitive; LLM-judge labels inject noise; seeds rarely stated |
| task streams across orderings | Evo-Memory ([2511.20857](https://arxiv.org/abs/2511.20857)) | 10+ memory modules compared | only paper reporting robustness across orderings |
| phased, with transfer and regression measured | RELAI TB2 ([2607.14004](https://arxiv.org/abs/2607.14004)); SWE-Bench-CL (proposed) | agent versions | small n (2 trials) |

Two independent results support Twice's precision-first stance:
- Continual Learning Bench ([arXiv 2606.05661](https://arxiv.org/abs/2606.05661)) finds naive in-context learning outperforms dedicated memory managers.
- ReasoningBank's own tables show AWM *below* no memory with Claude-3.7 (40.8 vs 41.7).

Few papers report pass^k or variance for memory systems, and almost none measure forgetting.

---

## 3. Recommendation: what Phases 2 and 4 should run first

Run **τ²-bench first, AppWorld second, and the RELAI protocol on Terminal-Bench 2.0 third**. Add LongMemEval_S only once a recall component exists (§1.4), and never as a learning claim.

- **τ²-bench** is where Twice's current mechanism applies without new learning machinery: policy and API errors observed at the call path. It gives a comparable, reliability-focused published metric (pass^k).
- **AppWorld** has the richest related-task structure (scenarios, SGC, unseen-app transfer) and a published online-learning baseline (ACE).
- **The RELAI protocol on Terminal-Bench 2.0** is the one place a directly comparable continual-learning number from a competitor exists.
- **SWE-bench** waits for segment and strategy learning (HYPOTHESES H4); run now, it would mostly measure what Twice cannot learn yet.

### 3.1 Common rules (all three)

- **Arms:** no memory; mem0 OSS (current release, stated LLM and `custom_instructions`); Supermemory (hosted, stated settings); a text-memory-with-situational-delivery arm (HYPOTHESES H0); Twice. All arms get the same agent model, harness, tools, temperature, attempt budget, and injected-context cap (tokens per turn and per episode, reported).
- **What carries over between episodes:** only each arm's own store, built from the same event stream: the user's words and every tool call with its result. No arm sees ground-truth labels unless the protocol says so. Grader outputs are **not** fed to any arm in the "no-label" condition; the benchmark's pass/fail is fed to all arms in the "label" condition. Report both conditions.
- **Order:** 5 random task orders per run (seeded, published), the same orders for every arm; report the mean and the spread across orders, as Evo-Memory does.
- **Metrics:**
  - the benchmark's own headline, computed by its own scorer;
  - a **learning curve**: success in windows of the stream;
  - **frozen-snapshot evaluation**: the held-out set run against each arm's store at checkpoints 0, 25%, 50%, 100% of the stream, with learning off (answers "experience 101");
  - a **regression count**: tasks passed at an earlier checkpoint and failed later;
  - cost: tokens per success and context tokens per episode.
- **Statistics:** paired by task and order; 95% intervals; a claim is made only when the interval of the difference excludes 0.
- **Publish everything:** configs, orders, tapes (τ² and AppWorld license terms permitting: AppWorld solutions and tests stay encrypted), and every loss.

### 3.2 τ²-bench (first)

- **Domains:** retail (115), airline (50), telecom (114), all standard tasks, the official user simulator (`gpt-4.1-2025-04-14`, temperature 0) and the official DB-state grader.
- **Integration:** Twice's SDK or `twice proxy` around the domain tools, observing each call's result, with the domain's operator able to declare read-only checks (the any-agent branch's `probes`). A no-declared-checks run is mandatory as the headline, since other arms get no equivalent.
- **Protocol:**
  1. **Baseline:** k = 4 trials per task with every arm's store empty and learning off (the published pass^1..4 comparison point).
  2. **Continual:** per seeded order, stream all tasks of a domain once with learning on (experience accumulates across tasks, which share the policy and API).
  3. **Snapshot:** frozen evaluation of **pass^1 and pass^4** on the full domain at each checkpoint.
  4. **Transfer:** from the retail snapshot, run airline (different policy, similar API style) to measure positive and negative transfer.
- **Reported numbers:** pass^1 and pass^4 before and after, the learning curve, the regression count, and cost. Pass^4 is the headline: reliability is what experience should buy.

### 3.3 AppWorld (second)

- **Splits:** train 105 as the learning stream, test_normal 168 and test_challenge 417 as held-out, all with the official evaluator (TGC and SGC).
- **Integration:** Twice observes API calls through a wrapper around AppWorld's API layer. Agents there write code that calls APIs, so observation must sit at the API boundary, not the shell.
- **Protocol:**
  1. **Offline** (ACE's setup): learn on train, freeze, evaluate test_normal and test_challenge.
  2. **Online** (ACE's setup): sequential over test_normal, 5 seeded orders, with and without execution-feedback labels.
- **Reported numbers:** TGC, **SGC** (consistency over a scenario's 3 related tasks is the closest published proxy for "variant generalization"), test_challenge as transfer to unseen apps, the learning curve, and the regression count.
- **Comparison point:** ACE's published offline and online numbers, reported beside ours with the model difference stated.

### 3.4 Terminal-Bench 2.0, RELAI's continual protocol (third)

- **Replicate** arXiv 2607.14004's split exactly: its 12 phase-1 and 10 phase-2 tasks, the same timeouts, Harbor, 2 trials per task, and the lifelong average (phase 1, transfer before re-learning, after phase 2). Add 4 trials per task where budget allows, since 2 trials give 2-4-point granularity.
- **What differs:** Twice learns online from the phase-1 runs' own outcomes (no 200-rollout optimizer budget), so report its rollout count beside RELAI's 200 per phase.
- **Integration:** Twice's hooks in the agent under test (Claude Code, Codex, or the Terminus agent via proxy).
- **Comparability:** the only competitor-published continual-learning number Twice can stand next to. Say plainly that RELAI changes the agent program offline and Twice changes behavior at runtime.

### 3.5 What not to do

- Don't report memory-benchmark scores from Twice's current stores.
- Don't use vendor harnesses (`memory-benchmarks`, `memorybench`) as the scorer for anyone; use each benchmark's official scorer.
- Don't quote a single task order or a single trial.
- Don't compare against vendor-reported numbers as if they came from the same protocol: rerun the vendors in the same harness, or label their numbers as self-reported with their settings.
