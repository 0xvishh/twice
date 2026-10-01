# Twice evidence and architecture audit

Audit date: 2026-10-01. This is an independent assessment of available code and records, not a continuation of the previous implementation plan. No paid experiment was run for this audit.

## Revision boundaries matter

The working checkout initially pointed to `2ba44211b33b45fe5dcf68c49e5fe5800b873380`, an older v1 implementation. The handoff documents were absent there but present in fetched Git history. Treating their absence as evidence that V2/TB2 work never existed would be wrong.

This audit distinguishes:

| Revision | What was inspected |
| --- | --- |
| `2ba4421` | Current initial checkout: v1 learner, deterministic lab, Mem0/Supermemory tapes |
| `100029d` (`origin/claude/gracious-mendel-1agnus`) | `docs/HANDOFF.md`, current consolidated scoreboard and branch map |
| `caaf91f` (`origin/claude/twice-playbooks`) | Actual V2 implementation under `src/core/`, V2 design/results, minirepos harness |
| `c9d4ce7` (`origin/claude/twice-realbench`) | `docs/REALBENCH.md`, including V2 TB2 Phase-1 findings |

References below name the revision when a file is not in the initial checkout. These are source-audit findings; fresh reruns are identified separately. Existing handoff numbers are reported as prior records, not independently repeated real-agent measurements.

The V2 defects below describe **the unchanged `caaf91f` implementation**, not the corrective patch developed during this session. The managed worktree contains uncommitted corrections; its regression-test results are reported separately below. Passing those tests establishes the corrected attribution contracts, not agent-learning efficacy.

## The main conclusion

Twice has working observation, provenance, intervention and replay infrastructure. V1 mainly learns recurring local recoveries; later v1 added a narrowly bounded successful-command strategy learner. V2 genuinely adds successful-trajectory compilation, so saying the latest product cannot learn from success would be inaccurate. However, V2's implemented notion of **verified** is much weaker than its design document promises, and its claimed savings are partly inferred from a slice rather than measured causal benefit. No available experiment proves substantial, general, compounding improvement of an agent across 0/1/2/5/10 experiences.

The most productive next step is a controlled evaluation of successful procedure learning and delivery, with fixed probes at each experience checkpoint, not more repetitions of the same saturated TB2 split.

## What actually exists

### Observation and operational controls

V1 normalizes runtime traces into canonical events, stores them in an append-only SQLite ledger, derives actions/episodes/incidents, then folds knowledge and delivery state. The initial checkout's `src/knowledge/index.ts:11–67` shows L1 tables; `src/learn/index.ts:336–557` shows lesson and conversation derivation. Provenance, tamper filtering, intervention markers, lifecycle state and deterministic holdout selection are reusable strengths. They help reconstruct decisions; they do not by themselves establish learning benefit.

V1's candidates originate in failure incidents (`src/experience/index.ts:518–583`; `src/learn/index.ts:342–354`). Identity is `(tool class, action key, cause class/detail, resolution kind, normalized resolution set)` (`src/learn/lessons.ts:175–217`). The initial checkout has no independent procedure store despite architecture documentation describing an L3 procedure layer. Later v1's `src/learn/strategy.ts` on `caaf91f` learns a successful cheaper flag variant of the same action, as documented by P3-11 in that revision's `docs/BENCHMARK.md`; that is useful but narrower than learning solution-level strategies.

V1 recovery credit assignment distinguishes failures that clear after a prerequisite from command variants and excludes denial bypasses. It is still observational. A fix appearing between failure and success is not necessarily the cause. The contrastive trial population (`src/learn/lessons.ts:342–458`) removes some obvious contaminants but is not a randomized procedure experiment. Agent skill, difficulty, elapsed time and unobserved environment state can affect both treatment selection and outcome. Six-hour grouping is a conservative correlation heuristic, not a proof of independence.

### V2 procedure compilation

