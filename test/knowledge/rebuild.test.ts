// The rebuild guarantee (docs/GRAPH_SCHEMA.md): incremental derivation over any arrival order and
// chunking equals a fresh rebuild, byte for byte, also after a purge. L1 and L2-L5 (lessons, cells,
// evidence, interventions, policies, facts, relations, changes, fts). Synthetic data only.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTranscript } from '../../src/adapters/claude-code.ts';
import { type Event, FEAT_VER, type Kind } from '../../src/events.ts';
import { h } from '../../src/experience/index.ts';
import { deriveIncremental, dump, rebuild, stats } from '../../src/knowledge/index.ts';
import { type Ledger, openLedger } from '../../src/ledger/index.ts';
import { session } from '../experience/build.ts';
import { transcript, writeProject } from '../transcript.ts';

const NOW = '2026-09-30T00:00:00.000Z';
const REFUSED = {
  errNorm: 'connect ECONNREFUSED <host>:5432',
  causeClass: 'service-unavailable' as const,
};

/** mulberry32: small seeded PRNG in [0, 1). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A hook-written event (Twice's own intervention), live before its transcript is backfilled. */
function intervention(sessionId: string, ts: string, refCallId: string, objectId = 'l-1'): Event {
  return {
    id: `twice:${sessionId}:${refCallId.split(':').at(-1)}:${objectId}:PostToolUse`,
    ts,
    sessionId,
    stream: 'main',
    runtime: 'lab',
    channel: 'hook-tool',
    actor: 'twice',
    kind: 'intervention',
    provenance: 'twice',
    sidechain: false,
    refCallId,
    features: {},
    featVer: FEAT_VER,
    payload: { objectId, level: 'context', at: 'post_failure', mode: 'live', message: 'x' },
  };
}

/** Human governance or teaching from the CLI on a TTY. */
function cli(kind: Kind, ts: string, payload: Record<string, unknown>, workspace: string): Event {
  return {
    id: `cli:${kind}:${ts}`,
    ts,
    sessionId: 'cli',
    stream: 'main',
    runtime: 'cli',
    channel: 'cli-tty',
    workspace,
    actor: 'user',
    kind,
    provenance: 'user-said',
    sidechain: false,
    features: {},
    featVer: FEAT_VER,
    payload,
  };
}

/** The lesson session a of every corpus forms (GRAPH_SCHEMA rule 4). */
const LESSON = h('l-', 'shell', 'shell:pnpm test', 'service-unavailable', null, 'prerequisite', [
  'docker compose up -d',
]);

interface Corpus {
  /** Hook events that arrive before any transcript line. */
  live: Event[];
  /** Transcript events per session, in file order. */
  sessions: Event[][];
  /** Events the transcript delivers twice. */
  dups: Event[];
  /** A user message whose payload feeds derivation (intent), to purge. */
  purgeId: string;
}

