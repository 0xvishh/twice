# Graph schema

One SQLite database. **The ledger is the only source of truth.** Everything else is derived and can be dropped and rebuilt, and a test proves the rebuild is equivalent.

## Design rules

1. **Everything that changes state is an event.** That covers agent actions and tool results, user messages, *and* Twice's own interventions and every human governance action: teach, correct, forget, approve, off. Rebuild replays governance too.
2. **Logical time.** Learning computations use the timestamp of the latest event processed, never the wall clock. Same ledger ⇒ same derived state.
3. **Deterministic ids.** Derived ids are hashes of their natural keys (`l-` + sha256(key)), so they're stable across rebuilds and machines.
4. **No edge without a reader.** Every edge type below names the code path that consumes it. If nothing reads an edge, it isn't stored.

## L0: ledger

```sql
events(
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,  -- total order
  id         TEXT UNIQUE NOT NULL,               -- adapter id; dedupes re-ingest
  ts         TEXT NOT NULL,                      -- event time (ISO)
  session_id TEXT NOT NULL,
  runtime    TEXT NOT NULL,   -- claude-code | codex | lab | mcp | sdk | cli
  agent      TEXT,            -- e.g. claude-code, lab:agent-b
  model      TEXT,
  workspace  TEXT,            -- project root
  actor      TEXT NOT NULL,   -- user | agent | tool | environment | twice
  kind       TEXT NOT NULL,   -- user_message | tool_call | tool_result | usage | interrupt
                              -- | intervention | outcome_report | teach | correct | forget
                              -- | approve | off | purge
  provenance TEXT NOT NULL,   -- user-said | agent-action | observed-outcome | read-content
                              -- | twice | llm-proposed
  sidechain  INTEGER NOT NULL DEFAULT 0,
  payload    TEXT NOT NULL,   -- JSON; secrets redacted before insert; tool output capped at 4 KB
  purged     INTEGER NOT NULL DEFAULT 0
)
```

SQLite triggers make it append-only: `DELETE` is forbidden, and `UPDATE` is only allowed as `purge`, which sets `payload = '{"purged":true}'`, `purged = 1` and nothing else. The purge itself is appended as a `purge` event naming the redacted ids.

## L1: experience

```sql
episodes(id, session_id, runtime, agent, model, workspace, intent, started_at, ended_at,
         outcome, outcome_signals JSON, cost JSON, first_seq, last_seq)
incidents(id, episode_id, tool, action_key, signature, cause_class, cause_detail,
          resolution_kind, resolution_key, resolution_detail, failed_attempts, denied,
          interventions JSON, cost JSON, event_ids JSON, ts)
```

## L2–L5: knowledge (separate tables, not one memory table)

```sql
entities(id, kind, name, UNIQUE(kind, name))          -- workspace, tool, service, file, person
facts(id, kind /* fact | preference */, subject, value, workspace, authority, confidence,
      valid_from, valid_to, recorded_at, state)
lessons(id, key UNIQUE, workspace, runtime, tool, action_key, cause_class, cause_detail,
        signature, resolution_kind, resolution_key, resolution_text,
        state, level, approved, belief, necessity, freshness, value,
        counts JSON /* a,b,c,d, hits, misses, followed_*, ignored_*, sessions, agents */,
        formed_at, last_evidence_at)
policies(id, basis /* user | lesson */, basis_id, text, level, trigger JSON, scope JSON,
         state, authority, verification)
procedures(id, name, steps JSON, preconditions JSON, cost JSON, state)   -- Phase 3
hypotheses(id, statement, cause_class, workspace, support JSON, state)    -- Phase 3
evidence(object_id, dimension, event_id, episode_id, session_id, agent, runtime, weight, ts,
         UNIQUE(object_id, dimension, event_id))
interventions(id, policy_id, event_id, session_id, level, mode /* live | shadow */, outcome)
changes(seq, ts, object_id, action, from_state, to_state, reason)      -- audit, rebuildable
tombstones(object_key, event_id)                                         -- from forget events
fts(object_id, text)                                                     -- FTS5 over lessons, policies, facts
```

## Edges

`edges(src, type, dst, weight, valid_from, valid_to, event_seq, PRIMARY KEY(src, type, dst))`

| type | from → to | meaning | read by |
|---|---|---|---|
| `occurred_in` | incident → episode | the incident happened during this episode | `why` (session list), episode cost roll-ups |
| `learned_from` | lesson/policy/fact → incident or event | where the knowledge came from | `why`, provenance checks, forget cascades |
| `derived_from` | policy → lesson, hypothesis → lesson | a behavior directive and its evidence basis | lifecycle (policy follows lesson state), `why` |
| `applies_to` | lesson/policy/fact → entity (workspace, tool, file) | scope anchor | retrieval candidate generation |
| `caused_by` | lesson → entity (service, dependency) | the condition behind the failure | retrieval ("what depends on postgres"), invalidation when the entity changes |
| `resolved_by` | lesson → procedure | a multi-step resolution | procedural retrieval (Phase 3) |
| `verified_by` | lesson → episode | an episode whose outcome confirmed it after delivery | `why` ("worked 4 times"), belief |
| `invalidated_by` | lesson/fact → event | a correct/forget/env-change event that undercut it | lifecycle, `why` |
| `supersedes` | fact → fact, lesson → lesson | the newer replaces the older (older gets `valid_to`) | temporal filtering in retrieval |
| `contradicts` | lesson ↔ lesson, fact ↔ fact | incompatible claims, both kept | consolidation, `why`, belief |
| `alternative_to` | lesson ↔ lesson | same condition, different resolution | cost-aware choice (value) |
| `depends_on` | policy/lesson → fact | relies on this fact; a fact change triggers revalidation | lifecycle |
| `about` | fact → entity | subject anchor | retrieval |

Traversal is bounded: depth ≤ 2 on hook paths, ≤ 3 in `why`/consolidation, using indexed recursive CTEs.

## Rebuild guarantee

`rebuild()` drops every derived table and replays `events` in `seq` order through the same pipeline: segmentation, incidents, learning, governance, lifecycle. The canonical dump of derived state (sorted rows, computed timestamps excluded) must equal the dump before the rebuild. This is property-tested on the Learning Lab's generated ledgers.
