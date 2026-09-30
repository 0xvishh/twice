// L0 ledger: the only source of truth. Append-only SQLite table, enforced by triggers
// (docs/GRAPH_SCHEMA.md). The triggers catch bugs, not attackers with file access.

import { createHash } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  type Event,
  FEAT_VER,
  type Features,
  type Kind,
  OBSERVED_KINDS,
  UNPLACED_LTS,
} from '../events.ts';
import { redactSecrets } from '../text.ts';

export interface Ledger {
  /** Inserts new events (by canonical id); returns how many were new. */
  append(events: Event[], opts: { now: string }): number;
  /** Appends a purge event naming `ids`, then replaces their payloads with a skeleton. */
  purge(ids: string[], reason: string): number;
  /** One session's events in derivation order (lts, session_id, id). */
  sessionEvents(sessionId: string): Event[];
  allSessions(): string[];
  count(): number;
  close(): void;
  /** For tests and future stores; writes must go through append/purge. */
  db: DatabaseSync;
}

const MAX_SKEW_MS = 5 * 60_000;
const HEAD = 1024;
const TAIL = 3072;
const SKELETON = '{"purged":true}';
const UNPURGEABLE: Kind[] = [
  'teach',
  'correct',
  'forget',
  'approve',
  'off',
  'purge',
  'intervention',
  'env_snapshot',
];

// Feature field -> ledger column. Every other feature (the content-free digests and flags in
// events.ts) is frozen in the `feat` JSON column, which a purge never touches.
const FEATURE_COLUMNS = [
  ['tool', 'tool'],
  ['toolClass', 'tool_class'],
  ['actionKey', 'action_key'],
  ['cmdNorm', 'cmd_norm'],
  ['outcome', 'outcome'],
  ['exitCode', 'exit_code'],
  ['errNorm', 'err_norm'],
  ['causeClass', 'cause_class'],
  ['causeDetail', 'cause_detail'],
  ['testFailed', 'test_failed'],
  ['messageId', 'message_id'],
  ['tokens', 'tokens'],
] as const;
const COLUMNS = [
  'id',
  'ts',
  'lts',
  'session_id',
  'stream',
  'runtime',
  'channel',
  'agent',
  'model',
  'workspace',
  'actor',
  'kind',
  'provenance',
  'sidechain',
  'ref_call_id',
  ...FEATURE_COLUMNS.map(([, c]) => c),
  'feat',
  'feat_ver',
  'payload',
];

// ponytail: no migrations before the first release; a ledger from an older schema (no `feat`
// column, FEAT_VER 1) is re-ingested from transcripts.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  ts TEXT NOT NULL, lts TEXT NOT NULL,
  session_id TEXT NOT NULL, stream TEXT NOT NULL,
  runtime TEXT NOT NULL,
  channel TEXT NOT NULL,
  agent TEXT, model TEXT, workspace TEXT,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  provenance TEXT NOT NULL,
  sidechain INTEGER NOT NULL DEFAULT 0,
  ref_call_id TEXT,
  tool TEXT, tool_class TEXT, action_key TEXT, cmd_norm TEXT, outcome TEXT, exit_code INTEGER,
  err_norm TEXT, cause_class TEXT, cause_detail TEXT, test_failed INTEGER, message_id TEXT, tokens REAL,
  feat TEXT NOT NULL DEFAULT '{}',
  feat_ver INTEGER NOT NULL,
  payload TEXT NOT NULL,
  purged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS events_stream ON events(session_id, stream, lts);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id, lts, id);