/** Multi-session ledger k: parallel sessions in one unit, subagents, censoring, late backfill. */
function corpus(k: number): Corpus {
  const start = Date.parse('2026-09-01T10:00:00.000Z') + k * 86_400_000;
  const at = (min: number) => new Date(start + min * 60_000).toISOString();
  const ws = `ws-${k}`;

  // Two parallel sessions in one workspace and 30-minute unit, one with a subagent stream.
  const a = session(`k${k}-a`, { workspace: ws, start: at(0) });
  const purgeId = a.user('run the tests please');
  const aFail = a.sh('pnpm test', 'fail', REFUSED);
  a.call('Read', 'read', '/app/docker-compose.yml', 'ok', { stream: 'agent-1' });
  a.sh('docker ps', 'ok', { stream: 'agent-1' });
  a.usage('m1', 1200, 'agent-1');
  a.sh('docker compose up -d postgres');
  a.usage('m2', 900);
  const dupUsage = a.usage('m2', 950); // same message id on another content-block line
  a.sh('pnpm test');
  a.user('thanks');
  a.sh('pnpm lint --fix', 'fail', { errNorm: 'unknown option --fix' });
  a.sh('pnpm lint --write');

  const b = session(`k${k}-b`, { workspace: ws, start: at(2) });
  b.user('fix the flaky test');
  b.sh('pnpm test', 'fail', REFUSED);
  b.sh('pnpm test', 'fail', REFUSED);
  b.call('Edit', 'edit', '/app/src/db.ts', 'ok', { input: { file_path: '/app/src/db.ts' } });
  b.sh('pnpm test');
  b.interrupt();

  // Censored: Twice blocked the call; its hook event arrived live, the transcript later.
  const c = session(`k${k}-c`, { workspace: ws, start: at(40 + k) });
  c.user('deploy it');
  const blocked = c.sh('git push --force', 'fail', {
    resultText: '[twice:l-1] force push is blocked',
  });
  c.sh('git push');
  const live = [intervention(`k${k}-c`, at(41 + k), blocked)];

  // Another workspace, with a human-instructed fix across the episode boundary.
  const d = session(`k${k}-d`, { workspace: `ws-other-${k}`, start: at(5) });
  d.user('build it');
  d.sh('make build', 'fail', {
    errNorm: 'missing dependency libfoo',
    causeClass: 'missing-dependency',
  });
  d.user('install libfoo with apt first, then build with -j4');
  d.sh('apt-get install libfoo');
  d.sh('make build -j4'); // steps and a changed A: no clean shape, stays human-instructed
  for (let i = 0; i < k; i++) d.sh(`echo step ${i}`); // vary shape across corpora

  // L2-L5. The next day: Twice delivers the lesson after the same failure and the agent follows it.
  const e = session(`k${k}-e`, { workspace: ws, start: at(24 * 60) });
  e.user('run the tests again');
  const eFail = e.sh('pnpm test', 'fail', REFUSED);
  e.sh('docker compose up -d');
  e.sh('pnpm test');
  live.push(intervention(`k${k}-e`, at(24 * 60 + 2), eFail, LESSON));
  // Conversation: an instruction, a fact, a soft correction.
  const f = session(`k${k}-f`, { workspace: ws, start: at(25 * 60) });
  const teach = f.user('from now on always use pnpm, not npm');
  f.user('our database moved to sqlite');
  f.user('no, run the auth tests with --runInBand');
  // Governance anchored to event ids, arriving whenever the CLI ran.
  const gov = [
    cli(
      'approve',
      at(26 * 60),
      { target: { kind: 'lesson', anchorEventId: aFail, key: [], keyVer: 1 } },
      ws,
    ),
    cli(
      'correct',
      at(26 * 60 + 1),
      {
        target: { kind: 'policy', anchorEventId: teach, key: [], keyVer: 1 },
        text: 'use yarn, not pnpm',
      },
      ws,
    ),
    cli('teach', at(26 * 60 + 2), { text: 'run the linter with --max-warnings=0' }, ws),
  ];
  if (k === 2)
    gov.push(
      cli(
        'forget',
        at(27 * 60),
        { target: { kind: 'lesson', anchorEventId: aFail, key: [], keyVer: 1 } },
        ws,
      ),
    );

  const sessions = [a, b, c, d, e, f].map((s) => s.events);
  sessions.push(gov);
  const dups = sessions.flat().filter((e) => e.id === dupUsage || e.kind === 'tool_result');
  return { live, sessions, dups: dups.slice(0, 3 + k), purgeId };
}

/** One arrival order: live events, then sessions interleaved in a random session order with
 * redelivered duplicates, cut into random chunks. */
