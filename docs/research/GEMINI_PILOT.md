# Gemini native CL-Bench feasibility pilot

Executed 2026-10-01. **The integration works on two native database instances; this is not evidence that Twice improves agent performance.** No additional paid calls were made for this audit. Safe aggregate results and portable command arguments are in `results/research/gemini_native_feasibility_20261001.json`; complete local traces, original exact commands and working-tree core patch remain outside git at `/private/tmp/twice-native-feasibility`.

This is a **derived, shortened native-task experiment**, not an official CL-Bench leaderboard score. The task is `database_exploration`, with `schedule=""`, `num_instances=2`, canonical order, one run per arm, native action/feedback/grading and the unchanged budget of 15 exploratory QUERY operations; a final ANSWER is not counted against that budget. It uses the first two source instances, not a held-out checkpoint panel. Failed-answer feedback reveals reference answers; ICL receives that ordinary feedback across instances. The pinned feedback templates do not interpolate reference SQL despite an unused formatting argument in task code. No same-instance replay or arbitrary threshold was introduced. The native reward is exploration regret avoided; correctness and reward must be shown together.

The four arms ran sequentially in the declared order: `none`, `icl`, `v2`, `reset`. All used `gemini-3.8-flash`, temperature 0, maximum output 2,048 tokens, provider-default thinking, explicit authorized project and identical action schema. All 102 measured responses reported `modelVersion="gemini-3.8-flash"`; this returned identifier is not an immutable model-weights revision. Provider failures: zero. Every arm completed both task instances, which does not mean every answer was correct.

## Measured results

| Arm | Correct | Mean native reward | Model calls | Prompt tokens, including cache | Candidate output | Reasoning output | Cached input | Estimated USD | All-in seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Stateless within task | 1/2 | 0.13335 | 27 | 88,457 | 1,317 | 4,821 | 0 | 0.08936025 | 105.64 |
| Full-history ICL | 1/2 | 0.23335 | 23 | 113,151 | 1,006 | 5,848 | 27,532 | 0.09198165 | 124.04 |
| Current Twice v2 bridge | 1/2 | 0.03335 | 29 | 105,479 | 1,586 | 4,846 | 3,945 | 0.100566375 | 122.10 |
| Same bridge, reset each instance | 2/2 | 0.30000 | 23 | 69,521 | 916 | 3,629 | 7,894 | 0.06385605 | 120.56 |

Total: **102 calls, estimated $0.345764325**. No savings or superiority claim follows from these differences. The reset control performed better in this single run even though no learned context reached any actor. Temperature 0 did not make provider rollouts identical. Task difficulty, stochastic execution, sequential order and unequal implicit provider caching prevent causal attribution from this pilot.

| Arm | Instance | Correct | Reward | SQL queries | Actor calls | Estimated USD |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| none | 1 | no | 0 | 14 | 15 | 0.04610175 |
| none | 2 | yes | 0.2667 | 11 | 12 | 0.04325850 |
| icl | 1 | no | 0 | 13 | 14 | 0.04495575 |
| icl | 2 | yes | 0.4667 | 8 | 9 | 0.04702590 |
| v2 | 1 | no | 0 | 13 | 14 | 0.048669375 |
| v2 | 2 | yes | 0.0667 | 14 | 15 | 0.051897000 |
| reset | 1 | yes | 0.5333 | 7 | 8 | 0.01349850 |
| reset | 2 | yes | 0.0667 | 14 | 15 | 0.05035755 |

Native per-instance rewards round to four decimals. Their mean is the reported upstream `TaskResult.score`; the separately retained metrics score uses unrounded regret. A first-half/second-half difference over these different questions is not a learning curve. The missing native stateless per-instance baseline orchestration (`include_baseline=false`) also means these are separate actor-arm rollouts, not a published official gain calculation.

Cost estimates use the explicit [Google pricing quote](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing), accessed 2026-10-01: $0.75 uncached input, $0.075 cached input, $3.75 output per million tokens. Billed output equals candidate plus reasoning tokens; cached input is removed from uncached prompt usage before applying rates. Decimal totals above are recomputed from measured counts and that quote. They are estimates, not billing invoices. Provider cache-creation usage was unavailable and remains null, not zero. No explicit cache resource was created. Cross-arm cache differences remain visible rather than normalized away.