CREATE INDEX IF NOT EXISTS events_purges ON events(kind) WHERE kind = 'purge';
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'twice: the ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
WHEN NOT (
  OLD.purged = 0 AND NEW.purged = 1 AND NEW.payload = '${SKELETON}'
  AND OLD.kind NOT IN (${UNPURGEABLE.map((k) => `'${k}'`).join(', ')})
  AND NEW.seq IS OLD.seq
  ${COLUMNS.filter((c) => c !== 'payload')
    .map((c) => `AND NEW.${c} IS OLD.${c}`)
    .join(' ')}
  AND EXISTS (
    SELECT 1 FROM events p, json_each(p.payload, '$.ids') j
    WHERE p.kind = 'purge' AND p.channel = 'cli-tty' AND j.value = OLD.id
  )
)
BEGIN SELECT RAISE(ABORT, 'twice: the ledger is append-only'); END;
`;

let sqlite: typeof import('node:sqlite') | undefined;

/** node:sqlite warns that it is experimental on load; silence exactly that, nothing else. */
function loadSqlite(): typeof import('node:sqlite') {
  if (sqlite) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes('SQLite is an experimental feature')) return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
  return sqlite;
}

export function defaultLedgerPath(): string {
  return join(process.env.TWICE_HOME ?? join(homedir(), '.twice'), 'twice.db');
}

/** `busyMs`: how long any statement, the open's own included, waits for another writer's lock. */
export function openLedger(path = defaultLedgerPath(), busyMs = 5000): Ledger {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    chmodSync(path, 0o600); // SQLite gives the -wal/-shm files the db file's mode
  }
  const db = new (loadSqlite().DatabaseSync)(path);
  // First: switching to WAL and creating the schema may meet another writer's lock too.
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyMs))}`);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA recursive_triggers = ON'); // otherwise INSERT OR REPLACE skips the DELETE trigger
  db.exec(SCHEMA);

  const insert = db.prepare(
    `INSERT INTO events (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})
     ON CONFLICT(id) DO NOTHING`,
  );
  const byId = db.prepare('SELECT kind, purged FROM events WHERE id = ?');
  const redact = db.prepare(`UPDATE events SET purged = 1, payload = '${SKELETON}' WHERE id = ?`);

  const transaction = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  // lts depends only on the event (its ts, capped at ingest + 5 min), never on what arrived
  // before it or how ingest chunked it, so derivation order doesn't depend on ingest order
  // (LEARNING_MODEL §1). An unparseable ts can't be placed: it gets UNPLACED_LTS, which derivation
  // skips.
  const insertAll = (events: Event[], now: string): number => {
    const nowMs = Date.parse(now);
    if (Number.isNaN(nowMs)) throw new TypeError(`twice: invalid now: ${now}`);
    let inserted = 0;
    for (const e of events) check(e);
    for (const e of events) {
      const t = Date.parse(e.ts);
      const lts = Number.isNaN(t)
        ? UNPLACED_LTS
        : new Date(Math.min(t, nowMs + MAX_SKEW_MS)).toISOString();
      if (insert.run(...row(e, lts)).changes) inserted++;
    }
    return inserted;
  };

  return {
    db,
    append: (events, { now }) => transaction(() => insertAll(events, now)),
    purge(ids, reason) {
      const targets = [...new Set(ids)].filter((id) => {
        const r = byId.get(id) as { kind: Kind; purged: number } | undefined;
        return r !== undefined && r.purged === 0 && !UNPURGEABLE.includes(r.kind);
      });
      if (!targets.length) return 0;
      const now = new Date().toISOString();
      const hash = createHash('sha256')
        .update(JSON.stringify([targets, reason, now]))
        .digest('hex');
      return transaction(() => {
        insertAll(
          [
            {
              id: `cli:purge:${hash.slice(0, 16)}`,
              ts: now,
              sessionId: 'cli',
              stream: 'cli',
              runtime: 'cli',
              channel: 'cli-tty',
              actor: 'user',
              kind: 'purge',
              provenance: 'user-said',
              sidechain: false,
              features: {},
              featVer: FEAT_VER,
              payload: { ids: targets, reason },
            },
          ],
          now,
        );
        for (const id of targets) redact.run(id);
        return targets.length;
      });
    },
    sessionEvents: (sessionId) =>
      db
        .prepare('SELECT * FROM events WHERE session_id = ? ORDER BY lts, session_id, id')
        .all(sessionId)
        .map((r) => toEvent(r as Row)),
    allSessions: () =>
      db
        .prepare('SELECT DISTINCT session_id FROM events ORDER BY session_id')
        .all()
        .map((r) => String(r.session_id)),
    count: () => Number(db.prepare('SELECT count(*) AS n FROM events').get()?.n ?? 0),
    close: () => db.close(),
  };
}