function arrival(c: Corpus, seed: number): Event[][] {
  const rnd = prng(seed);
  const queues = c.sessions.map((s) => [...s]).sort(() => rnd() - 0.5);
  const seq: Event[] = [];
  while (queues.some((q) => q.length)) {
    const open = queues.filter((q) => q.length);
    // Earlier sessions in the random order are favoured: arrival order matters.
    const q = open[Math.floor(rnd() ** 2 * open.length)] as Event[];
    seq.push(q.shift() as Event);
  }
  for (const d of c.dups) seq.splice(Math.floor(rnd() * (seq.length + 1)), 0, d);
  seq.unshift(...c.live);
  const chunks: Event[][] = [];
  for (let i = 0; i < seq.length; ) {
    const n = 1 + Math.floor(rnd() * 8);
    chunks.push(seq.slice(i, i + n));
    i += n;
  }
  return chunks;
}

/** The dump with episodes.intent blanked: the only free-text column a purge may change. */
function withoutIntent(d: string): string {
  return d
    .split('\n')
    .map((l) => {
      if (!l.startsWith('episodes\t')) return l;
      const row = JSON.parse(l.slice(9)) as unknown[];
      row[6] = '';
      return `episodes\t${JSON.stringify(row)}`;
    })
    .join('\n');
}

const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

function ledgerTimes(ledger: Ledger): Set<string> {
  const rows = ledger.db.prepare('SELECT ts, lts FROM events').all();
  return new Set(rows.flatMap((r) => [String(r.ts), String(r.lts)]));
}

test('incremental derivation equals a fresh rebuild over 3 ledgers x 20 orders, and after a purge', () => {
  for (let k = 0; k < 3; k++) {
    const c = corpus(k);
    for (let order = 0; order < 20; order++) {
      const seed = k * 1000 + order + 1;
      const ledger = openLedger(':memory:');
      for (const chunk of arrival(c, seed)) {
        ledger.append(chunk, { now: NOW });
        deriveIncremental(ledger);
      }
      assert.equal(ledger.append(c.sessions.flat(), { now: NOW }), 0);
      assert.equal(deriveIncremental(ledger), 0, 'nothing changed, nothing re-derived');

      const incremental = dump(ledger.db);
      rebuild(ledger);
      assert.equal(incremental, dump(ledger.db), `ledger ${k}, seed ${seed}`);

      // No wall-clock value anywhere: every timestamp in the dump is an event ts/lts.
      const times = ledgerTimes(ledger);
      for (const t of incremental.match(ISO) ?? []) assert.ok(times.has(t), t);

      assert.equal(ledger.purge([c.purgeId], 'pasted a secret'), 1);
      assert.equal(deriveIncremental(ledger), 2, 'the purged session and the purge event');
      const purged = dump(ledger.db);
      assert.notEqual(purged, incremental, 'purge changes a free-text value (the intent)');
      assert.equal(withoutIntent(purged), withoutIntent(incremental), 'and nothing else');
      rebuild(ledger);
      assert.equal(purged, dump(ledger.db), `ledger ${k}, seed ${seed}, after purge`);
      ledger.close();
    }
  }
});

