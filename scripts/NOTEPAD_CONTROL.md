# Agent-written notepad control

`clbench_notes.make_notes_system_class(source)` implements a bounded ordinary-notes
baseline for future preregistered comparisons. It is separate from the currently
frozen seven-arm database study and makes no requests on import. No live provider
compatibility or efficacy result is claimed.

After each completed ordinary episode, the same actor model summarizes the current
prompt/action/observation tape and previous notes into one notepad. The writer is
explicitly told to distinguish observations from guesses and avoid claiming success
from completion alone. It can retain useful observations when task correctness is
withheld, as in native cohort studies and blind spectrum monitoring. This addresses
an information boundary that current outcome-required H2 cannot cross; it does not
give notes access to hidden population scores, expected answers or future queries.

Default writer output budget is 8,192 with the actor's generation configuration and
provider-default thinking. The persisted/retrieved note is capped at 6,000 characters;
overlong output is deterministically truncated and the full request usage retained.
There is no enforcement, causal-verification or success label. A stronger notepad is
a control that Twice must outperform, not a product improvement inferred from tests.

Writer requests, reasoning/cache tokens, quoted dollar estimates and complete observe
time are charged to learning; actor usage remains separate. Failed writer requests
retain unknown billing, malformed responses retain known billing, and no repair/retry
is automatic. Snapshot/restore requires completed episodes, identical lineage/writer
budget and exact learned-state fingerprints. Frozen probes retrieve notes but neither
extract nor update them.

Offline contract command, using the pinned upstream environment:

```sh
PYTHONPATH=scripts /private/tmp/twice-clbench-source/.venv/bin/python \
  -m unittest scripts.test_clbench_notes
```

These seven synthetic tests check ordinary-only information, unknown-outcome summary
support, separate usage, context bounds, immutable probes and retained invalid-response
billing, including direct bridge-reset refusal, malformed host input/episode checkpoints
and protection against later mutation of an earlier action object.
They are plumbing tests. Before paid evaluation, archive this module, the
actor source, exact notes prompt/configuration and disjoint data split in a new study.
Do not add this arm to an already running manifest or assume note truth/usefulness.
