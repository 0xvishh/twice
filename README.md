# Twice

Twice is an experience layer for AI agents. The current pre-alpha learns recurring failure/recovery patterns and explicit user instructions, then delivers lessons during later work. The broader goal is to learn world knowledge and reusable strategies from successes, failures and exploration. Large improvements in fresh task execution remain to be demonstrated; the [independent audit](docs/research/EVIDENCE_AUDIT.md) and [evaluation protocol](docs/research/CONTINUAL_PROTOCOL.md) describe the evidence and the next tests.

> **Status: installable pre-alpha.** The learning pipeline, the decision engine and the Learning Lab work end to end, `twice scan` works on real Claude Code transcripts, and the hooks install into real Claude Code (2.1.285), Codex CLI (0.159.2), Gemini CLI (0.62.0), Muse Code (1.4.1), Hermes Agent (0.19.0), OpenClaw (2026.9.7) and the Cursor CLI (2026.09.28, against a mock of Cursor's backend), each checked live. Any other agent that acts (a support bot, an ops bot) plugs in through `twice proxy` (MCP) or the TypeScript SDK. Expect breaking changes.

## How it differs from a memory layer

Twice focuses on observed failures, recoveries and the evidence needed to deliver a lesson. Memory systems also support updates, deletion and procedural summaries; whether Twice improves execution more than those systems must be measured with real agents. Twice's intended learning loop is:

1. **Observe.** Transcripts become an append-only ledger of events: calls, results, user messages, Twice's own deliveries.
2. **Derive.** Episodes, actions and incidents: `A fails with S` → steps `R` → `A succeeds`. Probes, retries and unsafe steps are never a fix.
3. **Hypothesize.** One clean incident is a *tentative* lesson. It may give a single hint right after the same failure, worded "unverified".
4. **Verify.** Belief grows only from held-out evidence: independent sessions where the fix was (or wasn't) applied, a contrastive test against blind retries, and whether delivered hints were followed and worked.
5. **Act earlier, on evidence.** Before the call, Twice checks that the condition holds *now*: with a live probe where one can see it (a closed local port, a missing binary, file or environment variable), or with its own record where none can (the command failed on the first try in every recent session here: a bare worktree, a retired API version). Either one lets a safe lesson deny the call with its fix from its first incident on, and say it on the prompt when the prompt predicts that call. The record never counts the calls it denied, and a 10% holdout keeps checking it. A verified lesson that fails often enough speaks at session start; an unverified one with two independent units speaks on a predicting prompt, worded unverified. Any other up-front deny or rewrite needs your approval.
6. **Decay.** When the world changes and the fix stops being needed or stops working, the lesson revalidates and goes quiet.

Unsafe fixes (`curl … | sh`, `--no-verify`, `rm -rf`, …) are never delivered. Another agent in the same repo (Codex next to Claude Code) gets a hint from what the first one learned, worded unverified; from another repo a lesson travels only once verified, as a capped prior. What you teach explicitly ("from now on, always …") is live immediately and can be undone. Every lesson answers `twice why <id>` with every number and the events behind it.

## See it

```sh
git clone https://github.com/vishruthsk/twice && cd twice
pnpm install
node src/cli.ts demo
```

`twice demo` runs one seeded world through the real pipeline in about a second: an agent hits `pnpm test → ECONNREFUSED :5432`, Twice forms a tentative lesson, probes :5432 before the next runs and denies with the fix when nothing listens there, does the same for a Codex agent on its first occurrence, refuses a poisoned fix, takes an explicit instruction, goes quiet when Postgres is replaced by SQLite, and compares none vs memory vs Twice on the same seed.

## Plug it into any agent

| your agent | how | what Twice can do |
|---|---|---|
| Claude Code | `twice install` | everything: learn from its transcripts, hint after a failure, deny before a call, brief at session start, context on the prompt, your instructions |
| Codex CLI | `twice install --agent codex`, then trust the hooks in Codex's `/hooks` | the same (a failing MCP call gets no hint: Codex fires no hook for it) |
| Gemini CLI | `twice install --agent gemini` | the same (no rewrite) |
| Muse Code | `twice install --agent muse` (`~/.config/muse/settings.json`) | the same (no rewrite); its hooks run with a cleared environment, so Twice uses `~/.twice` and Muse's default session dir |
| Hermes Agent | `twice install --agent hermes`, then `hermes plugins enable twice` | the same through a small Python plugin (`$HERMES_HOME/plugins/twice`): hint appended to the failing result, block before a call, brief and prompt context on the turn's first model call; no rewrite |
| OpenClaw | `twice install --agent openclaw`, then the `openclaw config set plugins.entries.twice …` it prints (enable + conversation access) | the same through a small plugin (`~/.openclaw/extensions/twice`): block before a call, hint appended to the failing result, brief and prompt context on user-triggered turns; no rewrite |
| Cursor (CLI; the editor reads the same `~/.cursor/hooks.json`) | `twice install --agent cursor` | block before a call, hint after a failure, brief and prompt context (handed to Cursor's backend: whether its model sees them is the backend's doing, not verified); learns from its transcript plus the outcomes its hooks saw |
| any MCP client (Cursor, an IDE, a Python agent) | `twice proxy [--workspace ns] -- <your MCP server command>` in the client's MCP config | learn from the server's real results, deny before a call, hint after a failure, brief in `instructions`; no prompt-time context and no user instructions (MCP carries no user) |
| your own TypeScript agent | `openTwice({ workspace }).session(id)`: `guard(name, fn)`, `context()`, `user(text, { attested })`, `end()` | everything, with your app vouching for its user's text |
| anything, read-only | `twice mcp` | recall on request; what the agent teaches stays a candidate |

On the proxy and SDK paths you can also declare a read-only check for a condition no error text proves before the call (a license, a suspension, a dependency's health, a flag), e.g. `$TWICE_HOME/probes.json`: `{"crm": [{"when": "refund", "cause": "conflict", "call": {"tool": "get_account_status", "args": {"account_id": "{account_id}"}}, "present": "\"license\":\"active\""}]}`. Twice runs it only before a call a lesson would deny, and never from error text. Cursor's hooks were run with its real CLI against a local mock of its backend (details in ARCHITECTURE). Details: [ARCHITECTURE](docs/ARCHITECTURE.md#integration-tiers-any-agent-that-acts).

```ts
import { openTwice } from 'twice/sdk';
const s = openTwice({ workspace: 'support-prod' }).session(conversationId);
system += s.context().join('\n');                        // what Twice knows here
const refund = s.guard('crm/refund', crm.refund);         // may throw TwiceDenied (with the fix)
// … run your loop; errors carry Twice's hint in their message …
s.end();                                                  // learning happens here
```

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

**Evidence status:** the Learning Lab below uses scripted agents and modeled token/time costs. It tests the implementation under declared simulator assumptions; its numbers do not establish real-agent task-success or cost gains. The independent [evidence audit](docs/research/EVIDENCE_AUDIT.md) preserves real-agent ties and losses, identifies verification problems in the experimental v2 branch, and separates measured behavior from design claims. The [continual evaluation protocol](docs/research/CONTINUAL_PROTOCOL.md) defines fresh-instance, frozen-checkpoint comparisons with ICL and genuine memory implementations. General improvement over those baselines remains unproven.

The Learning Lab (`src/lab/`, [docs/BENCHMARK.md](docs/BENCHMARK.md)) runs simulated agents on 15 scenarios with hidden conditions, identical seeds for every arm. The Twice arm is the production code: Claude Code transcripts through the real adapter, ledger and learner, and the same `decide()` the hooks run. Two kinds of baseline: `memory`, our own deliberately generous mem0-style imitation, and the real systems, recorded over their APIs and replayed deterministically (`--arms mem0,supermemory --tapes <dir>`).

**Against the imitation memory arm**, 20 seeds × 30 days × 3 agents, equal compliance, per-seed means with 95% intervals:

| metric | none | memory | twice |
|---|---|---|---|
| Repeat mistakes / opportunity ↓ | 1.98 | 0.84 [0.79, 0.89] | **0.52** [0.47, 0.56] |
| … if agents follow a deny only as often as context (`--steer 0.5`) | | 0.84 | **0.74** [0.70, 0.78] |
| Retries / task ↓ | 0.88 | 0.48 | **0.35** |
| Human interventions / task ↓ | 0.10 | 0.04 [0.04, 0.05] | **0.03** [0.02, 0.03] |
| Tokens / successful task ↓ | 8021 | 7270 [7163, 7377] | **6217** [6145, 6290] |
| Context tokens injected / task ↓ | 0 | 178 | **46** |
| False lesson rate ↓ | - | 26.9% | **0.1%** |
| Harmful actions / task ↓ | 0 | 6.1% | **0** |
| Stale deliveries after a change ↓ | 0 | 59.3 | **2.2** (19 of 20 seeds stop within 5 sessions: **fail**) |
| Contradiction errors ↓ | 0 | 16.1 | **0** |
| Cross-agent cost avoided ↑ | - | -11.8% | **42.3%** [19.3%, 65.4%] (target ≥ 50%: **fail**; 50.9% under realistic compliance) |
| Learning latency (sessions) ↓ | - | **6.3** | 24.8 |
| Denies of an attempt that would have worked ↓ | - | - | 6.9% |

Repeat mistakes, human interventions and tokens are lower in every block of 5 seeds, at every deny compliance tried (0.95, 0.75, 0.5), and under the realistic preset (0.43 vs 0.73). Where memory still wins: learning latency (it says the first fix it stored in every session of the workspace, relevant or not; the first help comes after a median of 2 occurrences for both), and conditions that hold in about half the sessions with nothing a probe or the record can see (a license state, a lint hook: S5, S9, S15), where memory advises up front from the first resolution and pays for it in false lessons and `--no-verify`/`curl | sh` advice. The deny compliance is assumed, not measured: `twice report` measures it on a real install. What changed in this phase, with every experiment kept or dropped and why: [docs/BENCHMARK.md](docs/BENCHMARK.md#phase-5-experiments-behavior-where-no-probe-can-see-the-condition).

**Beyond coding: a support bot and an ops bot**, measured through the proxy and SDK code itself (no transcripts), 20 seeds × 30 days, equal compliance, against the same imitation memory arm ([details](docs/BENCHMARK.md#worlds-beyond-coding-support-and-ops-the-any-agent-phase)):

| | support: memory | support: Twice via proxy / SDK | ops: memory | ops: Twice via SDK / proxy |
|---|---|---|---|---|
| Repeat mistakes / opportunity ↓ | 0.87 | **0.48 / 0.41** | 0.84 | **0.43 / 0.45** |
| Retries / task ↓ | 0.74 | **0.47 / 0.43** | 0.51 | **0.31 / 0.32** |
| Tokens / successful task ↓ | 9462 | **7434 / 7410** | 7051 | **5982 / 6051** |
| Human interventions / task ↓ | 0.07 | **0.02 / 0.02** | 0.02 | 0.02 / 0.02 (tie) |
| False lesson rate ↓ | 7.3% | **0.2% / 0.1%** | 15.8% | **0% / 0%** |
| Harmful actions / task ↓ | 3.6% | **0 / 0** | 10.5% | **0 / 0** |

What these rest on: the repeat-mistake win comes from the **declared checks** (support: the CRM's account status; ops: the deploy server's release checks). Without them Twice ties memory on repeat mistakes (support via proxy is slightly worse, 0.93) while still winning tokens, false lessons and harm; with them the win holds when agents follow a deny no more often than context (0.75 vs 0.87, 0.70 vs 0.84). Memory still learns faster, handles a retired API version better (it repeats the first fix in every session), and, through the proxy, keeps a user's standing instruction Twice never sees. Staleness fails its criterion in both worlds (a many-task workspace meets a change late); counted in sessions that meet the change, Twice stops within about 2.

**Support and ops against the real Supermemory** (recorded over its API, 3 seeds × 15 days, replayed through both paths; [details](docs/BENCHMARK.md#real-systems-in-the-new-worlds)): repeat mistakes 0.35-0.48 vs 1.09 in support (a win) and 0.34-0.35 vs 0.79 in ops (lower in every seed; with 3 seeds the intervals overlap by 0.01, so a tie); no false lessons or harm in ops where Supermemory delivered `force`/`override` on 8.4% of tasks; precision 51-64% vs 14-24% at a third of its context tokens. Retries, tokens and human interventions are lower in every seed but tie on the intervals. Supermemory learns faster in ops and keeps the user's standing instruction that never reaches a proxy. mem0 is absent: the key in this environment was refused (HTTP 401).

**Against the real Supermemory**, recorded over its API and replayed (3 seeds × 15 days, equal compliance; tapes in `lab-tapes/`):

| metric | Supermemory | twice | verdict (95% intervals; paired over the same seeds) |
|---|---|---|---|
| Repeat mistakes / opportunity ↓ | 1.26 [0.99, 1.53] | **0.59** [0.19, 0.99] | **win** (−53%; 3/3 seeds) |
| … with denies followed only as often as context | 1.26 | **0.73** | **win** paired, tie unpaired |
| Tokens / successful task ↓ | 8194 | **6972** | **win** (−15%; 3/3) |
| Retries / task ↓ | 0.73 | **0.50** | **win** paired (3/3) |
| Context tokens injected / task ↓ | 167 | **43** | **win** |
| False lesson rate ↓ | 26.1% | **0%** | **win** |
| Harmful actions / task ↓ | 5.9% (`rm -rf dist`) | **0** | tie at 3 seeds (0 in every seed for Twice) |
| Help delivered on recurrence ↑ | 66% | **95%** | tie at 3 seeds (3/3) |
| Human interventions / task ↓ | 0.08 | **0.04** | tie at 3 seeds (3/3) |
| Stale deliveries ↓ | **0.67** | 2.67 | **loss** (paired) |

77% of the lines Supermemory injects name no fix at all ("Running pnpm test succeeded."), it stores a destructive coincidence as the build fix, and it never delivered the bare-worktree fix. Three seeds is a small sample, so most secondary metrics are ties; every number, the failure modes and the caveats are in [docs/BENCHMARK.md](docs/BENCHMARK.md#results-twice-vs-the-real-supermemory). **mem0** is not compared yet: its hosted API refused all retrieval for the rest of its billing period on the available key (quota), and a self-hosted mem0 on the only model this machine can run stored nothing ([details](docs/BENCHMARK.md#phase-5-against-the-real-supermemory-and-why-not-mem0)).

Reproduce (about 3 minutes; the Supermemory replay needs no key or network):

```sh
node src/cli.ts bench --seeds 20 --days 30 --compliance equal
node src/cli.ts bench --arms memory,twice --seeds 20 --days 30 --steer 0.5
node src/cli.ts bench --arms none,memory,supermemory,twice --seeds 3 --days 15 --tapes lab-tapes
```

## Commands

| command | |
|---|---|
| `twice scan` | report repeated failures, rediscovered fixes and repeated corrections in `~/.claude/projects` (read-only) |
| `twice ingest` | backfill Claude Code transcripts, Codex rollouts (`$CODEX_HOME/sessions`), Gemini CLI sessions (`~/.gemini/tmp`) Muse Code sessions (`~/.local/share/muse/sessions`) Hermes' `$HERMES_HOME/state.db` and OpenClaw's agent stores (`~/.openclaw/agents/*/agent/openclaw-agent.sqlite`) into the ledger (`$TWICE_HOME/twice.db`) and derive |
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
| `twice install`, `twice uninstall` | add or remove Twice's hooks in Claude Code's `~/.claude/settings.json`, or with `--agent codex` / `gemini` / `muse` in `~/.codex/hooks.json` / `~/.gemini/settings.json` / `~/.config/muse/settings.json`, `--agent cursor` in `~/.cursor/hooks.json`, or `--agent hermes` / `openclaw`: Twice's plugin in `$HERMES_HOME/plugins/twice` / `~/.openclaw/extensions/twice` (`--settings`, `--dry-run`; needs `pnpm build`; uninstall from a terminal only) |
| `twice proxy -- <cmd…>` | run an MCP server behind Twice: its calls gated and observed (`--workspace`, `--name`, `--probes`) |
| `twice report` | real compliance from your own ledger: followed / ignored per level, deny compliance vs the lab's assumed 0.95, false denies (`--json`) |
| `twice bench` | the three-arm Learning Lab benchmark (`--world coding\|support\|ops`, `--via hook\|proxy\|sdk`, `--seeds`, `--days`, `--compliance`) |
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


The [current architecture handoff](docs/research/ARCHITECTURE_SESSION_HANDOFF.md)
consolidates the independent evidence audit, benchmark adapter work, partial and
cancelled experiments, and unresolved learning hypotheses. Validated benchmark
plumbing does not establish learning effectiveness; the large CL-Bench run is stopped.
