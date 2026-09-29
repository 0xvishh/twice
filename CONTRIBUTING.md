# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

## Setup

Requires Node 22.18+ and pnpm.

```sh
pnpm install
pnpm check      # lint, typecheck, test, build: run before every PR
pnpm twice demo # run the CLI from source (a seeded run through the whole pipeline)
```

Source runs directly with Node's built-in TypeScript support. `pnpm build` compiles to `dist/` for publishing.

## Ground rules

- **Never commit real transcripts.** Agent logs contain code, paths, secrets and conversations. Tests build synthetic transcripts with `test/transcript.ts`. `.gitignore` blocks `*.jsonl` outside `test/fixtures/`.
- **No telemetry, no network calls** in the scanner or hooks.
- **Hooks fail open** and stay dependency-free and fast (under 50 ms).
- **Keep it small.** Prefer the standard library and existing code over new dependencies and abstractions.
- Every behavior change comes with a test.

## Layout

```
src/events.ts                canonical, agent-neutral event schema (v2)
src/adapters/claude-code.ts  Claude Code adapter: find + normalize transcripts
src/features.ts              feature extraction shared by adapters, frozen at ingest
src/ledger/                  append-only event ledger (node:sqlite)
src/experience/              L1 derivation: episodes, actions, incidents
src/knowledge/               derived tables in the ledger db, incremental derivation, rebuild
src/learn/                   L2-L5: lessons and cells, verification, policies and facts, `why`
src/intervene/               decide(): hook JSON in, hook output + intervention events out
src/lab/                     Learning Lab: world, simulator, arms, `twice bench`, `twice demo`
src/detect.ts                per-transcript detection for `twice scan`
src/mine.ts                  cross-session mining for `twice scan`
src/scan.ts                  scan pipeline
src/render.ts                text / JSON output (scan, why)
src/cli.ts                   command line
test/<area>/*.test.ts        node:test, synthetic transcripts only
```
New agents get a new adapter that emits the same events; nothing downstream should need to change.

## Commits

Use short imperative subjects ("Add Codex adapter"). By contributing you agree your work is licensed under Apache-2.0.
