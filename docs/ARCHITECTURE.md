# Twice architecture

Twice is an **experience layer** for AI agents: it observes what agents do, works out what actually caused failures and what actually fixed them, verifies that against the evidence, and changes the next agent's behavior at the weakest intervention level that works. It then measures whether behavior got better.

The unit Twice learns from is not a "memory". It is an **episode**: an intent, the actions taken, what was observed, what failed, who intervened, what resolved it, and what it cost.

> Goal: beat conventional memory systems (store text, retrieve by similarity, inject as context) on **behavioral learning**: fewer repeated mistakes, retries, tokens and human interventions, without learning false or stale lessons. Every claim is measured in the Learning Lab against a no-memory baseline and a conventional-memory baseline on identical task seeds.

## The loop

```
 runtime adapters (Claude Code, Codex, lab, MCP, SDK)
        │  canonical events
        ▼
 L0 LEDGER ── append-only, immutable, provenance on every event
        │  segment
        ▼
 L1 EPISODES ── intent · attempts · failures · interventions · resolutions · outcome · cost
        │  extract incidents (failure → … → resolution)
        ▼
 CANDIDATES ── causal hypotheses: condition · cause · failed action · resolution · outcome · scope
        │  verify: contrastive evidence over the ledger, outcomes after delivery
        ▼
 L2 SEMANTIC (facts, preferences) · L3 PROCEDURAL (procedures) · L4 CAUSAL (lessons, hypotheses)
        │  compile
        ▼
 L5 POLICY ── situation matcher + intervention level + message, with its basis
        │  retrieve for the current situation, smallest useful set
        ▼
 INTERVENE ── observe · explain · context · steer · rewrite · validate · block
        │  observe the next outcome (the loop closes here)
        ▼
 EVIDENCE ── belief, applicability, freshness update; lifecycle transitions; decay
```

Every arrow is deterministic code except where noted in LEARNING_MODEL.md (an optional LLM may *propose* phrasing or causes; it can never promote).

## Layers

| Layer | Question | Objects | Properties |
|---|---|---|---|
| L0 Ledger | What happened, exactly? | `Event` | immutable, append-only; forget/correct are *new* events; derived state rebuilds from it |
| L1 Episodic | What was the agent trying to do, and how did it go? | `Episode`, `Incident` | derived from L0; references event ids; carries cost |
| L2 Semantic | What is true? | `Fact`, `Preference`, `Entity` | bi-temporal (`validFrom/validTo` vs recorded time), scope, supersession, contradiction |
| L3 Procedural | How do we do this? | `Procedure` | ordered steps + preconditions + cost stats + alternatives |
| L4 Causal | What tends to happen when we do X here? | `Lesson`, `Hypothesis` | condition → cause → failed action → resolution → outcome; evidence dimensions; lifecycle |
| L5 Policy | What should the agent do or avoid? | `Policy` | situation matcher, intervention level, basis (user-taught or derived from a lesson) |

A fact is not a lesson, a lesson is not a procedure, a procedure is not a policy. They live in separate tables and connect through typed edges (GRAPH_SCHEMA.md).

## Canonical model (portability)

Runtimes are adapters. Each one normalizes its native trace into canonical `Event`s. An event carries:
- `runtime` (claude-code, codex, lab, mcp, sdk) and `channel` (how the event reached Twice, which decides authority)
- `agent` and `model`
- the `workspace` key
- `actor` (user, agent, tool, environment, twice), `kind` and `provenance`

Tool events carry frozen features:
- `tool_class`: shell, read, edit, write, search, fetch, mcp or agent_internal
- `action_key` such as `shell:pnpm test` or `mcp:browser/navigate`, with commands unwrapped from `bash -lc`
- `outcome`, `exit_code`
- normalized error, `cause_class` and `cause_detail`

A lesson learned in Claude Code therefore matches the same situation in Codex. Only shell and MCP lessons transfer across runtimes; harness-internal tools stay runtime-scoped. Nothing downstream of the adapter reads a vendor format.

Delivery is the reverse: a **policy IR** (situation matcher + level + message + optional rewrite) compiled per target: Claude Code hooks at runtime, MCP tools for on-demand experience, and static exports (Agent Skills, AGENTS.md, Cursor rules) for runtimes without interception. The IR carries the evidence summary and basis so every target can explain itself.

## Retrieval: situational, smallest useful set

A `Situation` is what the agent is about to do, or just saw. It includes:
- workspace key (git remote / root commit, so worktrees and re-clones share experience)
- runtime, agent and model
- tool class and action key, plus the current error signature and cause
- intent text
- a timestamp

Retrieval depends on **when** it runs:

| moment | candidates | never |
|---|---|---|
| `post_failure` | exact (action key, cause class, cause detail) lookup | FTS, graph walks |
| `pre_action` | compiled snapshot keyed by (tool class, action key); decisions only (deny / rewrite) | context (it would arrive after the call ran) |
| `prompt` | FTS5 over user policies and facts, with a relevance floor (≥ 2 query terms matched, bm25 below a lab-calibrated cutoff); active proactive lessons for the workspace | anything below the floor |
| `session_start` | active user policies, current facts, proactive lessons (`base_rate ≥ 0.3`) for this workspace and runtime | lessons without proactive evidence |