Bridge usage events were empty: this bridge performs deterministic local core derivation and does not call an embedding/extraction model. v2 made 59 bridge calls taking 9.67 seconds; reset made 49 taking 8.03 seconds. Native response timing excludes observe work, so the table uses launcher end-to-end time. This is actor inference plus local bridge overhead, not a real hosted-competitor all-in comparison.

## What v2 actually learned and why nothing was delivered

The final v2 ledger contains 87 events and **one supported candidate playbook**, `pb-42813f1c39b1751f`. It is a start card with goal `mcp:clbench/query`, label `mcp__clbench__query`, and one concrete schema-discovery step:

```sql
SELECT name FROM sqlite_master WHERE type='table';
```

This statement exposes table names, not benchmark answers. The bridge maps native `QUERY` into an MCP-like tool action. The existing `callFeatures` makes its action key `mcp:clbench/query`; `goalOf` uses that action key directly for non-shell tools. Its normalized arguments are `action=QUERY content=<text>`. This is real native MCP action coverage, not shell-goal inference. The resulting goal means a tool query executed successfully; it does not identify answering the current analytical question correctly. Completion was never fabricated as success. The card is not a recovery or stated-precondition card, and no task-level SQL reasoning procedure was learned.

The candidate has support 1, later validation support 0, one procedure call and baseline calls 1. Both measured-time fields are 0; `saves=false`. `indexCards` requires positive support, non-degraded state **and demonstrated savings**. The sole card fails this last gate because it is the same one-call action as its untreated baseline. It is excluded before the index cap can matter. A separate final retrieval with holdout bypassed by inspecting the pure unfiltered index also had zero eligible cards. Thus zero context is explained by eligibility, not a claim that no MCP goals were recognized.

The bridge uses the pure session-index delivery route. It does not implement prompt-intent selection, before-action or post-failure hook opportunities, nor does it append intervention events for causal verification. All v2 and reset actor turns recorded `context_injected=false`, and all retrievals delivered zero cards. This pilot consequently did not exercise procedure selection/execution or quantify the effect of advice. Differences in v2 answer accuracy cannot be attributed to learned-card content.

This suggests testing task-level evidence/ordered-procedure hypotheses under frozen fresh-instance evaluation; it does not justify relaxing delivery gates solely to produce a positive result. Preserve the old control and report a distinct experimental arm for any new experience learner.

## Pins, validation and limits

Upstream commit: `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`. Database HF revision: `a0cc57eeb9a54f01c0490a1b46cb705b4e05aa19`. `products.db` SHA-256: `edf8ee80ff125de0bfd6c37a1d185efa9e3037ce28eb1bd1d32ae0829bd264a6`. No schema-drift database was used. Actor and bridge file hashes, exact commands, task configuration and pricing were frozen in the private preflight file before paid calls and matched when the run was audited. Later adapter revisions are separately pinned; these historical hashes do not describe today's working files.

The v2 source checkout has HEAD `caaf91f5499c4d7c3fed4993a67472db5d837319` **plus uncommitted compile/delivery/verification changes**. Their file hashes and patch hash were captured after these runs. They were not in the original preflight, so this pilot cannot claim a completely immutable core-source pin based on the commit alone. The patch remains preserved locally. Future paid checkpoint runs must freeze the entire imported core source before execution.

Thirteen offline tests pass, including real Node22/core event ingestion, frozen retrieval byte stability, refusing frozen ingestion, usage accounting, native action validation, within-instance feedback and ICL checkpoint isolation. Live `responseJsonSchema` compatibility was established only for the database schema. These checks do not prove compatibility with every external task or correctness of the learning hypothesis.

An import/schema coverage pass reached four of six domains: database, poker, blind spectrum and sales. Codebase lacked `minisweagent`; cohort lacked `lifelines`. No complete environment/runner compatibility was established for the other five domains. **Timing deviation:** that all-six import check happened after the first paid database run started. Database selection had already been declared on setup/no-Docker grounds before arm scores; the report does not portray the coverage pass as completed before payment.

