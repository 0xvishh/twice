import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTranscript } from '../../src/adapters/claude-code.ts';
import { type Event, FEAT_VER } from '../../src/events.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { transcript } from '../transcript.ts';

const NOW = '2026-09-01T12:00:00.000Z';
const tmp = () => mkdtempSync(join(tmpdir(), 'twice-ledger-'));
const session = (id = 's1') =>
  parseTranscript(
    'f',
    transcript(id, [
      { user: 'the tests need the db, my token: abcdefgh12345678' },
      {
        bash: 'pnpm test',
        fails: 'Error: connect ECONNREFUSED 127.0.0.1:5432\nrun `docker compose up -d`',
      },
      { bash: 'docker compose up -d' },
    ]),
    new Set(),
  ).events;

const ev = (id: string, ts: string, stream = 'main'): Event => ({
  id,
  ts,
  sessionId: 's1',
  stream,
  runtime: 'lab',
  channel: 'lab',
  actor: 'agent',
  kind: 'tool_call',
  provenance: 'agent-action',
  sidechain: false,
  features: {},
  featVer: FEAT_VER,
  payload: {},
});

test('openLedger: private dir and file, WAL; default under TWICE_HOME', () => {
  const home = join(tmp(), 'home');
  const prev = process.env.TWICE_HOME;
  process.env.TWICE_HOME = home;
  try {
    const ledger = openLedger();
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, 'twice.db')).mode & 0o777, 0o600);
    assert.equal(ledger.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    assert.equal(ledger.db.prepare('PRAGMA recursive_triggers').get()?.recursive_triggers, 1);
    ledger.close();
  } finally {
    if (prev === undefined) delete process.env.TWICE_HOME;
    else process.env.TWICE_HOME = prev;
  }
});

test('the SQLite ExperimentalWarning is silenced, other warnings are not', () => {
  const { stderr } = spawnSync(
    process.execPath,
    [
      '-e',
      `import('./src/ledger/index.ts').then((m) => {
        m.openLedger(':memory:').close();
        process.emitWarning('still visible', 'ExperimentalWarning');
      })`,
    ],
    { encoding: 'utf8' },
  );
  assert.ok(!stderr.includes('SQLite'), stderr);
  assert.match(stderr, /still visible/);
});

test('append is idempotent and round-trips features in derivation order', () => {
  const ledger = openLedger(join(tmp(), 'twice.db'));
  const events = session();
  assert.equal(ledger.append(events, { now: NOW }), events.length);
  assert.equal(ledger.append(events, { now: NOW }), 0);
  assert.equal(ledger.count(), events.length);
  assert.deepEqual(ledger.allSessions(), ['s1']);
  const back = ledger.sessionEvents('s1');
  assert.deepEqual(
    back.map((e) => e.id),
    [...events]
      .sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id))
      .map((e) => e.id),
  );
  const result = back.find((e) => e.kind === 'tool_result' && e.features.outcome === 'fail');
  assert.equal(result?.features.causeDetail, ':5432 postgresql');
  assert.equal(result?.features.testFailed, false);
  assert.deepEqual(result?.features.suggestedCmds, ['docker compose up -d']);
  assert.equal(result?.refCallId?.includes(':call:'), true);
  const user = back.find((e) => e.kind === 'user_message');
  assert.ok(user?.features.userTokens?.includes('tests'));
  assert.equal(user?.provenance, 'user-said-unattested');
  assert.equal(user?.workspace, '/home/dev/app');
  ledger.close();
});

test('secrets are redacted before insert, in payload and features', () => {
  const ledger = openLedger(join(tmp(), 'twice.db'));
  ledger.append(session(), { now: NOW });
  const dump = JSON.stringify(ledger.db.prepare('SELECT * FROM events').all());
  assert.ok(!dump.includes('abcdefgh12345678'));
  assert.ok(dump.includes('<secret>'));
  ledger.close();
});

test('tool output is capped to the first 1 KB and last 3 KB', () => {
  const ledger = openLedger(':memory:');
  const text = `HEAD${'x'.repeat(10_000)}TAIL`;
  const result: Event = { ...ev('r1', NOW), kind: 'tool_result', payload: { text } };
  const call: Event = { ...ev('c1', NOW), payload: { input: { command: 'y'.repeat(10_000) } } };
  ledger.append([result, call], { now: NOW });
  const [a, b] = ledger.sessionEvents('s1');
  const stored = String(b?.payload.text);
  assert.equal(a?.id, 'c1');
  assert.ok(stored.startsWith('HEADx'));
  assert.ok(stored.endsWith('xTAIL'));
  assert.match(stored, /…\[\d+ chars elided\]…/);
  assert.ok(stored.length < 1024 + 3072 + 40);
  assert.equal((a?.payload.input as { command?: string } | undefined)?.command?.length, 10_000); // only output
  ledger.close();
});

