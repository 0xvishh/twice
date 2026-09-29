// Governance (GRAPH_SCHEMA "Forget, correct, purge"): approve / off / forget / correct from the
// CLI, anchored to immutable event ids and re-resolved under the current code on every rebuild.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event } from '../../src/events.ts';
import { h, KEY_VER } from '../../src/experience/index.ts';
import { deriveIncremental, dump, rebuild } from '../../src/knowledge/index.ts';
import { unresolvedGovernance, why } from '../../src/learn/index.ts';
import { session } from '../experience/build.ts';
import {
  A,
  cell,
  cli,
  day,
  derived,
  intervention,
  NOW,
  onlyLesson,
  PG,
  pgFix,
  REFUSED,
  rows,
  target,
  verifiedCorpus,
} from './build.ts';

const firstFail = (events: Event[]) => events.find((e) => e.kind === 'tool_call')?.id as string;

test('approve: human_confirmed (+3 alpha) and approved on every cell of the lesson', () => {
  const base = verifiedCorpus(3);
  const anchor = firstFail(base);
  const ledger = derived([...base, cli('approve', day(8), target('lesson', anchor))]);
  const c = cell(ledger.db);
  assert.deepEqual([c?.approved, c?.alpha, c?.beta], [1, 9, 1]);
  assert.equal(
    rows(ledger.db, "SELECT 1 FROM evidence WHERE dimension = 'human_confirmed'").length,
    1,
  );
  ledger.close();
});

test('approve unlocks a proactive (pre-action) steer when the base rate is >= 0.9', () => {
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  const ignored = [9, 10].flatMap((d) => {
    const s = session(`i${d}`, { start: day(d) });
    s.user('go');
    const fail = s.sh('pnpm test', 'fail', REFUSED);
    intervention(s, fail, id);
    s.sh('pnpm test', 'fail', REFUSED);
    return s.events;
  });
  const before = derived([...base, ...ignored]);
  assert.deepEqual([cell(before.db)?.level, cell(before.db)?.at], ['steer', 'post_failure']);
  before.close();
  const after = derived([
    ...base,
    ...ignored,
    cli('approve', day(11), target('lesson', firstFail(base))),
  ]);
  assert.deepEqual([cell(after.db)?.level, cell(after.db)?.at], ['steer', 'pre_action']);
  after.close();
});

test('off retires the lesson, and later evidence does not revive it', () => {
  const base = verifiedCorpus(3);
  const ledger = derived([
    ...base,
    cli('off', day(8), target('lesson', firstFail(base))),
    ...pgFix('later', day(9), { blind: 1 }).s.events,
  ]);
  assert.deepEqual([cell(ledger.db)?.state, cell(ledger.db)?.level], ['retired', 'explain']);
  ledger.close();
});

test('forget sets an evidence cutoff: the lesson re-forms only from strictly later evidence, and a rebuild keeps it', () => {
  const base = verifiedCorpus(3);
  const forget = cli('forget', day(8), target('lesson', firstFail(base)));
  const later = pgFix('later', day(9)).s.events;
  const ledger = derived([...base, forget]);
  const c = cell(ledger.db);
  assert.deepEqual(
    [c?.state, c?.a, c?.units, c?.evidence_cutoff_lts],
    ['retired', 0, 0, forget.ts],
  );
  assert.equal(
    rows(ledger.db, 'SELECT 1 FROM evidence').length,
    0,
    'evidence before the cutoff is gone',
  );

  ledger.append(later, { now: NOW });
  deriveIncremental(ledger);
  const c2 = cell(ledger.db);
  assert.deepEqual([c2?.state, c2?.a, c2?.units], ['tentative', 1, 1]);
  const incremental = dump(ledger.db);
  rebuild(ledger);
  assert.equal(dump(ledger.db), incremental, 'the cutoff survives a rebuild');
  assert.equal(cell(ledger.db)?.evidence_cutoff_lts, forget.ts);
  const w = why(ledger.db, onlyLesson(ledger.db), NOW);
  assert.deepEqual(
    w.incidents.map((i) => i.lts),
    [later[1]?.ts],
    'why shows only evidence after the cutoff',
  );
  ledger.close();
});

test('correct degrades the lesson and appends a user policy that contradicts it', () => {
  const base = verifiedCorpus(3);
  const ledger = derived([
    ...base,
    cli('correct', day(8), {
      ...target('lesson', firstFail(base)),
      text: 'never run docker compose here, use `make db`',
    }),
  ]);
  const id = onlyLesson(ledger.db);
  const c = cell(ledger.db);
  assert.deepEqual([c?.state, c?.beta], ['degraded', 1 + 3]);
  const p = rows(ledger.db, 'SELECT id, state, authority, polarity FROM policies')[0];
  assert.deepEqual([p?.state, p?.authority, p?.polarity], ['active', 'user', 'dont']);
  assert.deepEqual(
    rows(ledger.db, 'SELECT src, type, dst FROM relations').map((r) => [r.src, r.type, r.dst]),
    [[p?.id, 'contradicts', id]],
  );
  ledger.close();
});