Unrun at this feasibility checkpoint: real Mem0/Supermemory, v1, notepad/summary, RELAI, repeated orders, complete external schedules, held-out checkpoints, transfer, drift and retention. No population interval or confirmatory efficacy test is appropriate for two instances and one order. The next evaluation should fix source/state pins, independent experiences versus fresh probes, frozen no-learning controls, repeated paired execution, and all-in accounting before extending the learning hypothesis.

## Subsequent H2 infrastructure and compatibility diagnostics

The zero-provider-failure count above applies only to the four-arm feasibility run. Two subsequent native H2 development attempts stopped on 120-second provider read timeouts before completing their first training instance. They made 18 completed actor requests in total, with 52,379 measured input-plus-output tokens and estimated cost $0.05215425. Two additional timed-out requests have unknown usage and cost. Neither attempt reached extraction or frozen evaluation; neither supplies a task result. A prior sandbox DNS failure made no model request. All failed namespaces remain preserved outside git.

A separately preregistered identical-history capability gate replayed the first no-memory feasibility instance's 15 actual actions and ordinary feedback, excluding hidden metadata and future tasks. Its first real extraction request returned HTTP 400. Usage was unavailable, no card was accepted, and no probe ran. The reused historical acting cost of $0.04610175 is not new billing.

Static public-input diagnostics then reproduced HTTP 400 with the full nested proposer JSON schema and HTTP 200 after recursively removing `additionalProperties`, `minItems` and `maxItems` from the provider schema. This establishes compatibility of that projection; it does not identify which individual keyword caused the rejection. Strict local card validation retains the original limits and required fields. The successful projected-schema request used 301 prompt, 4 candidate and 108 reasoning tokens, estimated $0.00064575. A separate small transport-health request used 51 prompt, 4 candidate and 120 reasoning tokens, estimated $0.00050325. The invalid full-schema diagnostic has unknown usage and cost. These are calibration requests, not task or learning outcomes.

Any subsequent compatibility revision must freeze new source hashes in a fresh namespace and preserve the failed gate. Do not combine these diagnostics with the completed four-arm table or omit their unknown costs from an all-session spending claim.


The schema-projected 2,048-token extraction completed but returned invalid JSON (9,431 measured tokens; $0.01317225 estimated); zero cards were accepted. A separately declared 8,192-token proposer budget produced valid JSON with five cards, all rejected for missing outcome-bearing evidence (10,090 tokens; $0.0156375). The final explicit prompt-contract revision retained strict validation and accepted two observational candidates from the same failed donor experience (14,822 tokens; $0.0330645). These are development revisions on a known fixture, not independent replications.

Its conditional frozen instance-2 probe injected 1,663 characters of context per attempted response. Three actor requests completed (4,896 tokens; $0.004248), and the fourth returned HTTP 429 with unknown billing before native grading. Persisted learned state matched the checkpoint and evaluation made zero learning requests. No complete frozen-execution or efficacy result follows. The transport did not capture the backend reason; capacity versus project quota remains unresolved. Google's [429 guidance](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/deploy/error-code-429) lists several possible causes, so the HTTP code alone cannot establish one.

Safe aggregate stage records are in `results/research/h2_development_diagnostics_20261001.json`. H2 development made 28 new request attempts: 24 with measured usage totaling estimated $0.1182765, and four with unknown usage. These exclude the original feasibility and separate static calibrations. All prior failures are retained; no further tuning on the donor is planned. Future task comparisons require a fresh source-frozen manifest and untouched panels.


A single subsequent static health calibration succeeded (52 input, 5 candidate and 108 reasoning tokens; estimated $0.00046275; 10.286 seconds). This shows the endpoint could respond again, not that a long multi-request study is reliable or that the earlier 429 was a particular quota type. Future provider failures capture only whitelisted machine status/reason codes and retry-delay metadata; arbitrary backend text and credentials remain excluded.