At `caaf91f`, `src/core/trace.ts` turns compound shell calls into steps; `src/core/compile.ts` finds goals, slices successful traces, groups procedures and slots variable tokens; `src/core/verify.ts` assigns state; `src/core/deliver.ts` selects context cards. This can learn from a successful first trace.

Actual scope is restricted:

- Goals are recognized test/build/lint/typecheck forms or a call that failed and later passed (`compile.ts:12–20, 218–240`). Most successful business workflows are not detected as goals unless added to this vocabulary.
- Code edits are excluded from playbook steps (`compile.ts:140–144`), and subagent work is excluded from traces (`trace.ts:287–290`). This deliberately avoids confusing a task-specific patch with setup, but means V2 is not a general solution-learning compiler.
- The slice includes successful mutating steps after a goal failure, lexical/dataflow matches, and steps whose tokens appeared in an earlier read (`compile.ts:155–215`). These are plausible dependency hypotheses, not identified causal dependencies.
- Anti-unification uses equal-length whitespace token lists; otherwise the newest command stands. Variable tokens become generic `<arg>` and test paths `<tests>` (`compile.ts:343–353`). There is no typed slot binding or executable parameter validation here.
- Procedure identity retains workspace, goal, trigger, signature and ordered step keys (`compile.ts:356–385`). It does not retain a general environment fingerprint. Recovery regime discrimination uses error numbers only when sibling recovery playbooks exist (`verify.ts:46–61`), rather than the live precondition fingerprint described in the design.

### V2 verification is not what the design says

`docs/research/V2_CORE.md` §5 promises contradiction blocking before delivery, a regression portfolio, independent held-out comparison and a cost interval excluding zero. The implemented `src/core/verify.ts` does not implement those acceptance criteria:

1. A playbook becomes `verified` with two distinct successful session IDs and total failures no greater than one quarter of successful sessions, unless the last two trials failed (`verify.ts:92–101`). The formation sessions can count. There is no minimum temporal separation, held-out exclusion, paired cost interval or randomized comparator in this state transition.
2. `followed` checks an unordered `Set` of step keys (`compile.ts:268–280`; `verify.ts:79–90`). It can credit an attempt that ran the required shapes in the wrong order or with different arguments. Playbook grouping preserves order, but outcome attribution does not enforce it.
3. The replay verifier compares recorded traces. It does not execute the candidate in a restored environment. The proposed sandbox replay and incumbent regression portfolio are not present in this implementation.
4. `heldOut` metadata is available on attempts but unused by `verify()`'s state calculation. A 10% delivery holdout exists (`deliver.ts:156–160`), but selection is per playbook, so another card about the same goal can contaminate a nominal control.
5. When no untreated episode remains, `baseCalls` falls back to **all** peer episodes, including treated ones (`verify.ts:112–123`). It is therefore not always an untreated baseline.
6. `calls` without treated observations equals the number of playbook steps (`verify.ts:131–138`), while episode calls equal `kept.length + waste` (`compile.ts:299`). These count inferred shell parts and selected waste, not actual tool requests. They cannot be labeled measured tool-call savings.
7. `saves()` requires a mean inequality/dead ends or a factor-of-two time heuristic (`verify.ts:147–152`); it does not establish net tokens, task correctness, learner cost, latency or statistical benefit. Candidate cards can be delivered after one supporting session (`deliver.ts:162`), which is acceptable if clearly described as an unverified hypothesis.

These findings do not imply playbooks are useless. They mean **observationally supported** is the accurate current label; **verified causal savings** needs an external experiment and stronger runtime acceptance rules.

### Delivery and scope constrain the ceiling

V2 primarily renders concise context (`deliver.ts:297–309`). Intent matching requires two shared words from past sessions (`deliver.ts:220–228`); exploratory matching requires an exact recorded source command (`deliver.ts:233–244`). This may miss semantically equivalent discovery and favor repeated identical prompts.

