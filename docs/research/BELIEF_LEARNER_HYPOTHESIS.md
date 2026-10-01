# Source-linked beliefs: a separate learning hypothesis

Status: implemented experimental arm, offline contracts tested; **no measured task
improvement or production promotion**. It is absent from the frozen seven-arm
database study. Source and configuration must be archived in a new registration
before any paid study uses it.

The current v2 compiler admits successful verifier goals and failure-to-success
recoveries. The completed first database training episode supplied successful SQL
exploration and a correct answer, yet produced no playbook. H2's broader task-feedback
learner accepted four observational cards from its own first training episode.
Those traces establish different extraction coverage; they do not establish useful
reuse. See the separate completed-training mechanism review for revision-qualified
counts rather than treating these different actor trajectories as an extraction
experiment on identical history.

There is another boundary before retrieval quality: native cohort studies and blind
spectrum monitoring withhold final correctness from ordinary observations. The
agent still receives evidence about a world, tool behavior and uncertainty. Requiring
a known final success/failure for every piece of learning discards this evidence.
Giving a learner the hidden evaluator score would change its information privileges.

## Hypothesis and implementation

`scripts/grounded_beliefs.py` and `scripts/clbench_beliefs.py` test whether a bounded,
revisable working model helps future native execution. After a completed episode,
the same model proposes world-model, procedure, strategy or caution entries from
the current ordinary trajectory and existing active entries. No final grade,
future query, held-out trajectory, population truth or evaluator metadata reaches
the proposal. All entries are **source-linked hypotheses**. Exact quotation checks
establish provenance; they cannot establish semantic entailment, truth, causal
credit or applicability to a new task.

Every proposed insertion, revision or retirement cites at least one exact quote
from the current episode's prompt, executed action or ordinary observation.
Procedures also cite executed actions in their observed order. Interpretations of
unknown-outcome actions remain uncertain: submission completion does not turn an
attempted method into a successful method. Existing IDs support explicit revision;
retirement preserves a revision archive instead of overwriting historical evidence.
Neither operation is labeled a verified contradiction. The model can make a bad
interpretation despite valid source references; this is a risk to measure.

Fixed initial budgets are 24 active entries, eight proposed changes per episode,
2,000 body characters per entry and 6,000 injected context characters. The whole
provenance/revision archive grows with experience; these are working-memory and
delivery budgets, **not** a total storage bound. The proposer receives current turns
and active beliefs, rather than rereading the entire trajectory archive at every
exposure. Retrieval uses deterministic inverse-frequency term overlap, including
numeric/entity terms, with recency and ID tie-breaks. It has no embedding/model call,
and no semantic-transfer capability is inferred from that choice. Zero overlap
produces no injected advice. Oversized entries are skipped, never silently cut
mid-procedure. Frozen probes retrieve without proposals, revision or retirement.

Writer output is 8,192 tokens using the same actor model, temperature and thinking
configuration. Acting and writing usage are separate; candidate plus thought tokens
count toward billed output. Complete observe/parse/validation/persistence time counts
as learning. Provider failures retain unknown billing, valid but rejected proposals
retain measured billing, and no automatic repair/retry follows. Exact snapshot
restoration reconstructs historical revisions in chronology and refuses fabricated
labels, later evidence or mismatched budgets. No denial, rewrite, automatic execution
or user-authority promotion is present.

This is a change in the learning mechanism, not evidence that an additional abstraction
is warranted. The agent-written notepad in `scripts/clbench_notes.py` is an essential
control: if ordinary notes perform as well or better after total overhead, the structured
representation has not justified its complexity. H2 remains a distinct outcome-grounded
procedure hypothesis; this arm does not redefine H2's labels or amend a running study.

## Acceptance experiment

Use a separately registered native unknown-outcome domain with the same observation
stream, grading, model, action budgets and opportunity to learn. Compare stateless,
ICL, ordinary notes, source-linked beliefs and the genuine available Mem0 fact and
procedural implementations. Report absent Supermemory/RELAI honestly. Select fixed
train/probe instances and all checkpoints before calls, not from learner scores.
Evaluate frozen fresh conversations at 0/1/2/5/10 prior experiences. A repeated probe
panel measures change conditional on that panel; it is not an untouched final set.

The primary question is paired native reward change at ten experiences versus both
stateless and notes. Report every intervening checkpoint, task outcomes and cumulative
acting plus learning/retrieval overhead. Unknown embedding prices preclude complete
Mem0 dollar comparisons. Reward gain alone does not establish net savings, and one
latent world supplies no population confidence interval. Separate memory-removal and
untouched related-world checks are needed before attributing a robust learning effect.

Reject a product-improvement claim if there is no measured gain, if notes explain the
gain equally well, or if regression/cost negates the gain. Use failed source checks,
stale entries, false inferred persistence, missed retrieval, ignored advice and actual
task failures to distinguish mechanism failures. Do not modify the learner during
the frozen comparison. Stronger semantic retrieval, consolidation or causal acceptance
would be new hypotheses with new registrations.

Offline plumbing checks, without generation:

```sh
PYTHONPATH=scripts /private/tmp/twice-clbench-source/.venv/bin/python \
  -m unittest scripts.test_grounded_beliefs scripts.test_clbench_beliefs
```

These checks cover provenance/chronology, updates without final correctness,
uncertainty labels, frozen restoration, context bounds, hidden-data exclusion and
retained failure billing. Passing them does not demonstrate learning efficacy.