const KINDS = new Set<string>([
  'user_message',
  'tool_call',
  'tool_result',
  'usage',
  'interrupt',
  'intervention',
  'env_snapshot',
  'teach',
  'correct',
  'forget',
  'approve',
  'off',
  'purge',
]);
const RUNTIMES = new Set([
  'claude-code',
  'codex',
  'gemini',
  'muse',
  'hermes',
  'openclaw',
  'cursor',
  'lab',
  'mcp',
  'sdk',
  'cli',
]);
const CHANNELS = new Set([
  'cli-tty',
  'hook-user-prompt',
  'hook-tool',
  'transcript-backfill',
  'mcp',
  'sdk',
  'proxy',
  'sdk-user',
  'lab',
]);
const ACTORS = new Set(['user', 'agent', 'tool', 'environment', 'twice']);
const PROVENANCES = new Set([
  'user-said',
  'user-said-unattested',
  'agent-action',
  'observed-outcome',
  'read-content',
  'twice',
  'agent-relayed',
  'llm-proposed',
]);
/** Governance only a human at the CLI may issue (THREAT_MODEL.md). teach may be agent-relayed. */
const HUMAN_ONLY = new Set(['correct', 'forget', 'approve', 'off', 'purge']);
/** Attested channels: the only ones that carry user authority. */
const ATTESTED = new Set(['cli-tty', 'hook-user-prompt', 'sdk-user']);
/** Canonical ids of runtimes with transcripts: only the transcript writes them. */
const TRANSCRIPT_ID =
  /^(?:claude-code|codex|gemini|muse|hermes|openclaw|cursor):[^:]+:(?:call|result|user|usage|interrupt):/;
const TRANSCRIPT_RUNTIMES = new Set([
  'claude-code',
  'codex',
  'gemini',
  'muse',
  'hermes',
  'openclaw',
  'cursor',
]);
/** Where Twice itself speaks: its hooks, the proxy and the SDK in the call path (and the lab). */
const TWICE_CHANNELS = new Set(['hook-tool', 'hook-user-prompt', 'proxy', 'sdk', 'lab']);

const nonEmpty = (v: unknown, max = 512) =>
  typeof v === 'string' && v.length > 0 && v.length <= max;
const optional = (v: unknown, max = 4096) => v === undefined || nonEmpty(v, max);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Trust boundary: anything malformed, or claiming authority its channel can't carry, aborts the
 * whole batch rather than half-landing.
 */
function check(e: Event): void {
  const shape =
    isObj(e) &&
    nonEmpty(e.id) &&
    typeof e.ts === 'string' &&
    nonEmpty(e.sessionId) &&
    nonEmpty(e.stream) &&
    RUNTIMES.has(e.runtime) &&
    CHANNELS.has(e.channel) &&
    ACTORS.has(e.actor) &&
    KINDS.has(e.kind) &&
    PROVENANCES.has(e.provenance) &&
    typeof e.sidechain === 'boolean' &&
    isObj(e.features) &&
    isObj(e.payload) &&
    Number.isInteger(e.featVer) &&
    optional(e.refCallId, 512) &&
    optional(e.agent, 512) &&
    optional(e.model, 512) &&
    optional(e.workspace);
  if (!shape) throw new TypeError(`twice: malformed event ${String((e as Event | null)?.id)}`);
  const refuse = (why: string) => {
    throw new TypeError(`twice: refused event ${e.id}: ${why}`);
  };
  // The lab simulates attested users; it is a channel only its own runtime may use.
  const attested = ATTESTED.has(e.channel) || (e.channel === 'lab' && e.runtime === 'lab');
  if (e.channel === 'lab' && e.runtime !== 'lab') refuse('lab channel outside the lab runtime');
  if (HUMAN_ONLY.has(e.kind) && (e.channel !== 'cli-tty' || e.actor !== 'user')) {
    refuse(`${e.kind} is accepted only from the CLI on a TTY`);
  }
  if (e.provenance === 'user-said' && !attested) refuse('user-said from an unattested channel');
  if (TRANSCRIPT_ID.test(e.id) && e.channel !== 'transcript-backfill') {
    refuse('transcript ids are written only by transcript backfill');
  }
  // For runtimes with transcripts only the transcript writes what it observes, whatever the id;
  // the one exception is the attested source of a user message (live prompt hook, CLI).
  if (
    TRANSCRIPT_RUNTIMES.has(e.runtime) &&
    OBSERVED_KINDS.has(e.kind) &&
    e.channel !== 'transcript-backfill' &&
    !(e.kind === 'user_message' && ATTESTED.has(e.channel))
  ) {
    refuse(`${e.kind} of a ${e.runtime} session is written only by its transcript`);
  }
  if (
    (e.actor === 'twice' || e.provenance === 'twice') &&
    !(e.kind === 'intervention' && TWICE_CHANNELS.has(e.channel))
  ) {
    refuse('only a hook speaks as twice, and only in an intervention');
  }
}

