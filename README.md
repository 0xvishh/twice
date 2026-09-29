# Twice

AI coding agents make the same mistakes over and over, and nothing turns a failure into a change in behavior. Twice reads what your agents actually did, finds the mistakes they keep repeating and the fixes they keep rediscovering, and (soon) makes sure those mistakes don't happen a third time.

> **Status: pre-alpha.** Only `twice scan` exists, and only for Claude Code. Expect breaking changes.

## Try it

```sh
git clone https://github.com/vishruthsk/twice && cd twice
pnpm install && pnpm build
node dist/cli.js scan
```

`twice scan` reads your Claude Code transcripts (`~/.claude/projects`) and prints:

- **Rediscovered fixes**: the same failure solved the same way in several sessions. Your agent had to work it out again each time.
- **Said twice**: corrections you've had to repeat across sessions.
- **Repeated failures**: error signatures that recur across sessions, with how often they were recovered and roughly what they cost.
- **Waste**: blind retries, interrupts, rejected tool calls, and tokens spent inside failure episodes.

Every finding also becomes a *candidate lesson* (`twice scan --json`): a hypothesis, the evidence behind it, and the action it suggests. Nothing is enforced yet.

| Option | |
|---|---|
| `--path <dir>` | transcripts root (default `~/.claude/projects`) |
| `--min-sessions <n>` | sessions a pattern must appear in (default 3) |
| `--share` | mask quotes and names so you can post the output |
| `--json` | full output, including candidate lessons |

## Principles

- **Local-first.** Transcripts never leave your machine. No telemetry, no account.
- **Read-only until you say otherwise.** Scanning changes nothing. Future guards install only with explicit approval and are removable in one command.
- **Fail open.** A Twice hook that crashes or times out never blocks your agent.
- **Glass box.** Every lesson shows why it exists, where it applies, and how to turn it off.
- **Outcomes, not vibes.** Lessons come from what actually happened (errors that cleared, fixes that stuck, corrections you made), and their effect is measured.

## Roadmap

1. **See**: `twice scan` (now).
2. **Guard**: turn approved lessons into Claude Code hooks that rewrite, steer, or block, starting in shadow mode.
3. **Learn**: the loop runs by itself: propose, shadow, promote, re-check, retire.
4. **Everywhere**: Codex and other agents, plus an MCP server for tools without hooks.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE)
