# Continual experiment tools

Read [the protocol](../docs/research/CONTINUAL_PROTOCOL.md) before running a model.
These tools implement the **derived checkpoint track**, not an official CL-Bench score.
Raw trajectories and snapshots belong outside Git; publish safe trial measurements and hashes.

`continual_bench.py freeze INPUT --out OUTPUT` validates and hashes a preregistration.
`continual_bench.py validate MANIFEST --records RECORDS` rejects incomplete or contaminated studies.
`continual_bench.py analyze MANIFEST --records RECORDS --out DIR` produces paired cluster-bootstrap
reports and checkpoint CSVs. Run `--help` for exact arguments. It makes no model calls.

Manifest version 1 names actual arm implementations/configuration hashes, actor/model/source
revisions, protocol hash, baseline, exposure checkpoints, repeat count, and streams. Each
stream declares a shared resampling cluster for orders of the same environment, learning
instances and named evaluation panels. Each instance supplies a stable ID, content SHA-256
and same-solution split group. Train/evaluation overlap by any of these identities is rejected.
`budget_usd` is a positive explicit limit or `null` for expressly uncapped authorization.

Each measured JSONL record identifies its registered arm, stream, phase, exposure count,
panel, instance and repeat; links manifest/actor/arm/dataset hashes; and records native reward,
success (`null` where the domain supplies none), status and `measurement: "observed"`.
Separate `acting` and `learning` objects each have `input_tokens`, `output_tokens`,
`cache_read_tokens`, `cache_write_tokens`, `model_calls`, `tool_calls`, `wall_s`, `cost_usd`.
Unknown measurements are `null`, never silently zero. Frozen evaluation requires identical
before/after SHA-256 state fingerprints and explicit zero learning. Infrastructure errors
halt efficacy analysis; task failures still contribute their costs. Rate-based dollar estimates
must be labeled and retain measured token usage; they are not billing invoices.

`clbench_checkpoints.py plan --upstream PINNED_SOURCE --output PRIVATE_DIR` freezes a native
database study without generation. `run` consumes that exact plan and rejects changed actor
source or data. Pass `--bridge-command` as a JSON argv array for Node 22 and the actual v2
checkout when using v2/reset. The runner preserves native task actions, question prompts,
query limits, ordinary feedback and grading. It uses the upstream baseline-instance selector
for disjoint training/probe splits; shortened schedules and frozen probes are derived tests.
Source and database hashes are checked, feasibility instances excluded, and normalized SQL
solution groups split before any study score. Actor receives only current prompts, native
response schemas and ordinary observations; evaluator metadata never reaches the proposer.

The default study has one environment/order and one repeat at 0/1/2/5/10 prior experiences.
It cannot establish cross-domain generalization or a statistically reliable population win.
The `experience` arm is an explicitly experimental candidate learner, with model extraction
charged separately; existing v2 may legitimately produce no cards on native SQL.
The no-memory arm uses the same actor with empty memory. ICL retains all ordinary training
turns; frozen probes use a separate conversation and do not enter training history.

Reports include failures and cumulative learning overhead. A repeatedly inspected panel is
development data: reserve a new untouched final panel before any confirmatory claim.