test('purging any purgeable event changes no derived structure (GRAPH_SCHEMA rule 6)', () => {
  const parse = (id: string, steps: Parameters<typeof transcript>[1]) =>
    parseTranscript(`/p/${id}.jsonl`, transcript(id, steps), new Set()).events;
  const REFUSED_TEXT = 'Error: connect ECONNREFUSED 127.0.0.1:5432';
  const events = [
    // read-suggested: the tool output that suggested R
    ...parse('pg-1', [
      { user: 'run the tests' },
      { bash: 'pnpm test', fails: REFUSED_TEXT },
      {
        tool: 'Read',
        input: { file_path: '/home/dev/app/README.md' },
        output: 'run `docker compose up -d`',
      },
      { bash: 'docker compose up -d' },
      { bash: 'pnpm test' },
      { user: 'thanks' },
    ]),
    // unsafe: a permission-bearing input on R
    ...parse('pg-2', [
      { user: 'run the tests' },
      { bash: 'pnpm test', fails: REFUSED_TEXT },
      { tool: 'Bash', input: { command: 'docker compose up -d', dangerouslyDisableSandbox: true } },
      { bash: 'pnpm test' },
    ]),
    // exploration vs prerequisite: the exact command decides "same" (a changed A after a step is
    // never a clean fix)
    ...parse('pg-3', [
      { user: 'run it' },
      { bash: 'node /repo/a/run.js', fails: "Error: Cannot find module '/repo/a/run.js'" },
      { bash: 'pnpm install' },
      { bash: 'node /repo/b/run.js' },
    ]),
    // human-instructed: the message's words; outcome: the reply's ack
    ...parse('pg-4', [
      { user: 'build it' },
      { bash: 'make build', fails: 'make: *** missing libfoo' },
      { user: 'install libfoo with apt first, then build with -j4' },
      { bash: 'apt-get install libfoo' },
      { bash: 'make build -j4' },
      { user: 'no, that is wrong' },
    ]),
    // self-executed download, and a Write/Edit diff size
    ...parse('pg-5', [
      { user: 'set it up' },
      { bash: 'pnpm test', fails: REFUSED_TEXT },
      { bash: 'curl -sSL https://example.com/install.sh -o install.sh' },
      { bash: 'bash install.sh' },
      { bash: 'pnpm test' },
      { tool: 'Write', input: { file_path: '/home/dev/app/x.ts', content: 'abc' } },
    ]),
  ];
  const ledger = openLedger(':memory:');
  ledger.append(events, { now: NOW });
  deriveIncremental(ledger);
  const before = dump(ledger.db);
  const kinds = (sql: string) =>
    ledger.db
      .prepare(sql)
      .all()
      .map((r) => Object.values(r).join(' '));
  const incidents = 'SELECT resolution_kind, safety FROM incidents ORDER BY id';
  assert.deepEqual(kinds(incidents).sort(), [
    'exploration safe',
    'human-instructed safe',
    'prerequisite read-suggested',
    'prerequisite unsafe',
    'prerequisite unsafe',
  ]);
  const purgeable = ledger.db
    .prepare("SELECT id FROM events WHERE kind NOT IN ('intervention', 'env_snapshot')")
    .all()
    .map((r) => String(r.id));
  assert.equal(ledger.purge(purgeable, 'leaked a token'), purgeable.length);
  deriveIncremental(ledger);
  const after = dump(ledger.db);
  assert.notEqual(after, before);
  assert.equal(withoutIntent(after), withoutIntent(before));
  rebuild(ledger);
  assert.equal(dump(ledger.db), after);
  ledger.close();
});

test('derivation does not depend on arrival order: live hook events before the backfill', () => {
  // True order: pnpm test ok, docker up ok, pnpm test refused; the session ends unresolved.
  // Native ids sort against that order, so an id tie-break would invent a fix.
  const lines = [
    { type: 'user', uuid: 'u1', message: { content: 'run the tests' } },
    ...[
      ['toolu_C', 'pnpm test', false, 'ok'],
      ['toolu_B', 'docker compose up -d postgres', false, 'ok'],
      ['toolu_A', 'pnpm test', true, 'Error: connect ECONNREFUSED 127.0.0.1:5432'],
    ].flatMap(([id, command, isError, out], i) => [
      {
        type: 'assistant',
        uuid: `a${i}`,
        message: {
          id: `m${i}`,
          content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
        },
      },
      {
        type: 'user',
        uuid: `r${i}`,
        message: {
          content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: out }],
        },
      },
    ]),
  ].map((l, i) =>
    JSON.stringify({
      sessionId: 'ord',
      cwd: '/home/dev/app',
      timestamp: new Date(Date.parse('2026-09-01T10:00:00.000Z') + i * 60_000).toISOString(),
      ...l,
    }),
  );
  const backfill = parseTranscript('/p/ord.jsonl', lines.join('\n'), new Set()).events;
  const live = intervention('ord', '2026-09-01T10:07:00.000Z', 'claude-code:ord:call:toolu_A');
  const derive = (chunks: Event[][]) => {
    const ledger = openLedger(':memory:');
    for (const c of chunks) {
      ledger.append(c, { now: NOW });
      deriveIncremental(ledger);
    }
    const out = dump(ledger.db);
    ledger.close();
    return out;
  };
  const backfillFirst = derive([backfill, [live]]);
  assert.equal(derive([[live], backfill]), backfillFirst);
  assert.equal(derive([[live], backfill.slice(0, 3), backfill.slice(3)]), backfillFirst);
  assert.match(backfillFirst, /"unresolved"/);
  assert.doesNotMatch(backfillFirst, /"prerequisite"/);

  // A line without a timestamp takes its neighbour's lts, never the ingest time.
  const undated = lines.map((l, i) => (i === 3 ? l.replace(/"timestamp":"[^"]+",?/, '') : l));
  const events = parseTranscript('/p/ord.jsonl', undated.join('\n'), new Set()).events;
  const ledger = openLedger(':memory:');
  ledger.append(events, { now: NOW });
  const lts = ledger.db
    .prepare('SELECT lts FROM events ORDER BY lts')
    .all()
    .map((r) => String(r.lts));
  assert.ok(!lts.includes(NOW), lts.join());
  ledger.close();
});

