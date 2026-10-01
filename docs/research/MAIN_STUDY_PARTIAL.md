# Terminal seven-arm study: partial accounting

Audited 2026-10-01. This derived native database study stopped after **39 of 175 planned trials**: 32 completed evaluations and seven completed training instances. One additional evaluation failed without a grade; 135 trials were never attempted. Only the zero-exposure checkpoint is complete. These artifacts establish execution, storage, and accounting coverage; they do not establish a learning gain or a winning arm.

The original run is `/private/tmp/twice-native-checkpoints-seven-wrapper-revision-1-20261001`. Its terminal failure and original files remain intact. This audit made no model calls, restarted no trial, and changed no selection or imported implementation. The safe aggregate is [main_study_partial_20261001.json](../../results/research/main_study_partial_20261001.json). Raw questions, observations, candidate proposals, gold answers, vectors, credentials, and trajectories are excluded.

## Coverage

The registered design was seven arms × ten training instances (70 training trials), plus seven arms × five checkpoints × three evaluation instances (105 evaluation trials), one order and one repeat in one fixed products database. Native task/harness revision: `5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`; dataset revision: `a0cc57eeb9a54f01c0490a1b46cb705b4e05aa19`. This is a derived schedule using native tasks and grading, not a complete official benchmark result.

| Arm | Training complete/planned | k0 evaluations | k1 evaluations | k2 | k5 | k10 |
|---|---:|---:|---:|---:|---:|---:|
| none | 1/10 | 3/3 | 1/3 | 0/3 | 0/3 | 0/3 |
| ICL | 1/10 | 3/3 | 2/3 | 0/3 | 0/3 | 0/3 |
| v2 | 1/10 | 3/3 | 2/3 | 0/3 | 0/3 | 0/3 |
| reset | 1/10 | 3/3 | 1/3 | 0/3 | 0/3 | 0/3 |
| H2 (`experience`) | 1/10 | 3/3 | 1/3 | 0/3 | 0/3 | 0/3 |
| Mem0 fact | 1/10 | 3/3 | 2/3 | 0/3 | 0/3 | 0/3 |
| Mem0 procedural | 1/10 | 3/3 | 2/3 | 0/3 | 0/3 | 0/3 |

Checkpoint k0 completed 21/21 evaluations. Checkpoint k1 completed 11/21: one provider failure and nine unattempted evaluations. All later checkpoints and the remaining 63 training trials are unattempted. Missing grades remain missing. The failure was `experience-eval-k1-i14`: three successful generation responses, then a `ReadTimeout` wrapped as `ProviderRequestError`, with usage for the final request unknown. No HTTP status or provider reason was captured for that timeout. Its elapsed trial time was 218.152341 seconds; its correctness and reward are null.

## Completed cold-start panel

| Arm | Native successes | Mean native reward | Native actions |
|---|---:|---:|---:|
| none | 3/3 | 0.177800 | 40 |
| ICL | 2/3 | 0.177767 | 38 |
| v2 | 2/3 | 0.200000 | 38 |
| reset | 3/3 | 0.200000 | 39 |
| H2 | 2/3 | 0.266667 | 35 |
| Mem0 fact | 2/3 | 0.133333 | 42 |
| Mem0 procedural | 2/3 | 0.133333 | 41 |

Native reward is the pinned task's rounded `1 − exploration_regret / max_queries_per_question`, with correctness reported separately. Successful answer submission can have zero reward after exhausting the query budget. All learners had zero training exposures at k0. Differences in this table are cold-start variation and system overhead, not evidence that stored experience helped.

The [cold-start figure](../../results/research/main_study_cold_start_20261001.png) uses an explicitly scoped complete subreport: planned 21, observed 21, missing zero **within k0**. It retains original-study planned 175, observed 39, missing 136. It contains no k1 panel, gain curve, paired effect, or confidence interval. Mem0 total cost and unavailable cache categories are omitted as unknown. Input tokens in the figure include measured search embedding inputs; the aggregate JSON separates them from generation tokens. There is one independent environment; three questions are not three independent environments.

## Measured requests and partial cost

| Stage | Usage events | Generation input | Candidate output | Reasoning output | Billed output | Embedding input tokens | Billable characters | Known generation USD |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Acting generation | 497 (496 known, 1 unknown) | 2,239,110 known | 23,054 known | 95,650 known | 118,704 known | — | — | 1.805244075 |
| Acting retrieval embeddings | 1,377 | — | — | — | — | 41,309 | 153,674 | unknown embedding USD |
| Learning extraction | 3 | 29,190 | 4,520 | 4,304 | 8,824 | — | — | 0.054982500 |
| Learning embeddings | 18 | — | — | — | — | 9,967 | 27,065 | unknown embedding USD |

**Known generation cost is $1.860226575; total study cost is unknown.** This is a partial rate estimate, not an invoice or a complete all-in estimate. It includes the three known responses from the failed trial ($0.009522750), but excludes its final unknown request and all 1,395 embedding request costs. Two learning embedding inputs were reported truncated; retrieval embedding inputs were not reported truncated. Cached generation input totals 472,931 tokens, included once in prompt totals. Cache creation counts were not returned and remain unknown.

Generation estimates use the frozen quote of $0.75/million uncached input, $0.075/million cached input, and $3.75/million billed output, with candidate and thought tokens counted together. Quote source: [official pricing page](https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing), checked 2026-10-01. Embedding costs remain null because the applicable online Vertex billing unit was not conclusively established; see [the billing investigation](VERTEX_EMBEDDING_BILLING.md). Measured characters must not be substituted for a verified billing unit.

