# Public schema capability review, 2026-10-01

Gemini 3.7 Flash produced all six requested native tool variants with the exact
public synthetic arguments and a valid 108-field zero-valued submission.
Gemini 3.8 Flash instead chose metadata for the SQL and prediction fixtures.
Neither model passed the original stricter fixture gate: it also prescribed
an empty `thought` string, while the native schema permits any string. Preserve
those failures; do not describe the original gate as passed.

The [safe receipt](../../results/research/projected_schema_capability_20261001.json)
separates native validation, actual requested branch/argument coverage and
strict instruction compliance. Every tool request contained the same full
six-variant native union, projected only from string `const` to singleton `enum`.
The native validator was unchanged. No task databases, task trajectories,
population scores or learner updates were used. The schema projection is
described in [COHORT_SCHEMA_PROJECTION.md](COHORT_SCHEMA_PROJECTION.md).

The frozen public gate had 14 logical generation calls and 18 actual sends:
seven successful responses per model plus two retries per model. One primary
request recovered from HTTP 429 and another from a read timeout; the fallback
prediction request recovered after two HTTP 429 responses. Retried request
bytes were unchanged. Their unknown billing is retained.

| Model | Valid native responses | Requested tool branches and exact arguments | Strict fixture result | Known generation estimate | Unknown billable sends |
| --- | --- | --- | --- | --- | --- |
| Gemini 3.8 Flash | 7/7 | 4/6 | Failed | $0.040542 | 2 |
| Gemini 3.7 Flash | 7/7 | 6/6 | Failed: two empty-thought instructions | $0.0246345 | 2 |

Both final submissions contained the prescribed 108 zeros. No complete monetary
total is available. Generation estimates use the gate's declared rates, not an
invoice. This is engineering compatibility evidence, not a benchmark result
or proof of provider enforcement for every legal schema/action.

After this gate, root and an independent reviewer admitted Gemini 3.7 using
**observed native validity plus all requested branches and exact arguments**.
That engineering criterion was reviewed after the public gate and before new
real task calls; it was not the original prospective strict fixture criterion.
The decision uses no task scores or task-answer repair. It does not establish
that Gemini 3.7 will make correct decisions on actual cohort data.

The separately registered next study will keep that model fixed for all six
arms. The original failed primary and its unstarted standby remain intact.
The repeated cohort panel has one incomplete prior model exposure at canonical
index 3; future registration explicitly discloses it. The prospective runner
must retain null grades for invalid actor actions, roll back incomplete
learning updates and report assigned versus completed/committed exposures.

The frozen gate preflight SHA is
`b7edf4b884a2d27c6d34463155702fcb77c9bbb2b0f1deef22a80731fe5d66e0`.
The safe receipt SHA is
`11c1c031b448bfc08c8535bd3c1790ac34a6cb21560c994f5075a2c10d0d4733`.
Private response bodies, attempt receipts and offline replay remain outside
the checkout. There were zero native task trials in this gate.