Probe-confirmed validates exist, but the proposed compiled replacement/pre-fill channels remain unmeasured. Real-agent observations that Sonnet rechecks advice support a delivery hypothesis; they do not prove that text is intrinsically capped at 1.3–1.4× for every task/model. A lower ceiling can also result from task design, incomplete procedures, weak matching or already efficient baselines. Measure these separately.

TB2 exposed a concrete scope error: unrelated containers use `/app`, and V2 groups their experience by that workspace. A directory path alone is not an environment identity. Correcting scope is needed before evaluating whether cross-task transfer failed. Stronger scope should retain task/environment/repository fingerprints while separately allowing explicit transfer candidates; using a unique task ID everywhere would also prevent intended transfer.

## What the benchmark evidence supports

### Deterministic Learning Lab

The initial checkout's legacy tape result was rerun offline on 2026-10-01:

```sh
node src/cli.ts bench --arms none,memory,mem0-local,supermemory,twice --seeds 3 --days 15 --tapes lab-tapes
```

It reproduced the documented table:

| Metric | No memory | Mem0-local | Supermemory | Twice |
| --- | ---: | ---: | ---: | ---: |
| Task success | 100% | 100% | 100% | 100% |
| Tool calls/task | 3.07 | 2.70 | 2.78 | 2.49 |
| Modeled tokens/task | 8,297 | 8,381 | 8,194 | 6,972 |
| Repeat failures/opportunity | 1.91 | 0.90 | 1.26 | 0.59 |
| Context tokens/task | 0 | 291 | 167 | 43 |

Twice false denies were 12.6% of denied task attempts, with a broad interval. The run made no API calls: competitor responses were replayed from existing tapes. This reproduces pipeline behavior and the simulator's arithmetic, not a new experiment with real agents or current services.

Limits that materially change interpretation:

- The simulated agent does not run a real model. Exploration selects right/wrong fixes from a condition registry (`src/lab/sim.ts:556–585`); the simulated human supplies the cheapest correct fix (`596–601`). Real-service extraction does not make the consuming agent real.
- Tokens follow `input = 1500 + history + ceil(contextChars/4)`, fixed output 120, fixed history increments (`sim.ts:224–241`). Time uses synthetic ticks (`376, 447`), not measured agent latency. Currency cost is not computed by these records.
- `equal` compliance gives all context 0.5 but steer 0.95 and rewrite 1 (`world.ts:82–85`). This compares product channels under assumed behavior. Later situational-memory and LLM controls are important improvements; none makes scripted compliance a field measurement.
- Advice is interpreted through a known fix registry. Unrecognized paraphrases can receive no action even when a real agent would understand them (`sim.ts:520–550`; `docs/BENCHMARK.md:95`). A matched registry is a fair implementation check, but not a neutral semantic judge.
- Success is saturated, so it cannot demonstrate task-success uplift. Zero synthetic harmful actions does not establish a zero field risk.
- Repeat opportunities start after each arm's own first resolved occurrence (`bench.ts:109–123`). Different first successes can change denominators. A common prespecified opportunity set is better for cross-arm inference.
- Learning latency is first correct **delivery**, not first avoided rediscovery or first beneficial reuse (`bench.ts:124–131`). It rewards a broadly injected brief. Never-helped conditions are excluded from the latency mean, rather than right-censored.
- Metric inference is inconsistent: the CLI at `2ba4421` judges overlap of marginal intervals (`bench.ts:404–409`), while the document reports paired difference intervals. The rerun CLI calls tokens versus Mem0-local a tie; the document calls it a paired win. The distinction is statistical method, not new data.
- Seed-level t intervals quantify variation across the chosen simulator schedules. They do not cover variation across agent models, real repositories, service configurations or the many development hypotheses already tried.
- Scalar pass gates can declare transfer PASS from a mean above 50% even when its interval includes large negative transfer (`bench.ts:458–479`). They are acceptance heuristics, not evidence of a significant transfer gain.