| Arm | Actor transport invocations | Acting search HTTP sends | Extraction requests | Learning embedding HTTP sends | Known actor USD | Known extraction USD |
|---|---:|---:|---:|---:|---:|---:|
| none | 67 | 0 | 0 | 0 | 0.225324750 | 0 |
| ICL | 67 | 0 | 0 | 0 | 0.252609225 | 0 |
| v2 | 76 | 0 | 0 | 0 | 0.247188600 | 0 |
| reset | 70 | 0 | 0 | 0 | 0.263804925 | 0 |
| H2 | 64 (one unknown) | 0 | 1 | 0 | 0.241458150 | 0.019516500 |
| Mem0 fact | 78 | 702 | 1 | 17 | 0.265529025 | 0.017386500 |
| Mem0 procedural | 75 | 675 | 1 | 1 | 0.309329400 | 0.018079500 |

The 39 completed trials made 493 native actions: 402 during evaluation and 91 during training. Three additional actions preceded the failed evaluation's unknown fourth generation request. Actor requests, native actions, retrieval operations, embeddings, and extraction requests are different counts. In this run, each completed Mem0 retrieval operation generated nine native SDK embedding sends, including searches against empty k0 stores. This is measured native SDK behavior, not an assumed fixed multiplier for future runs.

Mem0's raw HTTP transport audit directly counted 1,397 sends (fact 720, procedural 677), all with captured HTTP 200: 1,377 acting embeddings, 18 learning embeddings, and two extraction completions. Those counts reconcile exactly with native trace usage. Native SDK extraction returned model version `gemini-3.8-flash`; embedding responses did not return a model version. The main actor and H2 meter did not retain response model versions.

The main actor and H2 transport uses `google.auth.transport.requests.AuthorizedSession`. It records 498 transport invocations (497 acting, one H2 extraction), **not instrumented actual HTTP sends**. Its internal authentication refresh/retry can resend a model request after a 401. Occurrence or absence of such a retry cannot be established from these artifacts, so 498 is not asserted to be an exact HTTP count. Native Mem0 httpx sends were instrumented separately. No selective outer retry occurred after the terminal failure. Implicit provider caching may cross arms; randomized interleaving does not eliminate that interference.

## Frozen state and learning coverage

All 32 completed evaluation records have exact matching before/after learner fingerprints, zero reported evaluation learning, no trace extraction events during evaluation, and native artifact `frozen=true`. Their actor counts reconcile with response events and interaction counts. The failed trial has no recorded post-failure fingerprint; this audit therefore does not assert that check for the incomplete trial. Native frozen guards and earlier offline tests provide separate implementation evidence, not a substitute for a missing terminal observation.

At k1, closed snapshots contain:

- ICL: 33 retained history messages.
- v2: 42 events, 14 actions, 15 episodes; zero lessons, facts, policies, strategies, or delivery exposures. Observed k1 evaluation retrieval delivered zero cards and injected no context. This establishes a coverage/delivery result for this native trace, not universal inability to learn.
- H2: four accepted procedure cards, zero rejected proposals, ten training turns, one training instance. Its completed k1 evaluation injected context into all 15 actions.
- Mem0 fact: three native memory points, 13 entity points, three history entries, ten stored messages. Its completed k1 evaluations injected context into all 21 actions.
- Mem0 procedural: one native memory point, zero entity points, one history entry. Its completed k1 evaluations injected context into all 19 actions.
- none and reset: empty persistent snapshots.

Mem0 memory points are native stored records, not verified successful procedures. H2 card acceptance checks declared evidence and shape; it does not prove causal usefulness. Snapshot SQLite counts came from decoded copies in a new private audit directory, opened read-only. No original learner database was opened for writing.

## Interpretation and provenance

There is no complete post-training panel. Partial k1 observed means are retained in the safe JSON solely as incomplete descriptive subsets. Provider-dependent missingness, unequal observed instance subsets, one environment, one order, and one repeat prevent a credible efficacy comparison. No paired effect, savings estimate, confidence interval, transfer claim, or post-failure favorable-task selection is reported.

The byte SHA256 of the original manifest is `055ee18a860c1395eda85ef046d449e7a8db3955ab1ee75845529065c92abb4e`; the manifest's registered canonical digest is `6d097dcb6234d1fbe0da6ae965370da99940c4b0dcf143449cb7a860030a4814`. These are different hash definitions. All archived imported Python/bridge/lock hashes and archived Twice source hashes match the manifest. Consumed records, failure, run log, completed traces, checkpoints, and native actor/SDK logs were hashed before and after analysis and remained byte-identical. The safe JSON contains those hashes and category-specific missing-count fields.

Reproduction (no provider calls): inspect `/private/tmp/twice-main-partial-audit-20261001/audit.py`; its SHA is recorded in the safe aggregate. The existing renderer was invoked as:

```sh
python3 scripts/plot_continual.py /private/tmp/twice-main-partial-audit-20261001/completed_k0_plot_input.json --out /private/tmp/twice-main-partial-audit-20261001/figures
```

Figure input, renderer provenance, PNG, and SVG are published as new safe artifacts alongside the aggregate. The figure was visually checked. Study-wide setup/snapshot overhead and a successful study completion duration are unavailable: `completion.json` was never written. Completed trial wall times sum to 4,990.577368 seconds; the failed trial adds 218.152341 seconds. These sums do not claim total execution wall time.