test('lts is non-decreasing per stream and at most now + 5 min', () => {
  const ledger = openLedger(':memory:');
  ledger.append(
    [
      ev('a', '2026-09-01T11:00:00.000Z'),
      ev('b', '2026-09-01T10:00:00.000Z'), // earlier than a: clamped up
      ev('c', '2030-01-01T00:00:00.000Z'), // future-dated: clamped to now + 5 min
      ev('d', '2026-09-01T11:30:00.000Z'), // after the warp: stays at the clamp
      ev('e', '2026-09-01T09:00:00.000Z', 'agent-x'), // other stream: its own clock
      ev('f', 'not a date', 'agent-y'),
    ],
    { now: NOW },
  );
  // Later batch: prev comes from the table.
  ledger.append([ev('g', '2026-09-01T10:00:00.000Z')], { now: '2026-09-01T13:00:00.000Z' });
  const lts = Object.fromEntries(ledger.sessionEvents('s1').map((e) => [e.id, e.lts]));
  assert.deepEqual(lts, {
    a: '2026-09-01T11:00:00.000Z',
    b: '2026-09-01T11:00:00.000Z',
    c: '2026-09-01T12:05:00.000Z',
    d: '2026-09-01T12:05:00.000Z',
    e: '2026-09-01T09:00:00.000Z',
    f: NOW,
    g: '2026-09-01T12:05:00.000Z',
  });
  assert.deepEqual(
    ledger.sessionEvents('s1').map((e) => e.id),
    ['e', 'a', 'b', 'f', 'c', 'd', 'g'],
  );
  assert.throws(() => ledger.append([ev('h', NOW)], { now: 'soon' }), /invalid now/);
  ledger.close();
});

test('malformed events abort the whole batch', () => {
  const ledger = openLedger(':memory:');
  const bad = { ...ev('x', NOW), kind: 'nonsense' } as unknown as Event;
  assert.throws(() => ledger.append([ev('ok', NOW), bad], { now: NOW }), /malformed event x/);
  assert.throws(() => ledger.append([{ ...ev('', NOW) }], { now: NOW }), /malformed/);
  assert.equal(ledger.count(), 0);
  ledger.close();
});

test('triggers block DELETE, UPDATE and INSERT OR REPLACE', () => {
  const ledger = openLedger(join(tmp(), 'twice.db'));
  ledger.append(session(), { now: NOW });
  const { db } = ledger;
  const id = String(
    db.prepare("SELECT id FROM events WHERE kind = 'tool_result' LIMIT 1").get()?.id,
  );
  assert.throws(() => db.exec('DELETE FROM events'), /append-only/);
  assert.throws(() => db.exec("UPDATE events SET outcome = 'ok'"), /append-only/);
  assert.throws(
    () =>
      db.prepare(`UPDATE events SET purged = 1, payload = '{"purged":true}' WHERE id = ?`).run(id),
    /append-only/, // no purge event names it
  );
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT OR REPLACE INTO events (id, ts, lts, session_id, stream, runtime, channel, actor, kind,
           provenance, feat_ver, payload) VALUES (?, 't', 't', 's1', 'main', 'lab', 'lab', 'agent',
           'tool_result', 'observed-outcome', 1, '{}')`,
        )
        .run(id),
    /append-only/,
  );
  assert.equal(ledger.count(), session().length);
  ledger.close();
});

test('purge redacts the payload, keeps the features, and is itself recorded', () => {
  const ledger = openLedger(join(tmp(), 'twice.db'));
  ledger.append(session(), { now: NOW });
  const target = ledger.sessionEvents('s1').find((e) => e.kind === 'tool_result');
  assert.ok(target);
  assert.equal(ledger.purge([target.id, 'missing-id'], 'pasted a key'), 1);
  const after = ledger.sessionEvents('s1').find((e) => e.id === target.id);
  assert.deepEqual(after?.payload, { purged: true });
  assert.equal(after?.lts, target.lts);
  assert.equal(after?.features.causeClass, 'service-unavailable');
  assert.equal(after?.features.errNorm, target.features.errNorm);
  assert.equal(after?.features.suggestedCmds, undefined); // content goes with the payload
  const [purge] = ledger.sessionEvents('cli');
  assert.equal(purge?.kind, 'purge');
  assert.deepEqual(purge?.payload, { ids: [target.id], reason: 'pasted a key' });

  assert.equal(ledger.purge([target.id], 'again'), 0); // already purged
  assert.equal(ledger.purge([purge?.id ?? ''], 'no'), 0); // governance is not purgeable
  // A purge must not touch anything but payload and the flag.
  const other = ledger.sessionEvents('s1').find((e) => e.kind === 'tool_call');
  ledger.append(
    [
      {
        ...ev('cli:purge:manual', NOW),
        sessionId: 'cli',
        kind: 'purge',
        payload: { ids: [other?.id] },
      },
    ],
    { now: NOW },
  );
  assert.throws(
    () =>
      ledger.db
        .prepare(
          `UPDATE events SET purged = 1, payload = '{"purged":true}', action_key = 'x' WHERE id = ?`,
        )
        .run(other?.id ?? ''),
    /append-only/,
  );
  assert.throws(
    () =>
      ledger.db
        .prepare(`UPDATE events SET purged = 1, payload = '{"input":"still here"}' WHERE id = ?`)
        .run(other?.id ?? ''),
    /append-only/,
  );
  ledger.db
    .prepare(`UPDATE events SET purged = 1, payload = '{"purged":true}' WHERE id = ?`)
    .run(other?.id ?? '');
  ledger.close();
});
