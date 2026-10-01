# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

## Setup

Requires Node 22.18+ and pnpm.

```sh
pnpm install
pnpm check      # lint, typecheck, test, build: run before every PR
pnpm twice demo # run the CLI from source (a seeded run through the whole pipeline)
```

The test command runs files sequentially so the hook and decision latency checks
do not compete with other test workers. Their timing limits remain unchanged.

Source runs directly with Node's built-in TypeScript support. `pnpm build` compiles to `dist/` for publishing.

## Ground rules

- **Never commit real transcripts.** Agent logs contain code, paths, secrets and conversations. Tests build synthetic transcripts with `test/transcript.ts`. `.gitignore` blocks `*.jsonl` outside `test/fixtures/`.
- **No telemetry, no network calls** in the scanner or hooks.
- **Hooks fail open** (always exit 0, nothing on stderr) and stay dependency-free and fast (docs/ARCHITECTURE.md budgets).
- **Keep it small.** Prefer the standard library and existing code over new dependencies and abstractions.
- Every behavior change comes with a test.

## Layout

```
src/events.ts                canonical, agent-neutral event schema (v2)
src/adapters/claude-code.ts  Claude Code adapter: find + normalize transcripts
src/adapters/codex.ts        Codex adapter: rollout-*.jsonl under $CODEX_HOME/sessions (format verified on 0.159.2)
src/adapters/gemini.ts       Gemini CLI adapter: chats/session-*.jsonl under ~/.gemini/tmp
src/adapters/muse.ts         Muse Code adapter: sessions/Y/M/D/<id>/session.jsonl under ~/.local/share/muse
src/adapters/hermes.ts       Hermes Agent adapter: a session's rows in $HERMES_HOME/state.db
src/adapters/openclaw.ts     OpenClaw adapter: a session's rows in an agent's openclaw-agent.sqlite
src/adapters/cursor.ts       Cursor CLI adapter: its transcript joined with the outcomes its hooks saw
src/adapters/hooks.ts        Codex, Gemini CLI, Muse Code, Cursor, Hermes and OpenClaw hook input <-> the input decide() reads, and back
src/adapters/live.ts         the live adapter: calls observed in the call path (proxy, SDK) -> events + decide()
src/proxy.ts                 `twice proxy -- <mcp server>`: an MCP server behind Twice
src/sdk.ts                   `twice/sdk`: openTwice().session().guard/context/user/end
src/features.ts              feature extraction shared by adapters, frozen at ingest
src/ledger/                  append-only event ledger (node:sqlite)
src/experience/              L1 derivation: episodes, actions, incidents
src/knowledge/               derived tables in the ledger db, incremental derivation, rebuild
src/learn/                   L2-L5: lessons and cells, verification, policies and facts, `why`
src/intervene/               decide(): hook JSON in, hook output + intervention events out
src/lab/                     Learning Lab: worlds (coding in world.ts; worlds/support.ts, worlds/ops.ts),
                             simulator, arms (live-arms.ts: through the proxy and the SDK), `twice bench`, `twice demo`
src/detect.ts                per-transcript detection for `twice scan`
src/mine.ts                  cross-session mining for `twice scan`
src/scan.ts                  scan pipeline
src/render.ts                text / JSON output (scan, why)
src/hook.ts                  live Claude Code hook entry (built to dist/hook.mjs, which loads the
                             other dist/ modules); `hook <Event>`, and `derive` detached after Stop
src/plugins.ts               Twice's in-process plugins for Hermes Agent (Python) and OpenClaw (JS), written by install
src/install.ts               `twice install|uninstall [--agent codex|gemini|muse|cursor|hermes|openclaw]`: Twice's hook entries in the agent's config
src/report.ts                `twice report`: real compliance from the user's own ledger
src/mcp.ts                   `twice mcp`: stdio MCP server (recall, teach, why, report_outcome)
src/commands/govern.ts       teach, approve, off, forget, correct, lessons, status
src/cli.ts                   command line
test/<area>/*.test.ts        node:test, synthetic transcripts only
test/hook/                   the hook through its real process: contract, fail-open, adversarial
                             input, install/uninstall, latency of the installed command
```
New agents get a new adapter that emits the same events; nothing downstream should need to change.

## Commits

Use short imperative subjects ("Add Codex adapter"). By contributing you agree your work is licensed under Apache-2.0.
