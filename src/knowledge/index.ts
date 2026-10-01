// Derived tables and the rebuild guarantee (docs/GRAPH_SCHEMA.md): L1 (actions, episodes,
// incidents) here, L2-L5 in src/learn, written next to the ledger in the same db file. Everything
// can be dropped and re-derived from the ledger; incremental derivation must equal a fresh rebuild.

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { coreOf, storeCards } from '../core/deliver.ts';
import type { Kind } from '../events.ts';
import { deriveSession, type Experience } from '../experience/index.ts';
import { derive, dropLearn, fold, LEARN_SCHEMA, learnDump } from '../learn/index.ts';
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
 * ids), holding the sums of the session cursors the fold last saw. */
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
  // ponytail: L2-L5 are re-folded whole on any change (O(ledger): ~0.5 s at 100k events). The
  // pooled blind-retry rate and transfers make every cell depend on the whole ledger; refold only
  // affected lessons once this is slow.
  const cursor = db.prepare('SELECT seq, purged FROM derived_sessions WHERE session_id = ?');
  // Computed from one read snapshot outside the write lock, written under it unless another
  // derivation got there first. Its mark sums the session cursors, so it moves whenever any
  // session's L1 does (seq is global, and a cursor only moves forward): an append that lands after
  // deriveSessions re-derives its session next time, and that refolds.
  const x = snapshot(db, () => {
    const now = db
      .prepare(
        `SELECT coalesce(sum(seq), 0) AS seq, coalesce(sum(purged), 0) AS purged
         FROM derived_sessions WHERE session_id != ?`,
      )
      .get(LEARN_CURSOR);
    if (covers(cursor.get(LEARN_CURSOR), now)) return undefined;
    return { now, out: derive(db) };
  });
  if (!x) {
    const none = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'core_cards'").get();
    if (none) deriveCards(ledger);
    return dirty;
  }
  transaction(db, () => {
    if (covers(cursor.get(LEARN_CURSOR), x.now)) return; // another derivation got as far
    fold(db, x.out);
    db.prepare(
      `INSERT INTO derived_sessions (session_id, seq, purged) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq, purged = excluded.purged`,
    ).run(LEARN_CURSOR, x.now?.seq ?? 0, x.now?.purged ?? 0);
  });
  deriveCards(ledger);
  return dirty;
}

/** The v2 core's playbook cards, from the whole ledger (V2_CORE §10; only when v2 speaks).
 * ponytail: O(ledger) per derivation, as the v1 fold is. */
function deriveCards(ledger: Ledger): void {
  if (coreOf() !== 'v2') return;
  const { db } = ledger;
  const [events, policies] = snapshot(db, () => [
    ledger.allSessions().flatMap((sid) => ledger.sessionEvents(sid)),
    db
      .prepare("SELECT id, workspace, text FROM policies WHERE state = 'active' ORDER BY id")
      .all()
      .map((r) => ({ id: String(r.id), workspace: String(r.workspace), text: String(r.text) })),
  ]);
  storeCards(db, events, policies);
}

type Mark = Record<string, SQLInputValue> | undefined;
/** A cursor at or past this high-water mark (seq, then purged count: both only grow). */
const covers = (cur: Mark, mark: Mark) =>
  cur !== undefined &&
  (Number(cur.seq) > Number(mark?.seq ?? 0) ||
    (Number(cur.seq) === Number(mark?.seq ?? 0) &&
      Number(cur.purged) >= Number(mark?.purged ?? 0)));

/** fn's reads, all from one snapshot (a deferred read transaction: no lock held against writers). */
function snapshot<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    return fn();
  } finally {
    db.exec('COMMIT');
  }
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
  const mark = db.prepare(
    'SELECT max(seq) AS seq, sum(purged) AS purged FROM events WHERE session_id = ?',
  );
  const done = db.prepare('SELECT seq, purged FROM derived_sessions WHERE session_id = ?');
  const cursor = db.prepare(
    `INSERT INTO derived_sessions (session_id, seq, purged) VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq, purged = excluded.purged`,
  );

  for (const sid of dirty) {
    // Read the events and their high-water mark in one snapshot, derive outside the write lock
    // (a long session takes hundreds of ms; the hooks of other sessions append meanwhile), then
    // write under it. An append that lands in between is past the mark: derived next time.
    const [events, at] = snapshot(
      db,
      () =>
        [ledger.sessionEvents(sid).filter((e) => !GOVERNANCE.has(e.kind)), mark.get(sid)] as const,
    );
    const out = rows(deriveSession(events));
    transaction(db, () => {
      if (covers(done.get(sid), at)) return; // another derivation got as far
      del.incidents.run(sid);
      del.episodes.run(sid);
      del.actions.run(sid);
      for (const t of NAMES) for (const r of out[t]) ins[t].run(...r);
      cursor.run(sid, at?.seq ?? 0, at?.purged ?? 0);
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
