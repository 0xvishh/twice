# Isolated v2 attribution corrections

The [research patch](../../results/research/v2_attribution_corrections_20261001.patch)
and [manifest](../../results/research/v2_attribution_patch_manifest_20261001.json)
preserve the corrective work against base `caaf91f5499c4d7c3fed4993a67472db5d837319`.
The attached worktree remains at
`/Users/vishruthsk/.codex/worktrees/learning-evaluation/twice-oss`.
This is a research artifact; it has not been merged into the production learner.

The corrections enforce ordered argument-compatible attribution, keep formation
sessions from verifying their own candidates, require later supporting episodes,
and stop inferring measured savings from procedure length or failed treated runs.
Known slots permit new values; reversed steps and unlearned argument changes do
not receive credit. These contracts address specific defects in the
[EVIDENCE_AUDIT.md](EVIDENCE_AUDIT.md), without implementing sandbox replay,
regression portfolios or causal efficacy verification.

A fresh isolated core run passed **35/35 tests, zero skips**. The earlier full
worktree check failed explicit ingest-scope and latency assertions, so there is
no full-suite-green claim for this branch. The primary checkout independently
passes its complete 421-test check. Next session should review applicability,
port deliberately and run the full suite before integrating these corrections.

To review in another checkout at the pinned base:

```sh
git apply --check /absolute/path/to/v2_attribution_corrections_20261001.patch
git apply /absolute/path/to/v2_attribution_corrections_20261001.patch
node --test --test-concurrency=1 test/core/*.test.ts
```

Unit correctness does not establish useful agent learning, actual tool savings,
transfer or improved outcomes.
