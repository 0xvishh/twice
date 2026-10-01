# CL-Bench native integration prototype

This is integration infrastructure, **not a completed CL-Bench evaluation**. It targets
`pgasawa/continual-learning-bench` commit
`5f8c50eb1e84b2eda2ef4faff757dfc812a0ea26`. No provider, Docker, or authenticated
native-agent execution has been verified. Synthetic tests establish API/lifecycle plumbing
and confirm neutral observations are accepted by the real canonical ledger.

The adapter subclasses the actual `src.systems.claude.system.ClaudeCodeSystem`. It inherits
query schema handling, structured action parsing, schema repair, conversation continuity,
feedback formatting, upstream usage events, task schedules and grading. It installs a separate
registry package named `twice_claude`; it does not modify upstream task code. Explicit model,
Twice build path and environment lineage are required. No model is selected automatically.
The official Claude actor still requires `ANTHROPIC_API_KEY`; no paid run is possible without
the user's configured provider. A future Gemini/GPT actor needs its own real upstream actor
integration and equally measured usage; this Claude adapter does not pretend to support it.

## Safe local validation

```sh
python3 -m unittest discover -s scripts/clbench_twice -p 'test_*.py' -v
python3 scripts/clbench_twice/doctor.py check \
  --upstream /private/tmp/twice-clbench-source \
  --twice-dist /Users/vishruthsk/.codex/worktrees/learning-evaluation/twice-oss/dist
```

`check` is read-only and does not inspect credentials or invoke models. Missing `dist` is a
reported build prerequisite. Build the chosen Twice revision with its normal `pnpm build`.
To install only into the pinned scratch checkout, change `check` to `install`. Installation
refuses modified tracked upstream source, a mismatched commit, missing build files, or an
existing adapter package. Run the upstream CLI's system inspection/validation before any
budgeted execution; its existing CLI/config supplies explicit constructor parameters.

Example constructor configuration, requiring an independently chosen model value:

```python
TwiceClaudeSystem(
    model=explicit_model,
    twice_dist=absolute_build_path,
    environment_lineage="independently-declared-family-stream",
    core="v2", arm="twice", track="official", phase="online",
)
```

## Data and learning coverage

Native CLI hooks call the existing built `runHook` with `detach=False`. `Stop` synchronously
ingests the actual native Claude JSONL through Twice's existing `parseTranscript`/ledger
pipeline and derives knowledge before returning. It does not fabricate shell actions or
successful tests. The bridge attests only the current `Query.prompt`, excluding appended
feedback and schema repair text from user authority. Native transcript backfill keeps its
existing unattested provenance. Every hook records event, turn, lineage, duration and output
character count. Missing prompt/Stop hooks and unexpected native memory files halt execution.
Twice's internal hooks still fail open; hook firing is not proof that every internal event was
accepted or that a useful procedure was learned.

`observe` appends current normal feedback as canonical `env_snapshot`, actor `environment`,
provenance `observed-outcome`, runtime `claude-code`, channel `sdk`. It excludes observation
metadata and `next_query`, and does not guess a binary outcome from prose. This neutral event
records evidence **but cannot create a task procedure with the current v2 compiler**.
Structured JSON task actions are executed by CL-Bench outside the CLI shell, so Twice's current
success-goal vocabulary does not cover them. The bridge never relabels task correctness as a
shell/test success. Native tool outcome learning may occur only if the actor actually uses
supported CLI tools. A full task-action learning/delivery bridge remains unimplemented.

Each run has a private upstream workspace/store; the declared lineage is attached to feedback
and hook audits. The core's `/workspace` key is valid only inside this private lineage store.
Do not merge these stores or reuse a snapshot across lineages. No extra Query metadata such as
`db_path` is exposed. Official feedback that includes task answers stays available through the
unchanged upstream actor equally; such domains must be described as feedback-assisted learning.

## Tracks, controls and incomplete freeze support

`track="official"` preserves upstream conversation policy (`single_conversation=True`). Use
the official upstream stateful/stateless schedules: the stateless schedule calls `reset`, which
clears Twice state, task workspace files, native conversation and native memory. Native auto
memory and upstream memory instructions are disabled so Twice is the declared persistent
learning layer; this is a custom system under official schedules, not the upstream native
Claude-memory/ICL baseline. Run official ICL/notepad competitors unchanged as separate arms.

`track="derived-fresh"` resets conversation and workspace after each completed instance,
preserving only Twice state and integration assets. `arm="stateless"` disables Twice hooks
and clears all learner state; `arm="twice-reset"` installs identical hooks but clears the
store after each completed instance. These controls are available only on the declared derived
track. Changing conversation policy must never be presented as the unmodified official score.
Fresh instances remain the upstream task's responsibility; this adapter does not select splits.

`export_snapshot` creates a consistent SQLite backup with lineage/build metadata and a content
hash, refusing overwrite. It is an **archive of the ledger**, not a complete restorable native
agent snapshot (conversation/spool/runtime state are not frozen). `phase="frozen_eval"` and
all phases other than `online` fail before actor initialization. The native `decide`/hook path
can write spool/events and derive within a turn; restoring a DB after evaluation would still
permit within-evaluation adaptation. Frozen checkpoint evaluation therefore requires a real
delivery-only implementation before execution. There is intentionally no fake restore API.

## Accounting and remaining verification

The existing upstream actor emits public billable `UsageEvent`s. The subclass collects CLI
result events from retries too, so failed invocations with reported usage are included. Input,
output, cache-read and cache-write buckets retain upstream semantics (upstream total input
includes both cache buckets). CLI invocations without result usage are **unknown**, not zero;
the adapter's completeness flag overrides any upstream zero-filled normalized fields. Provider
requests and shell subcommands are currently unknown. Native hook and `respond`/`observe`
duration are recorded, including synchronous learning. No extraction model calls are added.
The adapter does not offer a spend limiter; use the separately validated run manifest/budget
controller. Do not launch it as an uncapped run.

Still required before claiming measured native product behavior: built-revision doctor,
container runtime/Claude version verification, auth and budget gate, native auto-memory-disable
verification, hook compliance against a real actor, exact canonical event inspection, complete
provider accounting, goal coverage, real snapshot/frozen evaluation, paired official arms and
held-out derived panels. Real traces, feedback, stores and credentials belong in private run
artifacts, never in the repository. No new benchmark result or learning gain is claimed here.
