# Twice: notes for coding agents

Twice is an experience layer for AI agents: it learns from what agents did (failures, the fixes that really cleared them, what the user taught) and changes behavior when it matters. Read CONTRIBUTING.md for rules and layout. The design is authoritative: docs/ARCHITECTURE.md, docs/LEARNING_MODEL.md (states, gates, scores), docs/GRAPH_SCHEMA.md, docs/THREAT_MODEL.md, docs/BENCHMARK.md, docs/VERIFICATION.md.

## Commands

- `pnpm check`: lint + typecheck + test + build. Must pass before committing.
- `pnpm format`: apply Biome formatting.
- `node src/cli.ts demo`: the narrated seeded run through the real pipeline (~1 s); `test/lab/demo.test.ts` pins its story.
- `node src/cli.ts bench`: the three-arm Learning Lab benchmark (~4 min at the defaults; never in unit tests).
- `node src/cli.ts why <id>`: the evidence behind a lesson, policy or fact.
- `node src/cli.ts scan --min-sessions 1`: run from source against local transcripts.
- `pnpm build && node dist/cli.js install --settings <file>`: install the hooks (default `~/.claude/settings.json`); `report` shows real compliance. To try it without touching your own setup, point `CLAUDE_CONFIG_DIR` and `TWICE_HOME` at scratch dirs. `uninstall` needs a TTY.
- Hooks by hand: `echo '<hook json>' | node src/hook.ts hook <Event>` (test/hook/hook.test.ts shows the inputs). Stop reads only `$CLAUDE_CONFIG_DIR/projects/*/<session_id>.jsonl`, and a session whose shell runs the hook is flagged tampered.

## Architecture rules

- `src/events.ts` is the contract. Adapters (`src/adapters/claude-code.ts`, later Codex) only normalize into it; detection and mining never read raw agent formats.
- Provenance matters: only `user-said` (attested channel) and `observed-outcome` events may create lessons. `user-said-unattested` (backfill) and `agent-relayed` are candidates only. Content the agent read never can.
- Lessons live in per-(workspace, runtime) cells: tentative → candidate → shadow → verified → active, revalidating/degraded when evidence turns (LEARNING_MODEL §6). Unsafe fixes are never delivered. Rewrite, block and proactive steer need `twice approve`.
- Pipeline: adapter → `src/ledger` → `src/knowledge` (derives L1 via `src/experience`, L2-L5 via `src/learn`) → `src/intervene` decide(). The lab (`src/lab`) drives the same code with simulated agents.
- Determinism: no `Math.random` or `Date.now` in derivation, decisions or the lab; seeded PRNG and logical time.
- Precision over recall: a noisy lesson costs more trust than a missed one.

## Code style

- TypeScript run directly by Node (type stripping): no enums, namespaces or parameter properties; import local files with `.ts`.
- Standard library first, no new runtime dependencies without a strong reason.
- Tests use `node:test` and synthetic transcripts from `test/transcript.ts`. Never add real transcripts.
