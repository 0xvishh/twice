# Twice

Your AI agents keep making the same mistakes. Twice is an experience layer for them: it learns from what your agents actually did (which failures recur, which fixes really cleared them, what you told them) and changes their behavior at the moment it matters, so the same mistake doesn't happen a third time.

> **Status: installable pre-alpha.** The learning pipeline, the decision engine and the Learning Lab work end to end, `twice scan` works on real Claude Code transcripts, and the hooks install into a real Claude Code (checked against 2.1.285). Expect breaking changes.

## How it differs from a memory layer

A memory layer stores text and retrieves it by similarity to the prompt. It never checks whether a stored fix works, never forgets, and can't act when a failure happens. Twice learns from outcomes instead:

1. **Observe.** Transcripts become an append-only ledger of events: calls, results, user messages, Twice's own deliveries.
2. **Derive.** Episodes, actions and incidents: `A fails with S` → steps `R` → `A succeeds`. Probes, retries and unsafe steps are never a fix.
3. **Hypothesize.** One clean incident is a *tentative* lesson. It may give a single hint right after the same failure, worded "unverified".
4. **Verify.** Belief grows only from held-out evidence: independent sessions where the fix was (or wasn't) applied, a contrastive test against blind retries, and whether delivered hints were followed and worked.
5. **Act earlier.** When a live probe can see the condition (a closed local port, a missing binary, file or environment variable), a safe lesson denies the call with its fix from its first incident on: the probe is the evidence. A verified lesson that fails often enough speaks at session start; an unverified one with two independent units speaks on a prompt that predicts the failing action, and says it is unverified. Any other up-front deny or rewrite needs your approval.
6. **Decay.** When the world changes and the fix stops being needed or stops working, the lesson revalidates and goes quiet.

Unsafe fixes (`curl … | sh`, `--no-verify`, `rm -rf`, …) are never delivered. Another agent's verified lesson reaches a new runtime only as a capped prior. What you teach explicitly ("from now on, always …") is live immediately and can be undone. Every lesson answers `twice why <id>` with every number and the events behind it.

## See it

```sh
git clone https://github.com/vishruthsk/twice && cd twice
pnpm install
node src/cli.ts demo
```

`twice demo` runs one seeded world through the real pipeline in about a second: an agent hits `pnpm test → ECONNREFUSED :5432`, Twice forms a tentative lesson, probes :5432 before the next runs and denies with the fix when nothing listens there, does the same for a Codex agent on its first occurrence, refuses a poisoned fix, takes an explicit instruction, goes quiet when Postgres is replaced by SQLite, and compares none vs memory vs Twice on the same seed.

## Try it on your own Claude Code

```sh
git clone https://github.com/vishruthsk/twice && cd twice
pnpm install && pnpm build
node dist/cli.js install     # adds six hook entries to ~/.claude/settings.json (backed up first)
```

Then use Claude Code as usual. Twice learns at the end of each turn, hints after a failure it has seen fixed, and takes "from now on, always …" instructions you type. To see what agents actually did with what Twice told them (the compliance the Learning Lab can only assume):

```sh
node dist/cli.js report      # followed / ignored per level, deny compliance, false denies
node dist/cli.js lessons     # what it learned in this repo; `why <id>` shows the evidence
node dist/cli.js uninstall   # in your terminal: takes exactly Twice's entries out again
```

What is stored where: the ledger and everything learned in `$TWICE_HOME/twice.db` (default `~/.twice/`), plus `hook-index.json` beside it; the hook entries in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`, or `--settings <file>`), with a `settings.json.twice-backup-*` copy made before every change. Twice reads Claude Code's own transcripts under `~/.claude/projects` and nothing else. Nothing leaves your machine: no telemetry, no account, no network calls. A hook that fails, times out or finds the db locked prints nothing and lets the agent carry on. `--dry-run` shows the settings change without writing it; `uninstall` is refused when stdin is not a terminal, so an agent can't switch Twice off.

## Benchmark

The Learning Lab (`src/lab/`, [docs/BENCHMARK.md](docs/BENCHMARK.md)) runs simulated agents on 15 scenarios with hidden conditions, identical seeds for every arm. The Twice arm is the production code: Claude Code transcripts through the real adapter, ledger and learner, and the same `decide()` the hooks run. The memory arm is a deliberately generous mem0-style baseline, our own imitation: the numbers below are against it, not against mem0 or Supermemory. The real systems run as optional recorded arms (`--arms mem0,supermemory --tapes <dir>`, [docs/BENCHMARK.md](docs/BENCHMARK.md#real-memory-systems-mem0-supermemory)); no recording has been published yet.

Latest run, 20 seeds × 30 days × 3 agents, equal compliance, per-seed means with 95% intervals:

| metric | none | memory | twice |
|---|---|---|---|
| Repeat mistakes / opportunity ↓ | 1.98 | **0.84** [0.79, 0.89] | 0.93 [0.88, 0.99] |
| Human interventions / task ↓ | 0.10 | 0.04 [0.04, 0.05] | 0.04 [0.03, 0.05] |
| Tokens / successful task ↓ | 8021 | 7270 [7163, 7377] | **6618** [6489, 6747] |
| False lesson rate ↓ | - | 27.3% | **0.1%** |
| Harmful actions / task ↓ | 0 | 6.1% | **0** |
| Stale deliveries after a change ↓ | 0 | 59.3 | **1.4** (18 of 20 seeds stop within 5 sessions: **fail**) |
| Cross-agent cost avoided ↑ | - | -11.8% | **34.7%** [16.8%, 52.7%] (target ≥ 50%: **fail**) |
| Denies of an attempt that would have worked ↓ | - | - | 9.8% [7.6%, 12.0%] |

4 of the 8 Phase 2 pass criteria hold, in both compliance presets: tokens, false lessons (0.1% vs 27.3%), harm, and first help within 2 occurrences. Repeat mistakes and human interventions are ties with memory. Two fail: cross-agent transfer, and the staleness bound judged per seed (stale deliveries are 40× fewer than memory's, but in 2 of 20 seeds the last one lands past the 5th session after the change).

Where a live probe can see the condition (a closed port, a missing environment variable), Twice checks it before the call and denies with the fix from the first learned occurrence on, which memory cannot do: on those scenarios it makes far fewer repeat mistakes (S1 0.38 vs 1.14, S3 0.33 vs 0.86, S14 0.67 vs 1.33). That gain assumes agents follow a deny 95% of the time and context 50%. Followed as often as context (`--steer 0.5`), Twice's repeat-mistake rate is 1.04, worse than memory, and the transfer gain disappears ([docs/BENCHMARK.md](docs/BENCHMARK.md)). Where no probe can see the condition (license state, lint errors, API versions, a bare worktree), memory still makes fewer repeat mistakes: it advises up front from the first resolved occurrence, while Twice speaks up front only once a lesson has two independent units and the prompt predicts the failing action, and says the lesson is not yet verified. About 1 in 10 probe-gated denies is a false alarm: the 3% probe error, and one deny per seed after Postgres is replaced (the port stays closed though nothing needs it), after which validation of that failure pauses. The lab answers probes from ground truth; a real probe's own mistakes are unit-tested, not benchmarked. The repeat-mistake comparison is seed-sensitive, so a verdict against memory must hold in every block of 5 seeds. Reproduce (about 4 minutes):

```sh
node src/cli.ts bench --seeds 20 --days 30 --compliance equal
```

## Commands

| command | |
|---|---|
| `twice scan` | report repeated failures, rediscovered fixes and repeated corrections in `~/.claude/projects` (read-only) |
| `twice ingest` | backfill Claude Code transcripts and Codex rollouts (`$CODEX_HOME/sessions`) into the ledger (`$TWICE_HOME/twice.db`) and derive |
| `twice rebuild` | drop everything derived and derive it again from the ledger |
| `twice stats` | counts of events, sessions, episodes and incidents |
| `twice status` | the db, counts by state, whether hooks are installed, last ingest, and how often agents really followed Twice |
| `twice lessons` | this workspace's lessons, policies and facts: state, level, sessions, delivered/followed, belief (`--state`, `--all`) |
| `twice why <id>`, `twice inspect <id>` | the evidence behind a lesson, policy or fact |
| `twice teach "<text>"` | tell Twice an instruction or fact; active at once (`--global`: every workspace) |
| `twice approve <id>` | confirm a lesson or policy (rewrite, block and proactive steer need it) |
| `twice off <id>` | turn a lesson, policy or fact off |
| `twice forget <id>` | ignore its evidence so far; it re-forms only from later evidence |
| `twice correct <id> "<text>"` | replace it with your own instruction |
| `twice mcp` | MCP server on stdio for agents: `recall`, `why`, `teach` and `report_outcome` (agent-relayed: candidates only, never promotes) |
| `twice install`, `twice uninstall` | add or remove Twice's hooks in Claude Code's `~/.claude/settings.json` (`--settings`, `--dry-run`; needs `pnpm build`; uninstall from a terminal only) |
| `twice report` | real compliance from your own ledger: followed / ignored per level, deny compliance vs the lab's assumed 0.95, false denies (`--json`) |
| `twice bench` | the three-arm Learning Lab benchmark (`--seeds`, `--days`, `--compliance`) |
| `twice demo` | the narrated, seeded run above |

From source: `node src/cli.ts <command>` (Node 22.18+). Everything runs locally; nothing leaves your machine (the one opt-in exception is `bench --live`, which sends simulated lab sessions to mem0 and Supermemory to record a comparison). Teaching and governance speak for you only from a terminal: with stdin not a TTY, governance is refused and `teach --yes` records a candidate.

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
