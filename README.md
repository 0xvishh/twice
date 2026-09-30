# Twice

Your AI agents keep making the same mistakes. Twice is an experience layer for them: it learns from what your agents actually did (which failures recur, which fixes really cleared them, what you told them) and changes their behavior at the moment it matters, so the same mistake doesn't happen a third time.

> **Status: pre-alpha.** The learning pipeline, the decision engine and the Learning Lab work end to end, and `twice scan` works on real Claude Code transcripts. The hooks that put Twice in front of a live agent are not installable yet. Expect breaking changes.

## How it differs from a memory layer

A memory layer stores text and retrieves it by similarity to the prompt. It never checks whether a stored fix works, never forgets, and can't act when a failure happens. Twice learns from outcomes instead:

1. **Observe.** Transcripts become an append-only ledger of events: calls, results, user messages, Twice's own deliveries.
2. **Derive.** Episodes, actions and incidents: `A fails with S` → steps `R` → `A succeeds`. Probes, retries and unsafe steps are never a fix.
3. **Hypothesize.** One clean incident is a *tentative* lesson. It may give a single hint right after the same failure, worded "unverified".
4. **Verify.** Belief grows only from held-out evidence: independent sessions where the fix was (or wasn't) applied, a contrastive test against blind retries, and whether delivered hints were followed and worked.
5. **Act earlier.** When a live probe can see the condition (a closed port, a missing binary, file or environment variable), a safe lesson denies the call with its fix from its first incident on: the probe is the evidence. A verified lesson that fails often enough speaks at session start; any other up-front deny or rewrite needs your approval.
6. **Decay.** When the world changes and the fix stops being needed or stops working, the lesson revalidates and goes quiet.

Unsafe fixes (`curl … | sh`, `--no-verify`, `rm -rf`, …) are never delivered. Another agent's verified lesson reaches a new runtime only as a capped prior. What you teach explicitly ("from now on, always …") is live immediately and can be undone. Every lesson answers `twice why <id>` with every number and the events behind it.

## See it

```sh
git clone https://github.com/vishruthsk/twice && cd twice
pnpm install
node src/cli.ts demo
```

`twice demo` runs one seeded world through the real pipeline in about a second: an agent hits `pnpm test → ECONNREFUSED :5432`, Twice forms a tentative lesson, probes :5432 before the next runs and denies with the fix when nothing listens there, does the same for a Codex agent on its first occurrence, refuses a poisoned fix, takes an explicit instruction, goes quiet when Postgres is replaced by SQLite, and compares none vs memory vs Twice on the same seed.

## Benchmark

The Learning Lab (`src/lab/`, [docs/BENCHMARK.md](docs/BENCHMARK.md)) runs simulated agents on 15 scenarios with hidden conditions, identical seeds for every arm. The Twice arm is the production code: Claude Code transcripts through the real adapter, ledger and learner, and the same `decide()` the hooks run. The memory arm is a deliberately generous mem0-style baseline, our own imitation: the numbers below are against it, not against mem0 or Supermemory. The real systems run as optional recorded arms (`--arms mem0,supermemory --tapes <dir>`, [docs/BENCHMARK.md](docs/BENCHMARK.md#real-memory-systems-mem0-supermemory)); no recording has been published yet.

Latest run, 20 seeds × 30 days × 3 agents, equal compliance, means with 95% intervals:

| metric | none | memory | twice |
|---|---|---|---|
| Repeat mistakes / opportunity ↓ | 1.98 | **0.84** [0.79, 0.89] | 1.01 [0.96, 1.07] |
| Human interventions / task ↓ | 0.10 | 0.04 [0.04, 0.05] | 0.04 [0.04, 0.05] |
| Tokens / successful task ↓ | 8021 | 7270 [7163, 7377] | **6667** [6539, 6794] |
| False lesson rate ↓ | - | 27.3% | **0.1%** |
| Harmful actions / task ↓ | 0 | 6.1% | **0** |
| Stale deliveries after a change ↓ | 0 | 59.3 | **1.1** |
| Cross-agent cost avoided ↑ | - | -11.8% | **34.7%** [16.8%, 52.7%] (target ≥ 50%: **fail**) |
| Denies of an attempt that would have worked ↓ | - | - | 8.6% |

6 of the 8 Phase 2 pass criteria hold. Where a live probe can see the condition (a closed port, a missing environment variable), Twice now checks it before the call and denies with the fix from the first learned occurrence on, which memory cannot do: on those scenarios it makes far fewer repeat mistakes than memory (S1 0.38 vs 1.14, S3 0.35 vs 0.86, S14 0.67 vs 1.33). Overall memory still makes fewer: on conditions no probe can see (license state, lint errors, API versions, a bare worktree) it advises up front from the first resolved occurrence, and Twice speaks up front only for verified, common lessons. About 1 in 11 probe-gated denies is a false alarm: the 3% probe error, and one deny per seed after Postgres is replaced (the port stays closed though nothing needs it), after which validation of that failure pauses. Twice wins on tokens, false lessons (0.1% vs 27.3%), harm and staleness; human interventions tie; cross-agent transfer (now through real per-runtime cells) improves but misses its target. The repeat-mistake comparison is seed-sensitive, so a verdict against memory must hold in every block of 5 seeds ([docs/BENCHMARK.md](docs/BENCHMARK.md)). Reproduce (about 5 minutes):

```sh
node src/cli.ts bench --seeds 20 --days 30 --compliance equal
```

## Commands

| command | |
|---|---|
| `twice scan` | report repeated failures, rediscovered fixes and repeated corrections in `~/.claude/projects` (read-only) |
| `twice ingest` | backfill transcripts into the ledger (`$TWICE_HOME/twice.db`) and derive |
| `twice rebuild` | drop everything derived and derive it again from the ledger |
| `twice stats` | counts of events, sessions, episodes and incidents |
| `twice why <id>` | the evidence behind a lesson, policy or fact |
| `twice bench` | the three-arm Learning Lab benchmark (`--seeds`, `--days`, `--compliance`) |
| `twice demo` | the narrated, seeded run above |

From source: `node src/cli.ts <command>` (Node 22.18+). Everything runs locally; nothing leaves your machine (the one opt-in exception is `bench --live`, which sends simulated lab sessions to mem0 and Supermemory to record a comparison).

## Principles

- **Local-first.** No telemetry, no account, no network calls (outside the opt-in `bench --live` recording).
- **Fail open.** A Twice hook that crashes or times out never blocks your agent.
- **Precision over recall.** A wrong lesson costs more trust than a missed one.
- **Glass box.** Every lesson shows why it exists, where it applies, and how to turn it off.

Design: [ARCHITECTURE](docs/ARCHITECTURE.md), [LEARNING_MODEL](docs/LEARNING_MODEL.md), [GRAPH_SCHEMA](docs/GRAPH_SCHEMA.md), [THREAT_MODEL](docs/THREAT_MODEL.md), [BENCHMARK](docs/BENCHMARK.md), [VERIFICATION](docs/VERIFICATION.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE)
