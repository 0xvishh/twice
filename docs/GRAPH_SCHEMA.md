# Graph schema

One SQLite database (`node:sqlite`, WAL, FTS5). **The ledger is the only source of truth.** Everything else is derived, can be dropped and rebuilt, and a property test proves the rebuild is equivalent.

The experience graph is a **typed property graph over typed tables**. Most relationships are foreign-key columns, which have one writer and no sync problem. A separate `relations` table exists only for relationships that can't be a column. Every relationship names its reader. Nothing is stored because graphs are fashionable.

## Rules

1. **Everything that changes state is an event.** That covers agent actions, tool results, user messages, Twice's interventions, environment snapshots and human governance (teach, correct, forget, approve, off, purge).
2. **Derivation order is a function of content:** `(lts, session_id, event_id)`. `seq` is append order, used only for dedupe and audit. `lts` = the event ts capped at ingest time + 5 min, so a future-dated event can't warp logical time (an unparseable ts gets a fixed sentinel and derivation skips the event). It depends on the event alone, so events arriving in another order (a live hook before the backfill) can't reorder a stream.
3. **Nothing derived depends on "now".** Stored state carries event timestamps (`state_since_lts`, `last_evidence_lts`). Freshness and time-based transitions (degraded for 30 days → retired) are computed at read time. The rebuild dump compares **every** column.
4. **Deterministic ids:** `prefix + first 16 hex of sha256(key_ver ‖ JSON(key tuple))`. Episode id = h(session, first event id). Incident id = h(failing call id).
5. **Governance targets immutable anchors**, never derived ids. A governance event names the ledger event that evidences the object (the failing call for a lesson, the user message for a policy or fact), plus the key and `key_ver`. Rebuild re-resolves the target under current code. Unresolvable governance is reported by `twice doctor`, never dropped silently.
6. **Features are frozen at ingest.** Derivation reads ledger feature columns and the content-free `feat` column (digests, flags, counts), not raw payloads, so capping, redaction and purge can't change what a rebuild sees. Only free text (an episode's `intent`) may change after a purge.

## L0: ledger

```sql
events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,          -- canonical id shared by hook and transcript paths (below)
  ts TEXT NOT NULL, lts TEXT NOT NULL,
  session_id TEXT NOT NULL, stream TEXT NOT NULL,   -- stream: main or subagent file
  runtime TEXT NOT NULL,            -- claude-code | codex | lab | mcp | sdk | cli
  channel TEXT NOT NULL,            -- cli-tty | hook-user-prompt | hook-tool | transcript-backfill | mcp | sdk | lab
  agent TEXT, model TEXT, workspace TEXT,
  actor TEXT NOT NULL,              -- user | agent | tool | environment | twice
  kind TEXT NOT NULL,               -- user_message | tool_call | tool_result | usage | interrupt | intervention
                                    -- | env_snapshot | teach | correct | forget | approve | off | purge
  provenance TEXT NOT NULL,         -- user-said | user-said-unattested | agent-action | observed-outcome
                                    -- | read-content | twice | agent-relayed | llm-proposed
  sidechain INTEGER NOT NULL DEFAULT 0,
  ref_call_id TEXT,                 -- tool_result/intervention -> its call
  -- frozen features (NULL when not applicable)
  tool TEXT, tool_class TEXT, action_key TEXT, cmd_norm TEXT, outcome TEXT, exit_code INTEGER,
  err_norm TEXT, cause_class TEXT, cause_detail TEXT, test_failed INTEGER, message_id TEXT, tokens REAL,
  feat TEXT NOT NULL,               -- JSON: content-free features (input/target digests, instructed-word
                                    -- and output-token digests, unsafe flag, files written/run, diff size)
  feat_ver INTEGER NOT NULL,
  payload TEXT NOT NULL,            -- JSON, secrets redacted; tool output capped to first 1 KB + last 3 KB
  purged INTEGER NOT NULL DEFAULT 0
)
```

**Canonical ids.** Both the transcript adapter and the hooks derive them from native ids:

| event | id |
|---|---|
| tool call | `{rt}:{session}:call:{tool_use_id}` |
| tool result | `{rt}:{session}:result:{tool_use_id}` |
| user message | `{rt}:{session}:user:{uuid}:{i}` |
| usage | `{rt}:{session}:usage:{message_id}:{uuid}` (one per line; derivation keeps the max per message id) |
| intervention | `twice:{session}:{tool_use_id or prompt id}:{lesson/policy id}:{hook event}` |

For runtimes with transcripts, the **transcript is the only writer** of user, tool and usage events. Hooks append only intervention and env_snapshot events. Inserts use `ON CONFLICT(id) DO NOTHING`.

**Append-only, enforced by triggers.** Set `PRAGMA recursive_triggers = ON`, otherwise REPLACE bypasses the triggers.
- `BEFORE DELETE` → abort.
- `BEFORE UPDATE` → abort, unless it's a purge. A purge flips `purged` 0 → 1 and replaces `payload` with a content-free skeleton, leaves every other column unchanged, and requires a `purge` event from `cli-tty` naming this id to exist.
- governance, intervention and env_snapshot events are not purgeable.
- The triggers guard against bugs; they are not tamper-proofing (see THREAT_MODEL.md).

## L1: experience

