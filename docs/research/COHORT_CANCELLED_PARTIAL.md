# User-cancelled cohort study, 2026-10-01

The user stopped the large six-arm study. The external controller verified the
runner PID, sent SIGINT and observed exit 130. This is an external cancellation,
not a runner-generated infrastructure failure or completed study. Original
records, traces, checkpoints, captures and source archives remain preserved;
the cancelled namespace must not be resumed.

The [safe aggregate](../../results/research/cohort_user_cancelled_safe_aggregate_20261001.json)
contains three completed native-graded frozen trials: notes, native Mem0
procedural, and ICL, each at cold checkpoint 0 on canonical index 3. The fourth
trial, beliefs at the same checkpoint/instance, was interrupted without a native
outcome. Of 165 assigned trials, three were recorded, one interrupted and 161
unattempted. There were **zero learning assignments, completed training episodes
or learner commits**. These observations establish no learning curve, arm
ranking, strategy reuse, transfer or absence of harm. Complete-panel native
means, contrasts, behavioral metrics and confidence intervals remain null.

The audit independently verified completed trace digests and native-outcome
fields, checkpoint content hashes and logical before/after fingerprints, zero
learning usage/time, finalized actor send IDs, native SDK embedding send IDs,
and eighteen frozen runtime source hashes against current and archived bytes.
Native Mem0's logical fingerprint differs from its full checkpoint-content
digest by design; both match their recorded evidence. The original study's
fixed Gemini 3.7, projected schema, prior incomplete Gemini 3.8 index 3 exposure
and single-population limitations remain those of its
[registration](../../results/research/cohort_transaction_study_registration_20261001.json).
Notes and beliefs remain research prototypes, not promoted production Twice.

There are 70 durably finalized provider sends: 47 generation and 23 native
retrieval embeddings. The generation receipts include 41 HTTP 200 responses and
six HTTP 429 responses with unknown billable usage. The known generation-rate
subtotal is **$0.215629125**, an estimate rather than an invoice or complete
spend. Embedding quantities are measured, but their monetary quote is unresolved.
The interrupted trial has 14 captured requests, 13 responses and 17 finalized
generation receipts. One captured invocation lacks a completed attempt receipt:
its actual wire-send start and billable usage are unknown. It is not added as
an assumed send, token count or zero charge. Complete monetary spend remains null.

Failed responses without raw usage sometimes carry the historical normalizer's
default zero reasoning/cache counts. The new aggregate's analytical copy keeps
those unmeasured failed quantities unknown and records that adjustment; original
events and frozen implementation remain untouched.

The root-produced private external receipt SHA-256 is
`09c673eb049e1ba832b3f46d06b64927be33077d979ae2d1c087bde4a501ce16`.
The cancellation exporter adapts the existing analyzer's failed-terminal field
shape **in memory solely for prefix validation**. It creates neither
`failure.json` nor `completion.json`, and explicitly labels its output
`cancelled_by_user` with an external producer. Ten synthetic offline tests passed;
the exporter performs no generation, SDK initialization or task execution.

```sh
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=scripts python \
  -m unittest scripts.test_analyze_cohort_cancellation
python scripts/analyze_cohort_cancellation.py \
  /private/tmp/twice-cohort-transactions-six-arm-gemini37-20261001 \
  --output /private/tmp/new-cancelled-aggregate.json
```

Outputs must use a fresh path outside the preserved study. Hash and prefix
validation fails closed when sealed inputs change. Private ordinary trajectories,
request bodies, checkpoint bytes and cohort records are not exported.