### Later lab evidence is more informative and less flattering

At `100029d`, `docs/HANDOFF.md` §5 reports the held-out studio world with an actual model choosing actions: memory with situational delivery 0.39 repeat mistakes versus Twice 0.53. The rule tier had ranked Twice first. This is direct evidence that scripted-agent rankings can mislead; the loss must remain visible.

At `caaf91f`, `docs/BENCHMARK.md`, “The v2 core,” reports rule-tier studio strategy reuse 62.6% versus v1 34.4%, but repeat mistakes 1.09 versus v1 0.86. This suggests a capability improvement and a recovery tradeoff, not an overall win. A world consulted repeatedly to debug/choose changes becomes development data; future evaluation needs untouched families/seeds/environments.

### Real agents

The prior realbench records at `c9d4ce7`, `docs/REALBENCH.md`, report:

| Track | Observation | Interpretation |
| --- | --- | --- |
| SWE-bench Verified Django, 15 tasks | None 86.7%, Twice 80%; Twice delivered zero context | No measured learning intervention; no positive causal effect demonstrated |
| Harder Django, 15 tasks | Both 73.3%, zero Twice context | Hardness annotation did not create reusable learning opportunity |
| TB2/RELAI split, no memory | T1 18/24 = 75%; T2 16/20 = 80%; combined 34/44 = 77.3%; 16/22 tasks pass both recorded trials | Limited measured success headroom; no separately measured final sample in the committed JSON |
| TB2 Phase-1 v1 | 13 incidents, zero lessons/deliveries | V1 did not extract usable knowledge here |
| TB2 Phase-1 v2 | Two cards (`ls ... mips...`, `pytest -q`), zero delivery | Narrow goal detection and scope need inspection before blaming all learning |

TB2's transfer failures lack shared causes across the split; an inaccessible video also limits solvability. These observations justify stopping that pilot, not declaring Terminal-Bench universally incapable of measuring learning. Success learning could improve already successful tasks' cost, and other models/splits/protocols could have more headroom.

Minirepos at `caaf91f`, `docs/BENCHMARK.md`, report documented repos 5.0→4.3 calls (1.15×), undocumented 5.9→4.5 (1.31×), and k≥2 1.38×. These are development results on three purpose-built environments, with baseline batches preceding final V2 batches. The undocumented run has success **18/18 versus 17/18**, despite the prose saying the equal-success target was met; the failure occurred before learning, but still belongs in the end-to-end result. Eighteen correlated occurrences from three learning streams are not eighteen independent environments. Bootstrap at occurrence level can understate uncertainty. Shared prompt caches confound currency cost in concurrent runs, as the handoff already acknowledges.

No cited real-agent record establishes a large benefit against well-configured Mem0 and Supermemory, on an untouched repeated-workflow suite, inclusive of learning cost.

## What to preserve, change and test

Preserve the canonical event model, append-only ledger, explicit provenance, intervention IDs, external-system tapes, scratch-home isolation, real-agent tool/error records and deterministic task graders. Preserve the old simulator as a fast regression suite. Do not use it as the headline learning score.

Before major architecture work, instrument a funnel: observed successes → detected goals → compiled candidates → eligible cards → delivered cards → actual procedural adherence → task success/cost. This distinguishes an empty extractor, a bad matcher, ignored advice, a task with no headroom and a genuinely ineffective procedure.

Pre-register these falsifiable hypotheses:

