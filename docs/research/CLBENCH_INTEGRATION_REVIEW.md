# CL-Bench integration and protocol review

Reviewed 2026-10-01 against local official checkout `/private/tmp/twice-clbench-source`, commit **5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26**. No adapter or paid run was created during this review. Source references below are repository-relative within that pinned checkout, available from [the author repository](https://github.com/pgasawa/continual-learning-bench/tree/5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26).

Later session update: the user authorized project `practical-now-504810-c1` without a monetary cap. The $5 proposal is withdrawn in the current protocol. A generic adapter and separately labeled two-instance feasibility diagnostic were subsequently implemented; see CLBENCH_VERTEX_ADAPTER.md. The findings below describe the review stage and remain independent of those diagnostic scores.

## Protocol corrections to settle before execution

- The proposed $5 pilot cap is a **self-imposed conservative cap**, not an explicit user budget. Do not describe it as a maximum the user authorized or imply the user supplied that figure.
- Preserve task-native lifecycle and observations in the official track. The blanket reset of conversations, files, and services every episode cannot be applied to upstream ICL baselines or shared task environments. Reset the **system** between baseline instances, and let the task own environment reset. Fresh conversations are a property of some evaluated systems or the derived protocol, not an upstream benchmark requirement.
- Upstream Database Exploration reveals the reference answer after incorrect, timed-out, and over-budget answers. The pinned feedback templates do **not** interpolate reference SQL, although `task.py` passes a `ground_truth_sql` formatting argument. That answer is ordinary benchmark feedback and must be supplied equally to all official arms. A blanket prohibition would alter this track. Label it feedback-assisted learning; use a separately labeled outcome-only derived variant if that causal distinction matters.
- Cost per successful task applies to binary-success domains. Poker/forecasting/etc. need their declared reward units and cost/reward tradeoff; do not invent a binary success threshold to unify the table. Upstream `InstanceOutcome.success` is optional.
- Seeds and permutations of the same finite environments do not create new independently sampled families. Report intervals conditional on the evaluated environments, with repeated-run/order uncertainty. Population transfer requires independent sampled environments; 20 copies of six domains cannot establish it by itself.
- A 2-percentage-point noninferiority margin requires consequence/power justification. A tiny capped pilot cannot establish such a narrow margin. Predeclare one endpoint/horizon (or a formal hierarchical testing order), and keep the rest exploratory; a list of four bootstrap intervals is not a single primary endpoint.
- Re-evaluating a frozen fixed probe panel at every k is valid if no outcomes influence learning **or developer tuning**. Reserve a final untouched panel or treat the repeated visible panel as development data. Reuse of the same panel across k creates correlated observations, which paired stream bootstrap should preserve.
- Reference task suite scores and checkpoint/frozen-panel curves are different protocols. Adding an evaluated system preserves upstream task semantics; shortening schedules, changing feedback, restoring arbitrary checkpoints, or changing failure accounting yields a derived experiment. One-run feasibility is an exploratory subset, never a comparable complete leaderboard result.

## Actual public system contract

`src/interface.py:574` defines `ContinualLearningSystem`:

```python
respond(query: Query) -> Response
observe(observation: Observation, next_query: Query | None = None) -> None
reset() -> None
name: str
get_run_artifacts() -> dict | None
record_usage_event(event: UsageEvent) -> None
consume_usage_events() -> list[UsageEvent]
supports_baseline = True
parallel_safe = True
```

`Query` supplies `prompt`, a Pydantic `response_schema`, optional prior `feedback`, `instance_id`, `instance_index`, and `metadata`. `Response.action` must be a matching Pydantic model. `Observation` supplies `content`, `instance_complete`, and metadata. **Completion is not correctness**: failed instances also complete. Do not manufacture observed success from the terminal flag.

`src/registry.py` discovers flat files or packages in `src/systems/`; packages need `__init__.py` importing their `system.py`, and the class uses `@register_system("twice")`. A local programmatic driver can import/register the adapter and pass its system class to the existing runner, preserving the upstream checkout rather than changing tasks or their CLI contracts.

`src/runtime/runner.py:232` resets the task once and system at rollout start; `:426` invokes `observe` after the task processes the action; `:519` resets only the system at completed-instance boundaries when `reset_between_instances=True`. The normal stateful run leaves reset policy to the system. `src/runs/baseline.py:40` creates a fresh task/system for each baseline instance and uses `task.reset_baseline_instance(instance_index)`, so the baseline sees the correct stage/instance rather than replaying the whole stream.

There is **no generic memory snapshot/restore interface** in the native system contract. Twice needs its own immutable exports/imports for derived probes; hosted competitors need explicit snapshot emulation or immutable namespaces. Do not pretend `get_run_artifacts` alone provides restoration.

## Cheapest robust adapter design

Use a generic structured actor rather than separate domain scripts. A wrapper can delegate model calls and ordinary feedback handling to `src/systems/icl/system.py` or its structured-output/provider utilities, using the same actor configuration in reset, ICL, notes, and Twice arms. Copy `Query` before prepending learned context; never mutate the task's query. Drain actor usage events into the wrapper. At `instance_complete`, clear the per-instance actor conversation if that is the declared system design, but retain Twice state in a run-isolated store. `reset()` must clear **all** learning/provider state, because the native stateless baseline relies on it.

Serialize response action via `model_dump()` and observation content as a neutral experience record. Tool adapters can map SQL `QUERY`, Bash commands, cohort tool calls, and structured decision actions into canonical actions without pretending they are shell commands. Treat unsupported learning vocabulary as a measured coverage failure. Do not use task internals, gold records, `InstanceOutcome` objects, oracle programs, or hidden `Query.metadata` to synthesize success/applied procedures. ICL consumes prompt/schema and observations, not the raw database path or difficulty fields supplied as metadata.

`observe` receives `next_query`, which may already be the next instance. Extraction must ignore its prompt at instance boundaries; otherwise future task information can steer learning before the supposed checkpoint. Ordinary current-instance observations remain allowed. Avoid double ingestion of the same feedback via both `query.feedback` and `observe`.

## Coverage and infrastructure

All six tasks share the above schema contract, but their action spaces differ:

| Domain | Native action | Setup burden | Official default schedule |
| --- | --- | --- | --- |
| Database Exploration | `DatabaseAction(action, content)` with `QUERY` / `ANSWER` | Download two SQLite DBs; in-process SQLite | 20 pre-migration + 20 post-migration |
| Exploitable Poker | `PokerAction(thinking, action, amount)` | `texasholdem`; no Docker | Five stages totaling 120 hands; official `quick_test` is five hands |
| Blind Spectrum Monitoring | `ScanReport` / transmitters | Frozen signal corpus/templates | Three 30-instance stages |
| Cohort Studies | `ToolCallResponse`, structured submission | Data + analytical dependencies | Five studies × four instances |
| Codebase Adaptation | `BashCommandResponse` | Dataset, mini-SWE-agent, Docker images/graders | Nine Tablib + ten Tenacity issues |
| Sales Prediction | Bash then structured predictions | Data, mini-SWE-agent, Docker | Three four-instance stages |

Do a free discovery/schema/serialization coverage pass across **all six** before picking paid smoke tasks. Do not select tasks according to Twice scores. Poker's official `quick_test` is a cheap plumbing smoke because it has five hands and no Docker, but it gives no evidence for shell procedures and should never become the headline. Database Exploration has a directly measurable query-efficiency reward and no Docker; it still needs dataset download, identity, and feedback auditing. Choice between these smokes should follow setup/cost criteria declared before arm scores.

Local Python 3.13.13, `uv`, and Docker executable are present. Presence is not proof that Docker daemon/images or every task dataset is ready. `pyproject.toml` requires Python >=3.13 and has task-specific extras, so use only necessary dependencies for the smoke instead of `--all-extras` initially. Default schedules request five runs / up to twelve workers; explicitly constrain exploratory smoke execution rather than accidentally dispatching the default budget.

## Accounting and reproducibility gaps in upstream integrations

- `src/systems/mem0/system.py` uses the actual OSS `mem0.Memory` SDK, with isolated Qdrant temp directories, top-k 10, and a separately configurable extraction model. It is not current hosted Mem0 by default. Label/package-pin it accordingly.
- This adapter records actor structured-output usage, but `.search()` embedding and `.add()` extraction usage are not emitted as usage events. Their cost is unknown in upstream totals until instrumented. `.add()` errors are caught and logged as skipped writes; final memory export can fail to an empty artifact. Fail loudly for product comparison instead of treating missing memory as a valid competitor run, with deviations documented.
- `src/runtime/runner.py` measures response duration and then calls `observe` outside that timer. Learning/extraction wall time can be excluded from per-response latency. Add an independent all-in wall clock and learning-availability metric; preserve the original metric as a separately named upstream value.
- The runner converts some `RuntimeError("LLM call failed: ...")` cases to fallback zero-credit actions. Preserve the official run accounting while additionally reporting provider failures; a rerun policy must be declared and distinguished from modified official grading.
- `src/tasks/database_exploration/task.py:128` downloads `products.db` and `products_drifted.db` through `hf_hub_download` without `revision`. The code commit alone does not freeze data: record resolved dataset revision and content hashes. Source questions and DB hashes must stay paired.
- Model/provider defaults differ across native systems (including provider API state). Freeze identical actor versions, context budgets, provider mode, output/reasoning settings, and usage normalization for a matched-interface claim. In particular, normal ICL retains provider/conversation state across instances while Mem0 clears conversation at boundaries.

These issues justify infrastructure work and a feasibility smoke, not a claimed improvement. Keep the full independently designed benchmark distribution in the evaluation plan and publish all unsupported domains.
