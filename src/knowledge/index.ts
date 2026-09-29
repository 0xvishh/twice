// Derived tables and the rebuild guarantee (docs/GRAPH_SCHEMA.md): L1 (actions, episodes,
// incidents) here, L2-L5 in src/learn, written next to the ledger in the same db file. Everything
// can be dropped and re-derived from the ledger; incremental derivation must equal a fresh rebuild.

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Event, Kind } from '../events.ts';
import { deriveSession, type Experience } from '../experience/index.ts';
import { dropLearn, fold, LEARN_SCHEMA, learnDump } from '../learn/index.ts';
import type { Ledger } from '../ledger/index.ts';

const TABLES = {
  actions: [
    'event_id',
    'session_id',
    'stream',
    'episode_id',
    'ord',
    'lts',
    'workspace',
    'runtime',
    'channel',
    'agent',
    'tool',
    'tool_class',
    'action_key',
    'cmd_norm',
    'outcome',
    'cause_class',
    'cause_detail',
    'err_norm',
    'unit_id',
    'censored',
  ],
  episodes: [
    'id',
    'session_id',
    'runtime',
    'agent',
    'model',
    'workspace',
    'intent',
    'started_lts',
    'ended_lts',
    'closed',
    'outcome',
    'outcome_signals',
    'cost',
  ],
  incidents: [
    'id',
    'episode_id',
    'fail_event_id',
    'action_key',
    'cause_class',
    'cause_detail',
    'err_norm',
    'resolution_kind',
    'resolution_steps',
    'resolution_key',
    'resolved_event_id',
    'safety',
    'unit_id',
    'failed_attempts',
    'cost',
    'lts',
  ],
} as const;
type Table = keyof typeof TABLES;
const NAMES = Object.keys(TABLES) as Table[];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS actions(event_id TEXT PRIMARY KEY, ${TABLES.actions.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS actions_key ON actions(workspace, action_key, lts);
CREATE INDEX IF NOT EXISTS actions_session ON actions(session_id, ord);
CREATE INDEX IF NOT EXISTS actions_unit ON actions(unit_id);
CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY, ${TABLES.episodes.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS episodes_session ON episodes(session_id);
CREATE TABLE IF NOT EXISTS incidents(id TEXT PRIMARY KEY, ${TABLES.incidents.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS incidents_episode ON incidents(episode_id);
-- Derivation cursor: per session, the max ledger seq and purged count last derived. Bookkeeping,
-- not experience, so dump() leaves it out.
CREATE TABLE IF NOT EXISTS derived_sessions(session_id TEXT PRIMARY KEY, seq INTEGER NOT NULL,
  purged INTEGER NOT NULL);
-- Covers the dirty-session scan below.
CREATE INDEX IF NOT EXISTS events_derive ON events(session_id, seq, purged);
`;

/** Governance is read by L2+; it never opens an episode or becomes an action. */
const GOVERNANCE = new Set<Kind>(['teach', 'correct', 'forget', 'approve', 'off', 'purge']);

const json = (v: unknown) => JSON.stringify(v);
const bit = (b: boolean) => (b ? 1 : 0);

function rows(x: Experience): Record<Table, SQLInputValue[][]> {
  return {
    actions: x.actions.map((a) => [
      a.eventId,
      a.sessionId,
      a.stream,
      a.episodeId,
      a.ord,
      a.lts,
      a.workspace,
      a.runtime,
      a.channel,
      a.agent,
      a.tool,
      a.toolClass,
      a.actionKey,
      a.cmdNorm,
      a.outcome,
      a.causeClass,
      a.causeDetail,
      a.errNorm,
      a.unitId,
      bit(a.censored),
    ]),
    episodes: x.episodes.map((e) => [
      e.id,
      e.sessionId,
      e.runtime,
      e.agent,
      e.model,
      e.workspace,
      e.intent,
      e.startedLts,
      e.endedLts,
      bit(e.closed),
      e.outcome,
      json(e.outcomeSignals),
      json(e.cost),
    ]),
    incidents: x.incidents.map((i) => [
      i.id,
      i.episodeId,
      i.failEventId,
      i.actionKey,
      i.causeClass,
      i.causeDetail,
      i.errNorm,
      i.resolutionKind,
      json(i.resolutionSteps),
      i.resolutionKey,
      i.resolvedEventId,
      i.safety,
      i.unitId,
      i.failedAttempts,
      json(i.cost),
      i.lts,
    ]),
  };
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Cursor of the L2-L5 fold: a derived_sessions row under '' (the ledger refuses empty session
 * ids), holding the ledger's max seq and purged count the fold last saw. */
const LEARN_CURSOR = '';

/**
 * Re-derive every session whose events changed since it was last derived: new events (seq above
 * its cursor) or a purge (purged count changed: only free text such as the intent can change). Each
 * session's rows are deleted and reinserted with deterministic ids in one transaction, together
 * with its cursor, so a crash leaves every session either old or new. Then, if the ledger changed
 * at all, L2-L5 are re-folded in one transaction with their own cursor. Returns sessions derived.
 */
export function deriveIncremental(ledger: Ledger): number {
  const { db } = ledger;
  db.exec(SCHEMA);
  db.exec(LEARN_SCHEMA);
  const dirty = deriveSessions(ledger);
  // ponytail: L2-L5 are re-folded whole on any change. The pooled blind-retry rate and transfers
  // make every cell depend on the whole ledger; refold only affected lessons once this is slow.
  transaction(db, () => {
    const now = db
      .prepare(
        'SELECT coalesce(max(seq), 0) AS seq, coalesce(sum(purged), 0) AS purged FROM events',
      )
      .get();
    const last = db
      .prepare('SELECT seq, purged FROM derived_sessions WHERE session_id = ?')
      .get(LEARN_CURSOR);
    if (last && last.seq === now?.seq && last.purged === now?.purged) return;
    fold(db);
    db.prepare(
      `INSERT INTO derived_sessions (session_id, seq, purged) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq, purged = excluded.purged`,
    ).run(LEARN_CURSOR, now?.seq ?? 0, now?.purged ?? 0);
  });
  return dirty;
}

function deriveSessions(ledger: Ledger): number {
  const { db } = ledger;
  // ponytail: scans a covering index over all events; past a few million, add a global seq watermark.
  const dirty = db
    .prepare(
      `SELECT e.session_id AS s FROM events e LEFT JOIN derived_sessions d USING (session_id)
       GROUP BY e.session_id
       HAVING d.seq IS NULL OR max(e.seq) != d.seq OR sum(e.purged) != d.purged
       ORDER BY e.session_id`,
    )
    .all()
    .map((r) => String(r.s));
  if (!dirty.length) return 0;

  const del = {
    incidents: db.prepare(
      'DELETE FROM incidents WHERE episode_id IN (SELECT id FROM episodes WHERE session_id = ?)',
    ),
    episodes: db.prepare('DELETE FROM episodes WHERE session_id = ?'),
    actions: db.prepare('DELETE FROM actions WHERE session_id = ?'),
  };
  const ins = Object.fromEntries(
    NAMES.map((t) => [
      t,
      db.prepare(`INSERT INTO ${t} VALUES (${TABLES[t].map(() => '?').join(', ')})`),
    ]),
  ) as Record<Table, ReturnType<DatabaseSync['prepare']>>;
  const cursor = db.prepare(
    `INSERT INTO derived_sessions (session_id, seq, purged)
     SELECT session_id, max(seq), sum(purged) FROM events WHERE session_id = ? GROUP BY session_id
     ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq, purged = excluded.purged`,
  );

  for (const sid of dirty) {
    transaction(db, () => {
      // Inside BEGIN IMMEDIATE: no append can land between reading events and moving the cursor.
      const events: Event[] = ledger.sessionEvents(sid).filter((e) => !GOVERNANCE.has(e.kind));
      const out = rows(deriveSession(events));
      del.incidents.run(sid);
      del.episodes.run(sid);
      del.actions.run(sid);
      for (const t of NAMES) for (const r of out[t]) ins[t].run(...r);
      cursor.run(sid);
    });
  }
  return dirty.length;
}

/**
 * Drop every derived table and derive the whole ledger again. Not one big transaction: the tables
 * and cursors are dropped together, then each session lands atomically, so an interrupted rebuild
 * is finished by the next deriveIncremental.
 */
export function rebuild(ledger: Ledger): number {
  transaction(ledger.db, () => {
    dropLearn(ledger.db);
    for (const t of [...NAMES, 'derived_sessions']) ledger.db.exec(`DROP TABLE IF EXISTS ${t}`);
  });
  return deriveIncremental(ledger);
}

/** Canonical dump of every derived row, every column, sorted by primary key. */
export function dump(db: DatabaseSync): string {
  const lines: string[] = [];
  for (const t of NAMES) {
    const cols = TABLES[t];
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(t);
    if (!exists) continue;
    for (const r of db.prepare(`SELECT ${cols.join(', ')} FROM ${t} ORDER BY ${cols[0]}`).all()) {
      lines.push(`${t}\t${JSON.stringify(cols.map((c) => r[c]))}`);
    }
  }
  lines.push(...learnDump(db));
  return lines.join('\n');
}

export interface Stats {
  events: number;
  sessions: number;
  episodes: number;
  incidents: number;
  byResolution: Record<string, number>;
  bySafety: Record<string, number>;
}

export function stats(ledger: Ledger): Stats {
  const { db } = ledger;
  db.exec(SCHEMA);
  const n = (sql: string) => Number(db.prepare(sql).get()?.n ?? 0);
  const group = (col: string) =>
    Object.fromEntries(
      db
        .prepare(`SELECT ${col} AS k, count(*) AS n FROM incidents GROUP BY ${col} ORDER BY ${col}`)
        .all()
        .map((r) => [String(r.k), Number(r.n)]),
    );
  return {
    events: ledger.count(),
    sessions: n('SELECT count(DISTINCT session_id) AS n FROM episodes'),
    episodes: n('SELECT count(*) AS n FROM episodes'),
    incidents: n('SELECT count(*) AS n FROM incidents'),
    byResolution: group('resolution_kind'),
    bySafety: group('safety'),
  };
}
