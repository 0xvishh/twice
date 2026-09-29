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

Runtimes are adapters. Each one normalizes its native trace into canonical `Event`s: `runtime` (claude-code, codex, lab, mcp, sdk), `agent` and `model`, `workspace`, `actor` (user, agent, tool, environment, twice), `kind`, and `provenance`. Nothing downstream of the adapter reads a vendor format.

Delivery is the reverse: a **policy IR** (situation matcher + level + message + optional rewrite) compiled per target: Claude Code hooks at runtime, MCP tools for on-demand experience, and static exports (Agent Skills, AGENTS.md, Cursor rules) for runtimes without interception. The IR carries the evidence summary and basis so every target can explain itself.

## Retrieval: situational, smallest useful set

A `Situation` is what the agent is about to do or just saw: workspace, runtime, agent, tool, action pattern (normalized command / tool + primary input), current error signature, intent text, files, entities, time.

1. **Candidate generation** (bounded, indexed): exact trigger match on (tool, action key); error-signature match; FTS5/BM25 over policy and fact text for intent; one-hop graph expansion from the workspace and touched entities.
2. **Filtering**: lifecycle state (only `active`, or `shadow` for observation), scope (workspace/runtime/agent), temporal validity (`validTo` unset, not tombstoned).
3. **Reranking**: `applicability × belief × freshness × specificity`, then a token budget. Default at most 3 items, 600 characters of injected context per event, 1,500 at session start.

No embeddings in the core: the lab measures whether lexical + causal + graph retrieval meets the precision bar. The retrieval interface accepts a pluggable semantic scorer if measurement shows it's needed.

## Intervention levels (weakest that works)

`observe` (shadow: record would-have-fired) → `explain` (only via `twice why`) → `context` (inject a short lesson) → `steer` (deny with the verified resolution; agent retries) → `rewrite` (change the action in transit; read-only tools or approved templates only) → `validate` (check a precondition, deny if unmet) → `block` (irreversible danger only).

Levels **escalate on evidence**: a lesson delivered as context that the agent ignored and then failed on is escalated to steer. They never escalate on frequency alone. Rewrite and block need human approval unless they are shipped safety templates the user enabled.

## Trust invariants

1. **Provenance tiers are hard.** Only `user` statements and `environment`/`tool` outcomes create knowledge. Text the agent *read* (web pages, files, tool output prose) never creates a policy. An LLM may propose; only evidence promotes.
2. **Learned policies only narrow.** No policy grants permissions, auto-approves a risky call, or encodes a way around a denial.
3. **Other agents' experience is a prior, not an authority.** A lesson from agent A starts at `candidate` for agent B's runtime until B's own outcomes confirm it (or it's scoped universal by evidence across runtimes).
4. **Frequency is not truth.** Promotion requires contrastive evidence (failure without the resolution, success with it), not repetition.
5. **The ledger is immutable.** Forget/correct append invalidation events; derived state is rebuilt. `--purge` redacts raw payloads (for secrets) and records that it did.
6. **Fail open.** Any hook error, timeout or missing store leaves the agent's action unchanged.
7. **Local only by default.** No telemetry. Secrets are redacted before storage.

## Storage

One SQLite file (`node:sqlite`, WAL, FTS5), `$TWICE_HOME/twice.db`. The ledger table is append-only; all other tables are derived and can be dropped and rebuilt (`twice rebuild`), which a property test checks for equivalence. Graph traversal is adjacency tables + recursive CTEs with bounded depth. No server, no runtime dependencies. The `Store` interface isolates SQL so a server backend can replace it for teams.

Performance budgets: pre-action decision p95 < 150 ms including process start; retrieval < 10 ms at 10k objects; incremental ingest of a session tail < 100 ms; no LLM call on any hook path.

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
- THREAT_MODEL.md (Phase 3): adversarial model and defenses.