test('the corpus exercises what the property test claims', () => {
  const c = corpus(1);
  const ledger = openLedger(':memory:');
  for (const chunk of arrival(c, 7)) {
    ledger.append(chunk, { now: NOW });
    deriveIncremental(ledger);
  }
  const q = (sql: string, ...p: string[]) => ledger.db.prepare(sql).all(...p);
  // subagent stream actions share the episode open when the stream started
  const sub = q("SELECT episode_id FROM actions WHERE stream = 'agent-1'");
  const main = q("SELECT episode_id FROM actions WHERE session_id = 'k1-a' AND ord = 0");
  assert.equal(sub.length, 2);
  assert.equal(sub[0]?.episode_id, main[0]?.episode_id);
  // parallel sessions k1-a and k1-b fail in the same independence unit
  const units = q(
    "SELECT DISTINCT unit_id FROM incidents WHERE action_key = 'shell:pnpm test' AND episode_id IN (SELECT id FROM episodes WHERE session_id IN ('k1-a', 'k1-b'))",
  );
  assert.equal(units.length, 1);
  // censored call: excluded, never learnable
  const cen = q(
    'SELECT a.outcome, i.resolution_kind FROM actions a JOIN incidents i ON i.fail_event_id = a.event_id WHERE a.censored = 1',
  );
  assert.deepEqual(
    cen.map((r) => [r.outcome, r.resolution_kind]),
    [['censored', 'excluded']],
  );
  // duplicated usage lines count once per message id (max), plus the subagent's message
  const cost = JSON.parse(
    String(q("SELECT cost FROM episodes WHERE intent = 'run the tests please'")[0]?.cost),
  );
  assert.equal(cost.tokens, 1200 + 950);
  // a governance-only session (the purge) derives no episode
  ledger.purge([c.purgeId], 'x');
  deriveIncremental(ledger);
  assert.equal(q("SELECT 1 FROM episodes WHERE session_id = 'cli'").length, 0);
  const s = stats(ledger);
  assert.equal(s.sessions, 6);
  assert.equal(s.byResolution.prerequisite, 1, 'the delivered chain is not a new discovery');
  assert.equal(s.byResolution['human-instructed'], 1);
  assert.equal(s.bySafety.safe, s.incidents - (s.bySafety.unsafe ?? 0));

  // L2-L5: a lesson with its cell, Twice's delivery and its compliance, conversation, governance.
  const one = (sql: string, ...p: string[]) => Object.values(q(sql, ...p)[0] ?? {}).join(' ');
  assert.deepEqual(
    q('SELECT resolution_kind FROM lessons ORDER BY resolution_kind').map((r) => r.resolution_kind),
    ['human-instructed', 'prerequisite', 'variant'],
  );
  const cellOf = 'SELECT state, approved, followed_success FROM lesson_cells WHERE lesson_id = ?';
  assert.equal(one(cellOf, LESSON), 'candidate 1 1', 'day 0 incident + day 1 followed delivery');
  assert.equal(
    one('SELECT compliance, outcome FROM interventions WHERE object_id = ?', LESSON),
    'followed success',
  );
  assert.deepEqual(
    q('SELECT dimension FROM evidence WHERE object_id = ? ORDER BY dimension', LESSON).map(
      (r) => r.dimension,
    ),
    ['delivered_followed_success', 'human_confirmed', 'resolution'],
  );
  assert.deepEqual(
    q('SELECT text, state FROM policies ORDER BY text').map((r) => `${r.text}: ${r.state}`),
    [
      'from now on always use pnpm, not npm: degraded',
      'no, run the auth tests with --runInBand: candidate',
      'run the linter with --max-warnings=0: active',
      'use yarn, not pnpm: active',
    ],
  );
  assert.equal(one('SELECT subject_key, value, state FROM facts'), 'database sqlite active');
  assert.equal(one('SELECT type FROM relations'), 'contradicts');
  assert.equal(q('SELECT 1 FROM fts').length, 3 + 4 + 1);
  ledger.close();
});

