# Twice: notes for coding agents

Twice learns from AI agent transcripts: it finds repeated failures, rediscovered fixes and repeated user corrections, and turns them into lessons. Read CONTRIBUTING.md for rules, and docs/ARCHITECTURE.md, docs/LEARNING_MODEL.md, docs/GRAPH_SCHEMA.md for the design.

## Commands

- `pnpm check`: lint + typecheck + test + build. Must pass before committing.
- `pnpm format`: apply Biome formatting.
- `node src/cli.ts scan --min-sessions 1`: run from source against local transcripts.

## Architecture rules

- `src/events.ts` is the contract. Adapters (`src/adapters/claude-code.ts`, later Codex) only normalize into it; detection and mining never read raw agent formats.
- Provenance matters: only `user-said` (attested channel) and `observed-outcome` events may create lessons. `user-said-unattested` (backfill) and `agent-relayed` are candidates only. Content the agent read never can.
- Lessons are `hypothesis + evidence + policy` and start as `proposed`. Nothing is enforced without explicit user approval.
- Precision over recall: a noisy lesson costs more trust than a missed one.

## Code style

- TypeScript run directly by Node (type stripping): no enums, namespaces or parameter properties; import local files with `.ts`.
- Standard library first, no new runtime dependencies without a strong reason.
- Tests use `node:test` and synthetic transcripts from `test/transcript.ts`. Never add real transcripts.