1. **Success strategies are the missing leverage.** On recurring workflows selected before any Twice arm runs, trained V2 outperforms frozen-empty and frozen-early snapshots on the same untouched variants at experience counts 0/1/2/5/10. Compare full successful-trajectory retrieval, an LLM summary/playbook baseline, Mem0, Supermemory and V2 under matched tools/model/budgets. If the summary baseline wins, deterministic slicing is not justified by that result.
2. **Delivery, not representation, limits reuse.** Hold the learned card/store fixed and randomize context, exploration-result answer and approved compiled action delivery. Measure actual cost and adherence. A gain only from action rewriting is an intervention-channel finding, not evidence of superior memory extraction.
3. **Slice minimality saves work without deleting prerequisites.** Compare the full successful path with the slice in restored sandbox snapshots. Verify independent task outcomes, changed parameters, irrelevant distractors and missing-precondition controls. Reject candidates that save steps by reducing the tested task.
4. **Verification protects against regression.** Evaluate ordered, argument-aware execution and an incumbent regression portfolio against the current two-session heuristic. Include same-goal opposite-regime tasks and A→B→A changes. Measure false support, loss of success and adaptation delay.
5. **Scope and transfer are separable.** Use repository/environment fingerprints for local knowledge, explicit candidate transfer for related environments and unrelated `/app` controls. Wrong-scope delivery should be a primary outcome, not only a post hoc explanation.
6. **Net savings compound.** Include extraction/verification tokens, ingestion/retrieval latency, storage/API cost and probes. Compare matched task difficulty at each checkpoint using independent frozen-store probes; do not mistake easier later tasks or repeated evaluation leakage for learning.

Primary inference should resample independent environment/task-family streams and preserve within-stream dependence. Report the success difference with a preregistered noninferiority margin beside net cost; do not silently exclude failures from efficiency comparisons. A success-adjusted ratio should charge failed attempts and learning overhead. Public results should show all arms, uncertainty, exposure count, held-out transfer, change/regression controls and measured versus modeled cost distinctly.

The architectural north star is attainable only if experience produces executable, appropriately scoped strategies that change future behavior. Current V2 is an initial hypothesis generator for that loop. The evidence should decide whether to strengthen it, replace it with model-based synthesis, or keep only its operational infrastructure.

## Executable source diagnostics

The source findings above were reproduced against the actual `caaf91f` functions on Node 22.22.0 using:

```sh
node scripts/audit-v2.mjs --twice /path/to/unchanged-caaf91f-export
```

The diagnostic builds two tiny synthetic formation episodes and invokes the real `playbooksOf()`, `keyOf()`, `goalOf()` and `verify()` functions. It makes no model calls or persistent changes. This is a verification-contract diagnostic, not an evaluation of agent performance:

| Condition intentionally supplied | Actual verifier behavior |
| --- | --- |
| Two source episodes, only 30 seconds apart, no held-out episode | `verified`, support 2 |
| Required commands executed in reverse order | Still `verified` |
| Setup positional `alpha` changed to `beta`; `--mode=good` changed to `--mode=wrong` | Keys identical; still `verified` |
| Every episode delivered the playbook, zero untreated episodes | `baseCalls = 8`, from the treated fallback |

These tests prove the acceptance logic ignores these distinctions. They do not prove a particular real agent followed an incorrect procedure or that every argument variation is unsafe. Parameter variation is desirable when correctly bound; the bug is crediting arbitrary substitutions without checking goal-equivalence or slot constraints.

### Original versus corrective V2: independently rechecked

The original diagnostic was rerun from a fresh `git archive caaf91f5499c4d7c3fed4993a67472db5d837319` export, with Node **22.22.0**, on 2026-10-01. All four defect assertions passed. The clean export was `/private/tmp/twice-original-v2-audit-v04qmds_`; its local `diagnostic-proof.json` preserves the command, exact Git revision, stdout and exit code. The export is disposable and the command above is the reproducible evidence; no original or managed source was overwritten. The legacy diagnostic intentionally asserts the old bugs, so it must run against that original revision rather than be treated as a passing test of the patch.

The corrective worktree is `/Users/vishruthsk/.codex/worktrees/learning-evaluation/twice-oss`, based on `caaf91f` with uncommitted changes. A fresh run of `node --test test/core/*.test.ts` using Node 22.22.0 passed **35/35** core tests; `git diff --check` also passed. Its explicit regressions establish:

- Reversed prerequisites and substitutions of fixed positional/flag values receive no credit.
- Formation sessions support candidates but cannot verify themselves; two later session IDs are needed. Formation-learned `<arg>` and recognized `<tests>` slots still accept novel values.
- Later episodes cannot redefine a fixed formation command into new generic slots.
- Rejected delivered executions cannot supply the procedure's own estimated calls or time.
- An absent untreated population yields zero baseline, suppressing `saves()`; legacy cards await re-derivation.

This is **not a full-suite-green claim**. An earlier whole-suite run, before the last two regression tests were added, passed 440/442. The failures were CLI ingest's discovery of additional default local transcript roots and a hook latency threshold. A standalone latency run of untouched `caaf91f` passed with the relevant p95 at 319 ms; a patched standalone run narrowly failed at 361 ms versus its 360 ms test allowance. Default V1 code was unchanged by this patch, so these timings do not identify a causal patch regression; neither do they justify hiding the failed check. Typecheck, build and lint passed for the corrective patch at that earlier check point, with 13 existing lint warnings. They have not been relabeled as a new complete check of every later workspace edit.

The resulting `verified` state still represents later **observational confirmation**, not independence of sampled tasks, executed sandbox replay, a regression portfolio, a randomized learning effect or net cost improvement. Episode cost remains an estimate in shell parts. Broad goal coverage, slot semantics, applicability and scope remain open research questions.

### Native database feedback: what the pinned templates actually expose

At CL-Bench `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`, `src/tasks/database_exploration/prompts.py:59–75` exposes the **reference answer** after incorrect, timed-out and over-budget answers. It does **not expose reference SQL**. Although `task.py` passes `ground_truth_sql` into formatting, the pinned feedback templates do not interpolate that argument. The correct label is feedback-assisted answer learning, with the ordinary feedback available equally to all arms; reference SQL in task internals must not be inferred to appear in the agent's prompt. Earlier audit discussion that made that inference was corrected after inspecting the actual templates.

The shortened native feasibility runs and upcoming checkpoint study are separate from this no-paid-call source audit. Their outputs may establish coverage or conditional exploratory performance when complete; none is an official full-domain benchmark score. Provider tokens are observations, rate-based dollars are estimates, and incomplete provider usage must remain unknown. Input tokens already include cached reads: reported input-plus-output totals must not add cache categories a second time.

## Recomputed committed real-agent records

Unlike the handoff-only summary above, the following numbers were independently recomputed from committed JSON at `c9d4ce7e8f30eb8346691b3d2fcdd563a819f429`, without executing agents:

```sh
python3 scripts/audit-realbench.py --revision c9d4ce7
```

The script keeps learning/evaluation populations separate, reports original row keys and flags exception/zero-usage rows. These are per-attempt means, including failed attempts. Dollars are recorded agent-task spend; they exclude missing extraction/service/learning accounting and have the cache confounds discussed above. Tokens preserve the harness's original aggregate field; this is not a newly validated breakdown of input/output/cache usage.

| Track / arm / phase | Reward or passes | Tool calls | Recorded tokens | Wall s | Recorded $ | Hook characters total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| SWE Django / none | 13/15 | 3.00 | 66,159 | 13.80 | 0.0463 | 0 |
| SWE Django / Mem0 | 13/15 | 3.33 | 75,428 | 16.68 | 0.0515 | 32,183 |
| SWE Django / Supermemory | 12/15 | 3.20 | 78,231 | 20.40 | 0.0539 | 31,439 |
| SWE Django / Twice | 12/15 | 3.20 | 68,311 | 14.89 | 0.0312 | 0 |
| SWE Django / Twice-off | 13/15 | 3.27 | 70,929 | 16.09 | 0.0361 | 0 |
| SWE Django hard / none | 11/15 | 4.87 | 110,909 | 27.11 | 0.0741 | 0 |
| SWE Django hard / Twice | 11/15 | 5.00 | 113,761 | 27.91 | 0.0659 | 0 |
| TB2 / none / eval1 | 34/44 | 9.07 | 317,662 | 213.96 | 0.1980 | 0 |
| TB2 / Twice-off / eval1, **partial** | 31/40 | 7.88 | 226,693* | 200.31 | 0.1435* | 0 |
| TB2 / Twice-v1 / learn1 | 8/12 | 6.17 | 264,937 | 129.39 | 0.1409 | 0 |
| TB2 / Twice-v1 / eval1, **partial** | 1/1 | 2.00 | 32,307 | 61.10 | 0.0287 | 0 |
| TB2 / Twice-v2 / learn1 | 9/12† | 6.67 | 305,767 | 222.17 | 0.1575 | 0 |