/** Redact every string; keep tool output to its first 1 KB and last 3 KB. */
function scrub(v: unknown): unknown {
  if (typeof v === 'string') return redactSecrets(v);
  if (Array.isArray(v)) return v.map(scrub);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]));
  return v;
}

export function capOutput(text: string): string {
  if (text.length <= HEAD + TAIL) return text;
  return `${text.slice(0, HEAD)}\n…[${text.length - HEAD - TAIL} chars elided]…\n${text.slice(-TAIL)}`;
}

function row(e: Event, lts: string): SQLInputValue[] {
  const payload = scrub(e.payload) as Record<string, unknown>;
  // Ids are identities, not text: redacting one breaks what refers to it (the purge trigger).
  if (e.kind === 'purge' && Array.isArray(e.payload.ids)) payload.ids = e.payload.ids;
  if (e.kind === 'tool_result' && typeof payload.text === 'string') {
    payload.text = capOutput(payload.text);
  }
  const f = e.features;
  const columns = new Set<string>(FEATURE_COLUMNS.map(([k]) => k));
  const feat = Object.fromEntries(Object.entries(f).filter(([k]) => !columns.has(k)));
  // Free text is redacted; identity and key columns (ids, workspace, agent, model) are stored
  // verbatim, or a redaction would merge two workspaces or break a result's join to its call.
  const col = (v: unknown, redact = true): SQLInputValue => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'string') return redact ? redactSecrets(v) : v;
    return typeof v === 'number' ? v : String(v);
  };
  return [
    e.id,
    e.ts,
    lts,
    e.sessionId,
    e.stream,
    e.runtime,
    e.channel,
    col(e.agent, false),
    col(e.model, false),
    col(e.workspace, false),
    e.actor,
    e.kind,
    e.provenance,
    e.sidechain ? 1 : 0,
    col(e.refCallId, false),
    ...FEATURE_COLUMNS.map(([k]) => col(f[k])),
    JSON.stringify(scrub(feat)),
    e.featVer,
    JSON.stringify(payload),
  ];
}

type Row = Record<string, string | number | null>;

function toEvent(r: Row): Event {
  const payload = JSON.parse(String(r.payload)) as Record<string, unknown>;
  const feat: unknown = JSON.parse(String(r.feat));
  const features: Record<string, unknown> = isObj(feat) ? { ...feat } : {};
  for (const [k, c] of FEATURE_COLUMNS) {
    if (r[c] !== null) features[k] = k === 'testFailed' ? r[c] === 1 : r[c];
  }
  const e: Event = {
    id: String(r.id),
    ts: String(r.ts),
    lts: String(r.lts),
    sessionId: String(r.session_id),
    stream: String(r.stream),
    runtime: r.runtime as Event['runtime'],
    channel: r.channel as Event['channel'],
    actor: r.actor as Event['actor'],
    kind: r.kind as Event['kind'],
    provenance: r.provenance as Event['provenance'],
    sidechain: r.sidechain === 1,
    features: features as Features,
    featVer: Number(r.feat_ver),
    payload,
  };
  if (r.agent !== null) e.agent = String(r.agent);
  if (r.model !== null) e.model = String(r.model);
  if (r.workspace !== null) e.workspace = String(r.workspace);
  if (r.ref_call_id !== null) e.refCallId = String(r.ref_call_id);
  return e;
}