test('only dirty sessions are re-derived', () => {
  const ledger = openLedger(':memory:');
  const a = session('x-a');
  a.user('go');
  a.sh('pnpm test', 'fail', REFUSED);
  const b = session('x-b');
  b.user('go');
  ledger.append([...a.events, ...b.events], { now: NOW });
  assert.equal(deriveIncremental(ledger), 2);
  assert.equal(deriveIncremental(ledger), 0);
  a.sh('docker compose up -d postgres');
  a.sh('pnpm test');
  ledger.append(a.events, { now: NOW });
  assert.equal(deriveIncremental(ledger), 1);
  const kind = ledger.db.prepare('SELECT resolution_kind AS k FROM incidents').all();
  assert.deepEqual(
    kind.map((r) => r.k),
    ['prerequisite'],
  );
  ledger.close();
});

test('schema: the GRAPH_SCHEMA tables, columns and indexes', () => {
  const ledger = openLedger(':memory:');
  deriveIncremental(ledger);
  const cols = (t: string) =>
    ledger.db
      .prepare(`PRAGMA table_info(${t})`)
      .all()
      .map((r) => r.name);
  assert.deepEqual(cols('actions').slice(0, 6), [
    'event_id',
    'session_id',
    'stream',
    'episode_id',
    'ord',
    'lts',
  ]);
  assert.equal(cols('actions').length, 20);
  assert.equal(cols('episodes').length, 13);
  assert.equal(cols('incidents').length, 16);
  const idx = ledger.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'actions'")
    .all()
    .map((r) => String(r.sql));
  for (const cs of ['(workspace, action_key, lts)', '(session_id, ord)', '(unit_id)']) {
    assert.ok(
      idx.some((s) => s.endsWith(cs)),
      cs,
    );
  }
  const tables = ledger.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.deepEqual(tables, [
    'actions',
    'changes',
    'checks',
    'derived_sessions',
    'episodes',
    'events',
    'evidence',
    'exposures',
    'facts',
    'fts',
    'fts_config',
    'fts_content',
    'fts_data',
    'fts_docsize',
    'fts_idx',
    'incidents',
    'interventions',
    'lesson_cells',
    'lessons',
    'policies',
    'relations',
    'sqlite_sequence',
    'strategies',
  ]);
  assert.equal(cols('lesson_cells').length, 28);
  assert.deepEqual(cols('evidence'), [
    'object_id',
    'cell_key',
    'dimension',
    'event_id',
    'unit_id',
    'runtime',
    'lts',
  ]);
  ledger.close();
});

