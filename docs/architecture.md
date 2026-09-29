# Twice architecture

Twice is a learning layer for AI agents. It observes what agents do and what users say, learns rules, facts and lessons from **outcomes**, verifies them, delivers them in the strongest form the agent's harness allows, and proves the effect on the user's own history.

```
 Claude Code (hooks, transcripts)      any MCP agent
        │ events                             │ recall / remember / never_again
        ▼                                    ▼
 ┌──────────────────────────────────────────────────────────┐
 │ OBSERVE   src/claude-code.ts, src/detect.ts, src/mine.ts  │  transcripts + live hook events
 │ LEDGER    store.appendEvents        (append-only, raw)    │
 │ GRAPH     src/store/  nodes · edges · evidence · firings  │  SQLite (node:sqlite) + FTS5
 │ LEARN     src/learn/  extract · ingest · lifecycle · dream│
 │ DELIVER   src/deliver/ brief · jit · guards · hook · install
 │ PROVE     src/eval/    replay on held-out history         │
 └──────────────────────────────────────────────────────────┘
        │ context / steer / rewrite / block
        ▼
      the agent
```

## Data model

`src/store/types.ts` is the contract. Key ideas:

- **Ledger first.** Raw events are appended and never edited. Nodes, edges and evidence are derived and can be rebuilt. `forget()` is a real delete plus a tombstone on the key.
- **Node types:** `rule` (constraint), `fact` (true in the world, bi-temporal `validFrom/validTo`), `preference` (style), `lesson` (failure → fix, from outcomes), `skill` (procedure), `entity` (graph anchor: project, tool, file, service, person).
- **Edges** connect items to entities (`applies_to`, `about`), lessons to fixes (`fixed_by`), versions (`supersedes`), conflicts (`contradicts`) and dependencies (`depends_on`). Recall walks these.
- **Evidence** is per event with polarity; **firings** record every time a live or shadow item acted, and what happened next.
- **Changes** make the graph a glass box: every create, status change, merge, supersede and forget has a reason.

Storage: `$TWICE_HOME/twice.db` (default `~/.twice`). One SQLite file, WAL mode, FTS5 for text. No server, no network, no runtime dependencies. `node:sqlite` prints an ExperimentalWarning: suppress it (hooks must not write noise to stderr).

## Invariants (reviewers enforce these)

1. **Provenance tiers are hard.** Only `user-said` and `observed-outcome` create rules, facts, preferences or lessons. `read-content` never does. `llm-suggested` may rephrase or propose, never promote.
2. **Learned items only narrow.** Twice never grants a permission, auto-approves a risky action, or teaches a way around a denial. Getting past a permission denial is never a lesson.
3. **Nothing changes behavior silently.** Every transition is in `changes`; every firing is logged; `twice why <id>` explains any item from its evidence.
4. **Fail open.** Any hook error, timeout or missing DB = the tool call proceeds unchanged. Hooks never throw, never print to stderr on success.
5. **Precision over recall.** A noisy item costs more trust than a missed one.
6. **Local only.** No telemetry. `--share` output masks names.
7. **Rewrite only read-only tools.** `updatedInput` must be paired with `allow`, which skips the permission prompt, so rewrites are limited to Read/Glob/Grep-style tools. Shell fixes are delivered as **steer** (deny with the corrected command in the reason).

## Lifecycle (src/learn/lifecycle.ts)

| From → to | When |
|---|---|
| (new) → `live` | explicit user instruction: "remember…", "from now on…", "always…", "never…", `twice never`, MCP `never_again` / `remember` |
| (new) → `proposed` | a correction, or a failure→fix seen in ≥2 sessions |
| `proposed` → `live` | the same correction said again in another session ("never say it twice"), or user `twice approve` |
| `proposed` → `shadow` | failure→fix lesson seen in ≥3 sessions |
| `shadow` → `live` | shadow precision ≥ 0.6 over ≥3 would-have-fired checks (failure followed = hit, success followed = miss), and delivery is `context` or `steer`. `rewrite`/`block` need `twice approve`. |
| `live` → `retired` | hurt + overridden > helped over ≥4 firings; or stale 60 days; or user `twice off` |
| any → superseded | a newer fact/rule with the same subject: old gets `validTo` + `supersedes` edge |

## Delivery (src/deliver/)

Claude Code hooks, one entry point `twice hook <Event>` reading JSON on stdin:

- **SessionStart** → a brief: live rules, preferences, facts and top lessons for this project + global, ≤ 1,500 chars, each with its id.
- **UserPromptSubmit** → (1) learn from the prompt (extract rules/facts/corrections; explicit ones go live immediately, so the next turn already obeys), (2) just-in-time recall for the prompt, ≤ 3 items not already injected this session, ≤ 600 chars.
- **PreToolUse** → evaluate live and shadow items whose trigger matches: `context` (additionalContext), `steer` (deny + reason; if the agent repeats the same input after a steer, allow it and record `overridden`), `rewrite` (read-only tools only), `block` (irreversible only). Shadow items only record a firing. Built-in templates: Read path fix (unique basename in project), zsh `===` separator steer, `rm -rf` outside cwd block, browser "navigate first" steer (per-session state).
- **PostToolUse / PostToolUseFailure** → resolve pending firings (helped / hurt / shadow hit / miss) and record outcomes.
- **Stop** → incremental ingest of the transcript (byte offset in session state) so failure→fix lessons are learned during the session.

Budget: PreToolUse p95 < 150 ms including Node startup. Hooks are registered by `twice install` into `~/.claude/settings.json` with a backup, identified by their command string, removable by `twice uninstall`.

## Proof (src/eval/)

`twice eval`: split sessions chronologically (default 70/30). Learn only from the first part, then replay the rest: every tool call is run through the guards, every correction checked against learned rules.

- **Prevented failures:** a lesson fired and the call really failed with its signature.
- **False alarms:** it fired and the call succeeded.
- **Missed:** a failure whose signature had a learned lesson that didn't fire.
- **Said-twice prevented:** a later correction already covered by a learned rule.

Reports precision, prevented counts and estimated tokens saved. This is the number Twice sells.

## Module ownership

| Module | Owns | Public API |
|---|---|---|
| store | `src/store/**` | `openStore(path?)`, `Store` |
| learn | `src/learn/**` | `extractFromPrompt`, `ingestTranscripts`, `ingestSession`, `applyLifecycle`, `dream` |
| deliver | `src/deliver/**` | `runHook(event, input, store)`, `install`, `uninstall` |
| surface | `src/mcp.ts`, `src/commands/**` | MCP stdio server, CLI subcommands |
| eval | `src/eval/**` | `evaluate(root, opts)` |
| integration | `src/cli.ts`, `package.json`, README | wiring |

Tests live in `test/<module>/`, use `node:test`, synthetic transcripts from `test/transcript.ts`, and a temp `TWICE_HOME`. Never real transcripts.