Results are filtered by lifecycle state, scope and validity, and ranked by `value × belief × freshness × applicability`. They are capped at 3 items and 600 characters per event (1,500 at session start).

No embeddings in the core. The lab measures whether exact situational keys plus FTS meet the precision bar. The retrieval interface accepts a semantic scorer if measurement says it's needed.

## Intervention levels and timing (weakest that works)

Levels, weakest first:
- `observe`: shadow; record would-have-fired
- `explain`: only via `twice why`
- `context`: inject a short lesson
- `steer`: deny with the verified resolution; the agent retries
- `rewrite`: change the action in transit; read-only tools only
- `validate`: probe a precondition, deny only if unmet (safe lessons, from tentative on; the probe is the evidence). Probes check only what they can see locally (a loopback port, a path in the workspace, `/usr` or `/opt`, a project's tool dirs, a regular `.env`) and fail open otherwise
- `block`: irreversible danger templates only

Rewrite and block require approval.

**Timing is part of the policy.** The default is **post_failure**: "known issue here; resolved N times by R". It needs no prediction, because the failure was observed. Proactive delivery (session start, prompt, pre_action) requires evidence that the failure is common (`base_rate`) or a live probe that confirms the condition. An unverified lesson (two independent units, common failure) speaks up front only on a prompt from which the ledger predicts the task runs the failing action, worded "not yet verified", and withdraws on the first sign the prediction wasn't needed (LEARNING_MODEL §6, §7). Levels **escalate on evidence**: an actionable context delivery that the agent ignored and then failed on becomes a steer. They never escalate on frequency.

**Closing the loop honestly.** Every hook output carries a `[twice:<id>]` marker. When the transcript is ingested, results carrying that marker are **censored**: they are Twice's own interventions, not observations of the world, and never count as evidence. A deterministic 10% holdout and environment probes keep the "what happens without Twice" side of the comparison alive, so lessons can still go stale.

## Hooks (Claude Code)

- **Entry point:** `dist/hook.mjs` (the compiled `src/hook.ts`; not bundled: it loads the other `dist/` modules, and only when a call needs them), no TypeScript at runtime. `twice install` writes `<node> --disable-warning=ExperimentalWarning <dist>/hook.mjs hook <Event> 2>/dev/null || true` for six events (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop), timeout 5 s, so a moved checkout or node still fails open in the shell. A symlinked settings file is changed at its target, with its mode kept.
- **Pre-action reads a compiled snapshot** (`$TWICE_HOME/hook-index.json`, written atomically after each derivation): a call no lesson in its workspace could be about returns without loading the pipeline or opening SQLite. Otherwise decide() runs; its only writes are spool rows (per-session bookkeeping), and a spool write that finds the db locked is dropped while the decision stands.
- **Matchers:** not yet generated from the snapshot: `twice install` writes entries with no matcher, and the snapshot path above answers most calls (a missing snapshot falls back to full decide()).
- **Writes:** the transcript is the only writer of observed events. Hooks append intervention events and the prompt (attested only once the session's own transcript has the same line, THREAT_MODEL). A prompt whose event can't be stored (db locked past 250 ms) says nothing, not "noted".
- **Stop:** ingests the new tail of the session's own transcript (`$CLAUDE_CONFIG_DIR/projects/*/<session_id>.jsonl` and its `subagents/`, regular files only, at most 4 MB per Stop) and returns; a detached `hook.mjs derive` process derives it (L1 for the changed sessions, then the L2-L5 fold) and rewrites the snapshot. Derivation computes from a read snapshot outside the write lock and holds it only to write.
- **Budgets:** pre-action p95 ≤ 80 ms on the snapshot path, ≤ 120 ms when decide() runs; other events ≤ 300 ms; Stop ≤ 1 s. Timeout 5 s, fail open (a locked db gives up after 250 ms). Measured (`test/hook/latency.test.ts`: the installed command via `sh -c`, 30 runs each, a 5k-object ledger): PreToolUse snapshot path p50 54-68 / p95 71-83 ms; PreToolUse with decide() p50 112-126 / p95 137-150 ms (over: Node start and module load); PostToolUse p95 122-172; PostToolUseFailure p95 129-159; UserPromptSubmit p95 119-155; SessionStart p95 118-144; Stop (a 2k-line tail) p95 267-690 ms; Stop after one more call in a 4,000-call session p50 191-319, max 408 ms (ranges over several runs on a shared, loaded box). The detached derivation of that session on this ledger takes seconds (O(session) L1 plus the O(ledger) fold); nothing waits for it.
- **Verified against the real Claude Code** (2.1.285, `claude -p` with `CLAUDE_CONFIG_DIR` and `TWICE_HOME` in scratch dirs): all six entries fire; the prompt hook's copy of a typed instruction is corroborated by the real transcript line and becomes an active policy, delivered at the next SessionStart; Stop resolves the real transcript path and ingests it; the detached derivation runs; a failure seen fixed in one session gets a post-failure hint (additionalContext) in the next, the agent followed it, and `twice report` counted it (post-failure hint: 1 delivery, followed 1, A succeeded after). Not yet seen live: a pre-action deny (it needs a verified lesson or a probe-gated one), subagent transcripts, Windows.

## Learning Lab and the three-arm benchmark

The lab simulates multi-domain environments with hidden conditions: coding, databases, APIs, filesystems, deployment, support workflows and generic tools. Simulated agents (different models, strategies and mistake rates, on different runtimes) work tasks across simulated days, with environment changes, transient errors, wrong fixes, expensive workarounds and injected malicious text.

Lab and reality share the pipeline. The simulator writes Claude Code-format transcripts that the **real adapter** ingests at Stop, and it calls **the same decision function the hook wraps**, with the same JSON in and out. It honors real timing: pre-action context is visible only after the call, a deny costs a model turn, and learning happens at Stop. Compliance per level is a parameter, reported at several settings.

The same task seeds run under three arms:
1. **no memory**
2. **conventional memory**: text extracted from the conversation and from observed fixes, top-k by similarity to the prompt, injected at session start and on each prompt, with no verification or decay
3. **Twice**

Twice has to beat arm 2 on behavior (BENCHMARK.md).

## Trust invariants

1. **Provenance tiers are hard, and authority needs a channel.** Every event records its `channel`. User authority requires an attested channel: the live prompt hook or the CLI on a TTY. Backfilled transcript text is `user-said-unattested`, and MCP/SDK teaching is `agent-relayed`: both are candidates only. Text the agent *read* never creates knowledge. An LLM may propose; only evidence promotes.
2. **Learned policies only narrow.** Resolutions are safety-classified: bypass flags, privilege escalation, destructive commands, remote-code execution and weakened security settings are capped at `explain` forever and never exported. Getting past any denial (permission, classifier, sandbox, proxy, hook) is never a lesson. A rewrite never auto-approves a non-read-only tool.
3. **Other agents' experience is a prior, not an authority.** It gives a capped prior in a new (workspace, runtime) cell and may produce a post-failure hint immediately: from another workspace once verified there, from another runtime of the same workspace (the same environment, another agent) from any deliverable cell, worded as unverified, and then the new cell starts at tentative on its own outcomes. Stronger levels need that cell's own outcomes, with one exception: a validate from another runtime's cell of the same workspace, where the live probe or the workspace's own record, not the other agent, is the evidence (LEARNING_MODEL §7).
4. **Frequency is not truth.** Promotion requires held-out, independent, contrastive evidence on recovery attempts.
5. **The ledger is immutable.** Forget, correct and approve are appended events anchored to immutable event ids; derived state is rebuilt from the ledger. Purge redacts content but keeps a derivation skeleton.
6. **Twice never learns from itself.** Its own interventions are censored from evidence.
7. **Fail open.** Any hook error, timeout or missing store leaves the agent's action unchanged.
8. **Local only by default.** No telemetry. Secrets are redacted before storage.

## Storage

One SQLite file (`node:sqlite`, WAL, FTS5), `$TWICE_HOME/twice.db`. The ledger table is append-only; all other tables are derived and can be dropped and rebuilt (`twice rebuild`), which a property test checks for equivalence. Graph traversal is adjacency tables + recursive CTEs with bounded depth. No server, no runtime dependencies. The `Store` interface isolates SQL so a server backend can replace it for teams.

Performance budgets: pre-action p95 ≤ 80 ms including process start, with no database opened (snapshot), ≤ 120 ms when a lesson matches (see Hooks); post-failure ≤ 300 ms; retrieval < 10 ms at 10k objects; incremental ingest of a session tail < 100 ms; no LLM call on any hook path.

## Code layout

```
src/events.ts            canonical Event (L0 contract)
src/adapters/            claude-code, lab (codex later)
src/ledger/              append-only ledger, invalidation events
src/experience/          episode + incident segmentation (L1), costs
src/knowledge/           typed stores for L2–L5, edges, evidence, lifecycle, rebuild
src/learn/               candidate extraction, contrastive verification, evidence model, decay, consolidation
src/retrieve/            situation → candidates → rerank → budget
src/intervene/           policy IR, levels, templates, compile targets (hooks, MCP, exports)
src/lab/                 Learning Lab: environments, simulated agents, arms, benchmark, demo
src/cli.ts, src/commands/
```

## Documents

- LEARNING_MODEL.md: how candidates are formed, verified, scored, promoted, decayed.
- GRAPH_SCHEMA.md: tables, edge semantics, rebuild guarantees.
- VERIFICATION.md, BENCHMARK.md (Phase 2): the lab and the three-arm benchmark.
- THREAT_MODEL.md: adversaries, attack surfaces and the defenses that are enforced in code.