```sql
actions(event_id PK, session_id, stream, episode_id, ord, lts, workspace, runtime, channel, agent,
        tool, tool_class, action_key, cmd_norm, outcome, cause_class, cause_detail, err_norm,
        unit_id, censored)
  -- idx (workspace, action_key, lts), (session_id, ord), (unit_id)
episodes(id, session_id, runtime, agent, model, workspace, intent, started_lts, ended_lts, closed,
         outcome, outcome_signals JSON, cost JSON)
incidents(id, episode_id, fail_event_id, action_key, cause_class, cause_detail, err_norm,
          resolution_kind, resolution_steps JSON, resolution_key, resolved_event_id,
          safety /* safe | unsafe | read-suggested */, unit_id, failed_attempts, cost JSON, lts)
```

`actions.episode_id → episodes.id` and `incidents.episode_id → episodes.id` are the `occurred_in` edges. `unit_id` = h(workspace, floor(lts / 30 min)) is the independence edge.

## L2–L5: knowledge

```sql
facts(id, kind /* fact | preference */, workspace, subject_key, subject_text, value, authority,
      source_event_id, valid_from_lts, valid_to_lts, superseded_by, state)
policies(id, workspace, subject_key, polarity, text, level, at, authority, verification,
         source_event_id, state, state_since_lts)                 -- user-taught and correction-derived only
lessons(id, key_ver, tool_class, action_key, cause_class, cause_detail, resolution_kind,
        resolution_key, resolution_steps JSON, safety, text)         -- identity, no scope, no state
lesson_cells(lesson_id, workspace, runtime, state, level, at, approved,
             a, b, c, d, heldout_a, heldout_b, heldout_c, heldout_d,
             alpha, beta, base_rate_hits, base_rate_n,
             followed_success, followed_failure, ignored_success, ignored_failure,
             units, formed_lts, state_since_lts, last_evidence_lts, evidence_cutoff_lts,
             PRIMARY KEY (lesson_id, workspace, runtime))
exposures(lesson_id, workspace, arg, op /* >= | <= | = */, value, hits, misses,
          PRIMARY KEY (lesson_id, workspace))  -- the calls of A its condition catches here (LEARNING_MODEL §4)
checks(lesson_id, workspace, tool, args JSON, field, value, hits, misses,
       PRIMARY KEY (lesson_id, workspace, tool))  -- a read-only call whose output marked the condition (§7)
strategies(id PK, workspace, action_key, from_cmd, to_cmd, n_from, n_to, ms_from, ms_to)
                                           -- a cheaper form of a call that reached the same pass (§4)
evidence(object_id, cell_key, dimension, event_id, unit_id, runtime, lts,
         UNIQUE(object_id, cell_key, dimension, event_id))       -- discrete dimensions only
interventions(event_id PK, object_id, session_id, ref_call_id, level, at, mode /* live | shadow | holdout */,
              probe, compliance /* followed | ignored | pre_treated | unobserved | unactionable */, outcome)
relations(src, type, dst, lts, event_id, PRIMARY KEY (src, type, dst))
changes(object_id, cell_key, lts, action, from_state, to_state, reason, event_id)
fts USING fts5(text, kind UNINDEXED, object_id UNINDEXED, tokenize='porter unicode61')
```

Lesson-derived policies are **not stored**. They are compiled at retrieval time from the lesson and its cell (text template by cause class, level and timing from the cell). That keeps one source of truth.

## Relationships and their readers

| relationship | stored as | read by |
|---|---|---|
| occurred_in (action/incident → episode) | `episode_id` columns | `why` session list, cost roll-ups |
| learned_from (lesson → incidents) | `incidents` matched on lesson key | `why` evidence chain |
| verified_by (cell → delivered episodes) | `evidence` rows (`delivered_followed_success`, `shadow_hit`) | `why` ("worked 4 times"), belief |
| scope (applies_to) | `lesson_cells.workspace/runtime`, `facts.workspace`, `policies.workspace` | retrieval filter |
| supersedes (fact → fact, policy → policy) | `superseded_by` / `valid_to_lts` | temporal filtering, `why` |
| alternative_to (sibling lessons) | view `lesson_siblings` (same tool, action key, cause, detail) | value-based choice |
| contradicts (policy ↔ policy, fact ↔ fact, lesson ↔ lesson with inverse variants or a user "never R") | `relations` | delivery picks the newest; `why` shows both |
| confounded_by (lesson → lesson), Phase 3 | `relations` | candidate selection, `why` |
| depends_on (cell → env files) | `evidence` of kind `env_dependency` + env_snapshot events | revalidation |
| invalidated_by (object → governance/env event) | `changes.event_id` | lifecycle audit, `why` |

## Forget, correct, purge

- **forget** sets `evidence_cutoff_lts` on the object. All evidence at or before the cutoff is ignored, and the object can re-form only from strictly later evidence under normal thresholds. The ledger keeps the history.
- **correct** appends a user-taught policy or fact that `contradicts` the object, and sets the object's cell to degraded.
- **purge** is for secrets: it redacts raw content and keeps the derivation skeleton, so a rebuild stays equivalent. Ponytail: the normalized text columns (`cmd_norm`, `err_norm`, `cause_detail`) are part of that skeleton and survive a purge; redaction before insert is their only defense.

## Rebuild guarantee

`rebuild()` drops every derived table and derives from the ledger in derivation order. **Incremental derivation must equal batch.** New events mark their sessions dirty; dirty sessions are re-segmented, and their deterministic-id rows are deleted and reinserted. Affected lesson cells (those whose action keys or resolution keys appear) are re-folded from `actions` with indexed queries.

The property test ingests each lab ledger in 20 random session orders and chunkings, including a backfill arriving after live events, and requires a byte-equal dump against a fresh rebuild.