test('anchors survive a key_ver change: the anchor is re-derived, a stale key is ignored', () => {
  const base = verifiedCorpus(3);
  const anchor = firstFail(base);
  // written by an older Twice: a key tuple and key_ver that no longer mean anything
  const old = cli('approve', day(8), {
    target: { kind: 'lesson', anchorEventId: anchor, key: ['v0', 'x'], keyVer: 0 },
  });
  const ledger = derived([...base, old]);
  assert.equal(cell(ledger.db)?.approved, 1);
  ledger.close();

  // anchored to a call that formed no incident: the key is used only under the current key_ver
  const key = ['shell', A, PG[0], PG[1], 'prerequisite', ['docker compose up -d']];
  const byKey = cli('approve', day(8), {
    target: { kind: 'lesson', anchorEventId: 'nope', key, keyVer: KEY_VER },
  });
  const staleKey = cli('approve', day(8, 11), {
    target: { kind: 'lesson', anchorEventId: 'nope', key, keyVer: KEY_VER + 1 },
  });
  const two = derived([...base, byKey, staleKey]);
  assert.equal(onlyLesson(two.db), h('l-', ...key));
  assert.equal(cell(two.db)?.alpha, 6 + 3, 'one approval resolved');
  assert.deepEqual(
    unresolvedGovernance(two.db).map((u) => u.eventId),
    [staleKey.id],
    'unresolvable governance is reported, never dropped silently',
  );
  two.close();
});

test('an intervention event anchors the lesson it delivered', () => {
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  const s = session('d', { start: day(9) });
  s.user('go');
  const fail = s.sh('pnpm test', 'fail', REFUSED);
  const v = intervention(s, fail, id);
  const ledger = derived([...base, ...s.events, cli('off', day(10), target('lesson', v))]);
  assert.equal(cell(ledger.db)?.state, 'retired');
  ledger.close();
});

test('policy and fact governance: approve a candidate, correct a policy, forget a fact', () => {
  const s = session('conv', { start: day(0) });
  const soft = s.user('no, run the auth tests with --runInBand');
  const hard = s.user('always use npm');
  const fact = s.user('our database is postgres');
  const ledger = derived([
    ...s.events,
    cli('approve', day(1), target('policy', soft)),
    cli('correct', day(2), { ...target('policy', hard), text: 'use pnpm, not npm' }),
    cli('forget', day(3), target('fact', fact)),
    cli('off', day(4), target('fact', 'no-such-event')),
  ]);
  const p = rows(
    ledger.db,
    'SELECT text, state, verification, authority FROM policies ORDER BY text',
  );
  assert.deepEqual(
    p.map((r) => [r.text, r.state, r.verification, r.authority]),
    [
      ['always use npm', 'degraded', 'unverified', 'user'],
      ['no, run the auth tests with --runInBand', 'active', 'confirmed', 'user'],
      ['use pnpm, not npm', 'active', 'unverified', 'user'],
    ],
  );
  assert.equal(rows(ledger.db, "SELECT 1 FROM relations WHERE type = 'contradicts'").length, 1);
  assert.equal(rows(ledger.db, 'SELECT state FROM facts')[0]?.state, 'retired');
  assert.equal(unresolvedGovernance(ledger.db).length, 1);
  ledger.close();
});

test('governance from anywhere but the CLI on a TTY is refused by the ledger', () => {
  const ledger = derived([]);
  assert.throws(
    () =>
      ledger.append(
        [
          cli('approve', day(1), target('lesson', 'x'), {
            channel: 'mcp',
            provenance: 'agent-relayed',
          }),
        ],
        {
          now: NOW,
        },
      ),
    /accepted only from the CLI/,
  );
  ledger.close();
});

test('why: the full evidence chain of a lesson', () => {
  const base = verifiedCorpus(3);
  const ledger = derived(base);
  const id = onlyLesson(ledger.db);
  const w = why(ledger.db, id, NOW);
  assert.equal(w.kind, 'lesson');
  assert.equal(w.incidents.length, 5);
  assert.ok(
    w.incidents.every((i) => i.failEventId && i.resolvedEventId && i.stepEventIds.length === 1),
  );
  const c = w.cells[0];
  assert.deepEqual(
    [c?.heldOut.a, c?.heldOut.d, c?.heldOut.pass, c?.baseRate, c?.necessity],
    [3, 3, true, 1, 1],
  );
  assert.deepEqual(
    w.history
      .filter((x) => x.action === 'transition' || x.action === 'form')
      .map((x) => x.to_state),
    ['tentative', 'candidate', 'shadow', 'verified'],
  );
  assert.equal(w.evidence.length, 5);
  assert.match(w.invalidation[0] ?? '', /service starts on its own/);
  assert.equal(why(ledger.db, 'nothing', NOW).kind, 'unknown');
  ledger.close();
});