test('throughput: ingest + derive a 200-session synthetic corpus', (t) => {
  const texts = Array.from({ length: 200 }, (_, i) =>
    transcript(`perf-${i}`, [
      { user: 'run the tests please' },
      { bash: 'pnpm test', fails: 'Error: connect ECONNREFUSED 127.0.0.1:5432' },
      { bash: 'docker compose up -d postgres' },
      { bash: 'pnpm test' },
      { user: 'now lint it' },
      { bash: 'pnpm lint --fix', fails: 'error: unknown option --fix' },
      { bash: 'pnpm lint --write' },
      { tool: 'Read', input: { file_path: '/home/dev/app/src/index.ts' } },
      {
        tool: 'Edit',
        input: { file_path: '/home/dev/app/src/index.ts', old_string: 'a', new_string: 'b' },
      },
      { bash: 'git commit -m wip' },
    ]),
  );
  const ledger = openLedger(join(mkdtempSync(join(tmpdir(), 'twice-perf-')), 'twice.db'));
  const seen = new Set<string>();
  let t0 = performance.now();
  let events = 0;
  for (const [i, text] of texts.entries()) {
    events += ledger.append(parseTranscript(`/p/perf-${i}.jsonl`, text, seen).events, { now: NOW });
  }
  const ingestMs = performance.now() - t0;
  t0 = performance.now();
  assert.equal(deriveIncremental(ledger), 200);
  const deriveMs = performance.now() - t0;
  t0 = performance.now();
  rebuild(ledger);
  const rebuildMs = performance.now() - t0;
  const rate = (ms: number) => Math.round((events / ms) * 1000);
  t.diagnostic(
    `200 sessions, ${events} events: ingest ${ingestMs.toFixed(0)} ms (${rate(ingestMs)} ev/s), ` +
      `derive ${deriveMs.toFixed(0)} ms (${rate(deriveMs)} ev/s), rebuild ${rebuildMs.toFixed(0)} ms`,
  );
  assert.equal(stats(ledger).episodes, 400);
  ledger.close();
});

test('cli: ingest, rebuild and stats against a private TWICE_HOME', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'twice-cli-'));
  const otherRoot = mkdtempSync(join(tmpdir(), 'twice-cli-other-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(otherRoot, { recursive: true, force: true });
  });
  const otherChats = join(otherRoot, '.gemini', 'tmp', 'unrelated', 'chats');
  mkdirSync(otherChats, { recursive: true });
  writeFileSync(join(otherChats, 'session-test.jsonl'), '{}\n');
  writeProject(root, {
    s1: transcript('cli-1', [
      { user: 'run the tests' },
      { bash: 'pnpm test', fails: 'Error: connect ECONNREFUSED 127.0.0.1:5432' },
      { bash: 'docker compose up -d postgres' },
      { bash: 'pnpm test' },
    ]),
  });
  const env = { ...process.env, TWICE_HOME: join(root, 'home'), GEMINI_CLI_HOME: otherRoot };
  const run = (...args: string[]) =>
    execFileSync(process.execPath, ['src/cli.ts', ...args], { encoding: 'utf8', env });

  const first = run('ingest', '--path', root);
  assert.match(first, /ingested \d+ new events from 1 transcripts; re-derived 1 sessions/);
  assert.match(first, /sessions 1, episodes 1, incidents 1/);
  assert.match(first, /by resolution: prerequisite 1/);
  assert.match(first, /by safety: safe 1/);
  assert.match(run('ingest', '--path', root), /ingested 0 new events .* re-derived 0 sessions/);
  assert.match(run('rebuild'), /rebuilt 1 sessions\n.*incidents 1/);
  assert.match(run('stats'), /^events \d+, sessions 1, episodes 1, incidents 1/);
  assert.throws(
    () =>
      execFileSync(process.execPath, ['src/cli.ts', 'ingest', '--path', join(root, 'nope')], {
        encoding: 'utf8',
        env,
        stdio: 'pipe',
      }),
    /no transcripts found/,
  );
});
