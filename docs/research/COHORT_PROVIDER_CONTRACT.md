# Native cohort provider contract calibration

On 2026-10-01, the unchanged native cohort exploratory and final submission schemas both returned **HTTP 200**, produced the prescribed synthetic JSON, and passed native Pydantic validation through global Vertex `gemini-3.8-flash`. There were exactly two generation sends and **zero cohort task trials**. This establishes compatibility for these two static requests, not cohort performance, universal schema enforcement, or reliability over future task histories.

The native source remains pinned to `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`. The separately archived preflight, requests, schemas, and scripts were frozen before the first call at `/private/tmp/twice-cohort-contract-20261001`; preflight SHA-256 is `b7fa2aa2c6b9eaa73ef08ff0c2e52cb1fb45d01a2b5a7b35366828f348f99ec3`. Source/request/config hashes were checked before each phase and again afterward. Shared sources, upstream tracked files, and active environments were unchanged. [Safe result and source hashes](../../results/research/cohort_provider_contract_20261001.json)

Both calls used 8,192 maximum output tokens, temperature 0, omitted thinking configuration (provider default), and a 120-second HTTP timeout, matching the shared actor settings. Phase 1 instructed a public synthetic empty-thought `submit_cohort_report` action using the full native `ToolCallResponse` JSON schema. Only after HTTP 200 and native validation of that expected action did phase 2 request zero for each of the actual 108 required numeric fields in `CohortSubmission`. No patient records, study questions, hidden evaluation data, ground-truth values, or task scores were sent. The schemas themselves contain the native publicly defined cohort descriptions.

Five preceding network-denied offline contract checks verified native validation, one mock send per phase, error/timeout accounting, and preservation of known usage when generated JSON is invalid. The live driver refreshed ADC once before generation, then used a plain Requests session with HTTP retries disabled and redirects disabled. It did not use an authorization session that could retry generation after HTTP 401. No retry or adaptive schema projection occurred.

| Phase | Result | Input | Candidate output | Reasoning | Billed output | Estimated USD |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Native tool action | 200, STOP, expected action valid | 927 | 15 | 0 | 15 | $0.00075150 |
| Native 108-field submission | 200, STOP, all zero and valid | 8,608 | 2,275 | 2,052 | 4,327 | $0.02268225 |
| Total | 2 generation sends | 9,535 | 2,290 | 2,052 | 4,342 | **$0.02343375** |

The provider reported model version `gemini-3.8-flash` for both phases and 13,877 total tokens in aggregate. Cached input was zero. The estimate uses $0.75 per million uncached input tokens and $3.75 per million output tokens, including reasoning, from the [current introductory pricing quote](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing), checked 2026-10-01. It is not an invoice. The archived phase durations, 15.178 and 35.383 seconds, include local native-validation subprocess startup; they are not isolated HTTP latency measurements.

The exploratory schema contains `const` and `default`, absent from the documented supported-feature list discussed in [offline readiness](COHORT_READINESS.md). This gate shows that these particular full-schema requests were accepted. Because the instruction supplied the desired action explicitly, it does not show whether the provider enforced those keywords. Both results were independently validated with the unchanged native classes.

## Action-budget accounting

Two additional unpaid, network-denied native probes verified the lifecycle in the pinned [task](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/tasks/cohort_studies/task.py) and [tool executor](https://github.com/pgasawa/continual-learning-bench/blob/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26/src/tasks/cohort_studies/tool_schemas.py):

- Immediate submission takes two task responses: the free tool signal, followed by the flat submission. Native `actions_used` remains 0.
- Exhausting all 20 exploratory actions forces the flat submission next, for 21 task responses and 20 native budgeted actions. The forced transition is incomplete until that final response is processed.

An explicit submission after fewer than 20 exploratory actions similarly adds the signal and extraction responses. The maximum valid path under the default budget is 21 actor completions. All completed generation responses count toward acting cost, including the extraction response; native `actions_used` and actor completions are different quantities. A terminal signal must not trigger message reset, memory extraction, or a checkpoint before the native flat submission completes. The current generic actor resets episode state only on ordinary `instance_complete`, so its native two-phase lifecycle is consistent with this requirement.

No cohort efficacy score is published, and the calibration supplies no success/failure training evidence about population inference. A future paid cohort study still needs a separately frozen study plan, fresh native task objects for canonical selectors, and the unchanged boundary excluding evaluator rewards from learner observations.