Sources are `realbench/swe-django/*-o0-sonnet.json`, `realbench/swe-django-hard/*-o0-sonnet.json` and `realbench/tb-relai/{none-sonnet,twice-off-sonnet,twice-sonnet,twice-sonnet-v2core}.json` at that revision. Earlier smoke and stopped TB4 rows are output by the script but are not pooled into the table.

Important discrepancies and limitations:

1. **TB2 static baseline completeness:** 44 evaluation rows means two trials of 22 tasks. T1 is 18/24 = 75%; T2 alone is 16/20 = 80%; the full union is 34/44 = 77.27%. A “transfer” number computed over the full union must not be labeled unseen-T2 performance. The JSON has `eval1` rows only; a reported identical stateless final score is an assumed unchanged-policy baseline, not another measured `eval2` sample.
2. **The headroom summary is stale:** `protein-assembly` fails the second recorded trial. Therefore 16/22 tasks pass both trials in the committed full baseline, rather than 17/22. `configure-git-webserver` is 0/2 in the full baseline, although the earlier smoke-inclusive table gives 1/3. The extra failure does not create a shared training/transfer procedure by itself.
3. **“Twice evaluation not run” needs qualification:** v1 has one `eval1` row after its 12 learning rows. V2 has no evaluation rows. Neither provides a complete frozen learning-arm comparison. Twice-off contains only 40/44 expected evaluation rows, so its aggregate is on a different task population.
4. **Missing usage is encoded as zero:** the Twice-off `make-doom-for-mips` second trial records `AgentTimeoutError`, 26 tool calls, 946.1 seconds, and zero tokens/dollars. Those zeros cannot be real resource totals. The starred averages reproduce the committed fields but undercount spend; they should be unknown/incomplete in public cost comparisons rather than interpreted as savings.
5. **One V2 outcome was not graded:** `torch-tensor-parallelism` has `VerifierTimeoutError`, `verified: false`, reward 0, agent stop `success`, and 943.2 seconds. The daggered 9/12 reproduces recorded reward, but 1/12 outcomes are indeterminate because the grader timed out. Report 9 passes, 2 graded failures, 1 grader failure; do not conclude 75% verified success or exclude/retry it opportunistically.
6. **No evidence of experienced-state effect:** every committed TB2 Twice learning/evaluation row injects zero characters. SWE Twice rows also inject zero. Differences in success/cost among these runs do not demonstrate that learned knowledge changed behavior.
7. **Minirepo reproducibility remains incomplete:** `caaf91f` contains the harness and fixtures, but the inspected Git tree contains no committed per-trial minirepo result JSON. Its aggregate claims remain document-reported, not independently recomputed here.

The proposed `CONTINUAL_PROTOCOL.md` directly addresses the main weaknesses: independent frozen-state panels, reset and identical-history controls, native versus matched-interface comparisons, net learning overhead and stream-clustered inference. The audit diagnostics establish concrete instrumentation/acceptance flaws to fix before a paid pilot; they do not justify discarding the observational infrastructure or claiming that a new protocol has already demonstrated learning.
