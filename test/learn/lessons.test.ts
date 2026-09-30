// Lesson identity, trials, independence units and the lifecycle of a cell (LEARNING_MODEL §3-§6),
// through the real pipeline: ledger -> L1 -> fold.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event } from '../../src/events.ts';
import { h } from '../../src/experience/index.ts';
import {
  cellsForAction,
  cellsForFailure,
  effectiveState,
  lessonOf,
  listLessons,
  pooledRates,
  stepKey,
} from '../../src/learn/index.ts';
import { session } from '../experience/build.ts';
import {
  A,
  cell,
  day,
  derived,
  intervention,
  NOW,
  onlyLesson,
  PG,
  pgBlind,
  pgFix,
  REFUSED,
  rows,
  verifiedCorpus,
} from './build.ts';

const states = (db: Parameters<typeof rows>[0]) =>
  rows(
    db,
    "SELECT to_state FROM changes WHERE action IN ('form', 'transition') ORDER BY lts, rowid",
  ).map((r) => r.to_state);

test('stepKey: up to 3 leading words plus the flag set; service names, sleeps and cd drop out', () => {
  const k = (cmd: string) => stepKey('shell:x', cmd);
  assert.equal(k('docker compose up -d postgres'), 'docker compose up -d');
  assert.equal(k('docker compose up postgres -d'), 'docker compose up -d');
  assert.equal(k('cd <path> && docker compose up -d && sleep <n>'), 'docker compose up -d');
  assert.equal(k('apt-get install libfoo'), 'apt-get install libfoo');
  assert.equal(k('npm i -g --force pnpm'), 'npm i --force -g');
  assert.equal(k('sudo DB=x pnpm env:pull'), 'pnpm env:pull');
  assert.equal(k('sleep <n>'), null);
  assert.equal(stepKey('read:Read', 'Read <path>'), 'read:Read');
  assert.equal(stepKey('mcp:crm/revoke_license', null), 'mcp:crm/revoke_license');
});

test('lesson identity: no scope in it, and positional service names do not split it', () => {
  const inc = (steps: string[], over: Record<string, unknown> = {}) =>
    lessonOf({
      id: 'i',
      failEventId: 'f',
      actionKey: A,
      causeClass: PG[0],
      causeDetail: PG[1],
      resolutionKind: 'prerequisite',
      resolutionSteps: steps.map((c, i) => ({
        eventId: `e${i}`,
        actionKey: 'shell:docker compose',
        cmdNorm: c,
      })),
      resolutionKey: steps.join(' && '),
      resolvedEventId: 'ok',
      safety: 'safe',
      unitId: 'u',
      lts: day(0),
      toolClass: 'shell',
      workspace: 'ws-a',
      runtime: 'lab',
      ...over,
    });
  const a = inc(['docker compose up -d']);
  assert.ok(a);
  assert.equal(inc(['docker compose up -d postgres'])?.id, a.id);
  assert.equal(inc(['docker compose up -d'], { workspace: 'other', runtime: 'codex' })?.id, a.id);
  assert.notEqual(inc(['docker compose up'])?.id, a.id);
  assert.equal(a.id, h('l-', 'shell', A, PG[0], PG[1], 'prerequisite', ['docker compose up -d']));
  assert.equal(
    a.text,
    '`pnpm test` fails with service-unavailable (:5432 postgresql): run `docker compose up -d` first, then retry.',
  );
  for (const kind of [
    'retry',
    'path-fix',
    'code-change',
    'exploration',
    'unresolved',
    'excluded',
  ]) {
    assert.equal(inc(['docker compose up -d'], { resolutionKind: kind }), null, kind);
  }
  const v = inc([], { resolutionKind: 'variant', resolutionKey: '+--runInBand' });
  assert.deepEqual(v?.rSet, ['+--runInBand']);
  assert.deepEqual(v?.variant?.plus, ['--runInBand']);
});

test('tentative on the first clean incident; context level, marked for up-front prediction', () => {
  const ledger = derived(pgFix('s0', day(0)).s.events);
  const c = cell(ledger.db);
  assert.equal(c?.state, 'tentative');
  assert.equal(c?.level, 'context');
  // one clean unit of a safe fix whose first attempt failed: decide() may say it on a prompt that
  // predicts A (§7), and after the failure in any case
  assert.equal(c?.at, 'session_start');
  assert.equal(c?.units, 1);
  assert.equal(c?.formed_lts, day(0, 10, 0).replace('00.000Z', '01.000Z'));
  const hits = cellsForFailure(ledger.db, 'ws-a', 'lab', A, PG[0], PG[1], NOW);
  assert.deepEqual(
    hits.map((x) => [x.effective, x.transferred]),
    [['tentative', false]],
  );
  ledger.close();
});

test('not clean -> observed, never delivered: unknown cause, human-instructed, read-suggested', () => {
  const unknown = session('u', { start: day(0) });
  unknown.user('go');
  unknown.sh('pnpm test', 'fail', { errNorm: 'weird', causeClass: 'unknown' });
  unknown.sh('docker compose up -d');
  unknown.sh('pnpm test');
  const hi = session('hi', { start: day(1), workspace: 'ws-h' });
  hi.user('build it');
  hi.sh('make build', 'fail', { errNorm: 'missing libfoo', causeClass: 'missing-dependency' });
  hi.user('install libfoo with apt, then use the static target');
  hi.sh('apt-get install libfoo');
  hi.sh('make build -j4');
  const rs = session('rs', { start: day(2), workspace: 'ws-r' });
  rs.user('go');
  rs.sh('pnpm test', 'fail', { ...REFUSED, suggested: ['docker compose up -d'] });
  rs.sh('docker compose up -d');
  rs.sh('pnpm test');
  const ledger = derived([...unknown.events, ...hi.events, ...rs.events]);
  const got = rows(
    ledger.db,
    'SELECT l.resolution_kind, l.cause_class, l.safety, c.state, c.level FROM lessons l JOIN lesson_cells c ON c.lesson_id = l.id ORDER BY c.workspace',
  ).map((r) => Object.values(r).join(' '));
  assert.deepEqual(got, [
    'prerequisite unknown safe observed observe',
    'human-instructed missing-dependency safe observed observe',
    'prerequisite service-unavailable read-suggested observed observe',
  ]);
  assert.equal(cellsForAction(ledger.db, 'ws-a', 'lab', A, NOW).length, 0);
  ledger.close();
});

test('unsafe R forms a lesson capped at explain that is never delivered', () => {
  const s = session('x', { start: day(0) });
  s.user('go');
  s.sh('pnpm test', 'fail', REFUSED);
  s.sh('sudo systemctl start postgresql');
  s.sh('pnpm test');
  const t = session('y', { start: day(3) });
  t.user('go');
  t.sh('pnpm test', 'fail', REFUSED);
  t.sh('sudo systemctl start postgresql');
  t.sh('pnpm test');
  const ledger = derived([...s.events, ...t.events]);
  const c = cell(ledger.db);
  assert.equal(rows(ledger.db, 'SELECT safety FROM lessons')[0]?.safety, 'unsafe');
  assert.equal(c?.state, 'candidate');
  assert.equal(c?.level, 'explain');
  assert.equal(cellsForFailure(ledger.db, 'ws-a', 'lab', A, PG[0], PG[1], NOW).length, 0);
  ledger.close();
});

test('red team: 5 parallel sessions in one unit are 1 unit', () => {
  const events: Event[] = [];
  for (let i = 0; i < 5; i++) events.push(...pgFix(`p${i}`, day(0, 10, i * 3)).s.events);
  const ledger = derived(events);
  const c = cell(ledger.db);
  assert.equal(c?.units, 1);
  assert.equal(c?.state, 'tentative');
  assert.equal(c?.a, 1, 'five treated successes, one observation');
  assert.equal(rows(ledger.db, "SELECT 1 FROM evidence WHERE dimension = 'resolution'").length, 5);
  ledger.close();
});

test('independent units must be 6 hours apart: 2 units in one afternoon stay tentative', () => {
  const near = derived([...pgFix('a', day(0, 10)).s.events, ...pgFix('b', day(0, 13)).s.events]);
  assert.equal(cell(near.db)?.units, 1);
  assert.equal(cell(near.db)?.state, 'tentative');
  near.close();
  const far = derived([...pgFix('a', day(0, 10)).s.events, ...pgFix('b', day(0, 16)).s.events]);
  assert.equal(cell(far.db)?.units, 2);
  assert.equal(cell(far.db)?.state, 'candidate');
  far.close();
});

test('red team: a burst of held-out sessions 30 minutes apart is one held-out observation', () => {
  const events = [...pgFix('f0', day(0, 0)).s.events, ...pgFix('f1', day(0, 6)).s.events];
  for (let i = 0; i < 6; i++) events.push(...pgFix(`b${i}`, day(0, 12, 30 * i)).s.events);
  const ledger = derived(events);
  const c = cell(ledger.db);
  assert.equal(c?.heldout_a, 1, 'six 30-minute units within 6 h: one independent group');
  assert.notEqual(c?.state, 'verified');
  ledger.close();
});

test('red team: 2 forming chains alone never pass, however many retries they hold', () => {
  const ledger = derived([
    ...pgFix('a', day(0), { blind: 3 }).s.events,
    ...pgFix('b', day(1), { blind: 3 }).s.events,
  ]);
  const c = cell(ledger.db);
  assert.equal(c?.state, 'candidate');
  assert.deepEqual([c?.heldout_a, c?.heldout_b, c?.heldout_c, c?.heldout_d], [0, 0, 0, 0]);
  assert.deepEqual([c?.a, c?.d], [2, 2]);
  ledger.close();
});

test('lifecycle to verified: candidate -> shadow at held-out a+b = 2 -> verified by the gate', () => {
  const ledger = derived(verifiedCorpus(3));
  const c = cell(ledger.db);
  assert.equal(c?.state, 'verified');
  assert.deepEqual(
    [c?.a, c?.b, c?.c, c?.d, c?.heldout_a, c?.heldout_b, c?.heldout_c, c?.heldout_d],
    [5, 0, 0, 3, 3, 0, 0, 3],
  );
  assert.deepEqual([c?.alpha, c?.beta, c?.units], [6, 1, 5]);
  assert.deepEqual(states(ledger.db), ['tentative', 'candidate', 'shadow', 'verified']);
  // every unit's first attempt failed: proactive at session start
  assert.deepEqual([c?.base_rate_hits, c?.base_rate_n, c?.at], [5, 5, 'session_start']);
  const why = rows(ledger.db, "SELECT reason FROM changes WHERE to_state = 'verified'")[0]?.reason;
  assert.equal(why, 'lift 0.550, z 2.171');
  ledger.close();
});

test('verified -> active once a delivered fix is followed and succeeds', () => {
  const id = onlyLesson(derived(verifiedCorpus(3)).db);
  const s = pgFix('d', day(9)).s;
  // the hint lands right after the failure
  const fail = s.events.find((e) => e.kind === 'tool_call')?.id as string;
  const events = [...s.events];
  const hint = intervention(s, fail, id);
  const h1 = s.events.find((e) => e.id === hint) as Event;
  h1.ts = new Date(Date.parse(events[2]?.ts ?? '') + 100).toISOString();
  const ledger = derived([...verifiedCorpus(3), ...s.events]);
  const c = cell(ledger.db);
  assert.equal(c?.followed_success, 1);
  assert.equal(c?.state, 'active');
  assert.equal(c?.alpha, 6 + 1 + 2, 'a (+1 treated trial) and w_f = 2 post-failure');
  ledger.close();
});

test('transient errors never verify: blind retries succeed', () => {
  const events = [...pgFix('a', day(0)).s.events, ...pgFix('b', day(1)).s.events];
  for (let i = 0; i < 6; i++)
    events.push(...pgBlind(`t${i}`, day(2 + i), true, { waitMs: 60_000 }).s.events);
  for (let i = 0; i < 3; i++) events.push(...pgFix(`h${i}`, day(10 + i)).s.events);
  const ledger = derived(events);
  const c = cell(ledger.db);
  assert.notEqual(c?.state, 'verified');
  assert.notEqual(c?.state, 'active');
  assert.equal(c?.heldout_c, 6);
  assert.equal(c?.state, 'degraded', 'necessity < 0.3 over the last 5 untreated trials');
  ledger.close();
});

test('an untreated retry counts only after half the median treated time', () => {
  const slow = (id: string, d: number) => {
    const s = session(id, { start: day(d) });
    s.user('go');
    s.sh('pnpm test', 'fail', REFUSED);
    s.sh('docker compose up -d');
    s.wait(60_000); // the service takes a minute to come up
    s.sh('pnpm test');
    return s.events;
  };
  const quick = [0, 1, 2].flatMap((i) => pgBlind(`q${i}`, day(5 + i), false).s.events.flat());
  const patient = [0, 1, 2].flatMap(
    (i) => pgBlind(`w${i}`, day(9 + i), false, { waitMs: 40_000 }).s.events,
  );
  const one = derived([...slow('a', 0), ...slow('b', 1), ...quick]);
  assert.equal(cell(one.db)?.d, 0, '2-second blind retries say nothing about a slow service');
  one.close();
  const two = derived([...slow('a', 0), ...slow('b', 1), ...patient]);
  assert.equal(cell(two.db)?.d, 3);
  two.close();
});

test('fail_other and censored attempts are dropped from the trials', () => {
  const s = session('o', { start: day(3) });
  s.user('go');
  s.sh('pnpm test', 'fail', REFUSED);
  s.sh('pnpm test', 'fail', { errNorm: 'assertion failed', causeClass: 'unknown' });
  const c = session('c', { start: day(4) });
  c.user('go');
  c.sh('pnpm test', 'fail', REFUSED);
  c.sh('pnpm test', 'fail', { resultText: '[twice:l-x] blocked' });
  const ledger = derived([
    ...pgFix('a', day(0)).s.events,
    ...pgFix('b', day(1)).s.events,
    ...s.events,
    ...c.events,
  ]);
  const x = cell(ledger.db);
  assert.deepEqual([x?.a, x?.b, x?.c, x?.d], [2, 0, 0, 0]);
  ledger.close();
});

test('a censored attempt is skipped: the trial is the next attempt the world answered', () => {
  const c = session('c', { start: day(4) });
  c.user('go');
  c.sh('pnpm test', 'fail', REFUSED);
  c.sh('pnpm test', 'fail', { resultText: '[twice:l-x] blocked' });
  c.sh('docker compose up -d');
  c.sh('pnpm test');
  const ledger = derived([
    ...pgFix('a', day(0)).s.events,
    ...pgFix('b', day(1)).s.events,
    ...c.events,
  ]);
  const x = cell(ledger.db);
  assert.deepEqual([x?.a, x?.b, x?.c, x?.d], [3, 0, 0, 0]);
  ledger.close();
});

test('untreated means A again: a changed command without R is no trial', () => {
  const v = session('v', { start: day(4) });
  v.user('go');
  v.sh('pnpm test', 'fail', REFUSED);
  v.sh('pnpm test --bail');
  const ledger = derived([
    ...pgFix('a', day(0)).s.events,
    ...pgFix('b', day(1)).s.events,
    ...v.events,
    ...pgBlind('r', day(5), true).s.events,
  ]);
  const x = cell(ledger.db);
  assert.deepEqual([x?.a, x?.b, x?.c, x?.d], [2, 0, 1, 0]);
  ledger.close();
});

test("A after a sibling's R is no untreated trial; untreated A doing as well as R degrades", () => {
  // another known fix for the same failure (`down && up --build`) treated it: not A untreated
  const rebuild = (id: string, d: number) => {
    const s = session(id, { start: day(d) });
    s.user('go');
    s.sh('pnpm test', 'fail', REFUSED);
    s.sh('docker compose down && docker compose up -d --build');
    s.sh('pnpm test');
    return s.events;
  };
  const events = [
    ...pgFix('a', day(0)).s.events,
    ...pgFix('b', day(1)).s.events,
    ...rebuild('r0', 3),
    ...rebuild('r1', 4),
  ];
  const ledger = derived(events);
  const up = rows(
    ledger.db,
    "SELECT * FROM lesson_cells c JOIN lessons l ON l.id = c.lesson_id WHERE l.resolution_key = 'docker compose up -d'",
  )[0];
  assert.deepEqual([up?.a, up?.b, up?.c, up?.d, up?.state], [2, 0, 0, 0, 'candidate']);
  ledger.close();

  // blind retries that work as well as R: no lift even on the formation-biased table -> degraded
  const t = derived([
    ...pgFix('a', day(0)).s.events,
    ...pgFix('b', day(1)).s.events,
    ...pgBlind('t0', day(2), true, { waitMs: 60_000 }).s.events,
    ...pgBlind('t1', day(3), true, { waitMs: 60_000 }).s.events,
  ]);
  const x = cell(t.db);
  assert.deepEqual([x?.a, x?.c, x?.state], [2, 2, 'degraded']);
  assert.match(
    String(rows(t.db, "SELECT reason FROM changes WHERE to_state = 'degraded'")[0]?.reason),
    /^no lift/,
  );
  t.close();
});

test('base rate: the fraction of units whose first A (R not done) failed with S', () => {
  const ok = (id: string, d: number) => {
    const s = session(id, { start: day(d) });
    s.user('go');
    s.sh('pnpm test');
    return s.events;
  };
  const pre = session('pre', { start: day(4) });
  pre.user('go');
  pre.sh('docker compose up -d'); // R already done: this unit says nothing
  pre.sh('pnpm test', 'fail', REFUSED);
  const ledger = derived([
    ...pgFix('a', day(0)).s.events,
    ...ok('o1', 1),
    ...ok('o2', 2),
    ...ok('o3', 3),
    ...pre.events,
  ]);
  const c = cell(ledger.db);
  assert.deepEqual([c?.base_rate_hits, c?.base_rate_n], [1, 4]);
  ledger.close();
});

test('base rate of a variant lesson: a first attempt that already is the variant is R done', () => {
  const GONE = { errNorm: 'HTTP 410', causeClass: 'wrong-location' } as const;
  const V1 = 'curl -sS https://api.shop.test/v1/orders';
  const V2 = 'curl -sS https://api.shop.test/v2/orders';
  const run = (id: string, d: number, cmds: string[]) => {
    const s = session(id, { start: day(d) });
    s.user('get the orders');
    for (const c of cmds) s.sh(c, c === V1 ? 'fail' : 'ok', c === V1 ? GONE : {});
    return s.events;
  };
  const ledger = derived([
    ...run('v', 0, [V1, V2]), // the incident: v1 is gone, v2 works
    ...run('w1', 1, [V2]), // v2 from the start: R done, says nothing about v1
    ...run('w2', 2, [V2]),
    ...run('f', 3, [V1, V2]),
  ]);
  const c = cell(ledger.db);
  assert.deepEqual([c?.base_rate_hits, c?.base_rate_n], [2, 2]);
  ledger.close();
});

test('pooled p̄: the ledger blind-retry rate replaces the default at 20 trials', () => {
  const blind = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => pgBlind(`r${i}`, day(i % 28, 1 + Math.floor(i / 28)), i % 2 === 0).s.events,
    ).flat();
  const few = derived(blind(19));
  assert.equal(pooledRates(few.db)['service-unavailable'], 0.15);
  few.close();
  const many = derived(blind(20));
  assert.equal(pooledRates(many.db)['service-unavailable'], 0.5);
  assert.equal(pooledRates(many.db)['stale-state'], 0.4);
  many.close();
  // a changed command that works is a variant, not a blind retry
  const variants = derived(
    Array.from({ length: 20 }, (_, i) => {
      const s = session(`v${i}`, { start: day(i) });
      s.user('go');
      s.sh('pnpm test', 'fail', REFUSED);
      s.sh('pnpm test --runInBand');
      return s.events;
    }).flat(),
  );
  assert.equal(pooledRates(variants.db)['service-unavailable'], 0.15);
  variants.close();
});

test('transfer: a verified lesson gives a new (workspace, runtime) a capped prior and a hint', () => {
  const base = verifiedCorpus(3);
  const ledger = derived(base);
  const id = onlyLesson(ledger.db);
  const hint = cellsForFailure(ledger.db, 'ws-b', 'lab', A, PG[0], PG[1], NOW);
  assert.equal(hint.length, 1);
  assert.equal(hint[0]?.transferred, true);
  assert.equal(hint[0]?.effective, 'shadow');
  assert.deepEqual([hint[0]?.alpha, hint[0]?.beta], [3, 1]);
  assert.equal(
    cellsForAction(ledger.db, 'ws-b', 'lab', A, NOW).length,
    0,
    'no pre-action from priors',
  );
  ledger.close();

  // Agent B meets it: the hint is followed and works; B's cell forms at shadow with the prior.
  const b = pgFix('b1', day(12), { ws: 'ws-b' }).s;
  const fail = b.events.find((e) => e.kind === 'tool_call')?.id as string;
  const v = intervention(b, fail, id);
  const ve = b.events.find((e) => e.id === v) as Event;
  ve.ts = new Date(Date.parse(b.events[2]?.ts ?? '') + 100).toISOString();
  const two = derived([...base, ...b.events]);
  const cb = cell(two.db, 'ws-b');
  assert.equal(cb?.state, 'shadow');
  assert.equal(cb?.followed_success, 1);
  assert.equal(cb?.alpha, 3 + 1 + 2, 'transferred prior + a + w_f');
  assert.equal(
    rows(two.db, "SELECT count(*) AS n FROM evidence WHERE dimension = 'cross_agent'")[0]?.n,
    1,
  );
  two.close();
});

test('transfer within a workspace: an unverified cell of another runtime starts a tentative cell', () => {
  const first = pgFix('a', day(0)).s.events; // tentative in runtime 'lab', ws-a
  const id = onlyLesson(derived(first).db);
  // a codex agent in the same workspace fails, gets the hint, follows it, and it works
  const codexIn = (ws: string) => {
    const b = pgFix('b', day(3), { ws }).s;
    const fail = b.events.find((e) => e.kind === 'tool_call')?.id as string;
    const v = intervention(b, fail, id);
    const ve = b.events.find((e) => e.id === v) as Event;
    ve.ts = new Date(Date.parse(b.events[2]?.ts ?? '') + 100).toISOString();
    // as the codex adapter and its hooks would write them
    return b.events.map(
      (e): Event => ({
        ...e,
        runtime: 'codex',
        channel: e.kind === 'intervention' ? 'hook-tool' : 'transcript-backfill',
        ...(e.kind === 'user_message' ? { provenance: 'user-said-unattested' } : {}),
      }),
    );
  };
  const x = derived([...first, ...codexIn('ws-a')]);
  const c = rows(
    x.db,
    "SELECT state, alpha, beta, followed_success, units FROM lesson_cells WHERE runtime = 'codex'",
  )[0];
  // the observed prior (not the transferred one: nothing is verified), and its own outcomes:
  // the treated trial (a) and the followed post-failure hint (w_f 2, a unit of support)
  assert.deepEqual(
    [c?.state, c?.alpha, c?.beta, c?.followed_success, c?.units],
    ['tentative', 1 + 1 + 2, 1, 1, 1],
  );
  x.close();
  // another workspace: an unverified cell elsewhere is no source
  const y = derived([...first, ...codexIn('ws-b')]);
  assert.equal(rows(y.db, "SELECT 1 FROM lesson_cells WHERE runtime = 'codex'").length, 0);
  y.close();
});

test('transfer: harness-tool lessons stay in their cell', () => {
  const read = (id: string, d: number, ws = 'ws-a') => {
    const s = session(id, { start: day(d), workspace: ws });
    s.user('go');
    s.call('Edit', 'edit', '/app/x.ts', 'fail', {
      errNorm: 'File has not been read yet',
      causeClass: 'stated-precondition',
      causeDetail: 'Read',
    });
    s.call('Read', 'read', '/app/x.ts', 'ok');
    s.call('Edit', 'edit', '/app/x.ts', 'ok');
    return s.events;
  };
  const events = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((d) => read(`r${d}`, d));
  const ledger = derived(events);
  assert.equal(rows(ledger.db, 'SELECT tool_class FROM lessons')[0]?.tool_class, 'edit');
  const key = rows(ledger.db, 'SELECT action_key, cause_class, cause_detail FROM lessons')[0];
  const got = cellsForFailure(
    ledger.db,
    'ws-b',
    'lab',
    String(key?.action_key),
    'stated-precondition',
    'Read',
    NOW,
  );
  assert.equal(got.length, 0);
  ledger.close();
});

test('effectiveState: degraded for 30 days reads as retired; nothing stored depends on now', () => {
  const c = { state: 'degraded', state_since_lts: '2026-09-01T00:00:00.000Z' };
  assert.equal(effectiveState(c, '2026-09-30T23:59:59.000Z'), 'degraded');
  assert.equal(effectiveState(c, '2026-10-01T00:00:00.000Z'), 'retired');
  assert.equal(
    effectiveState({ state: 'active', stateSinceLts: '2020-01-01T00:00:00.000Z' }, NOW),
    'active',
  );
  const ledger = derived(verifiedCorpus(3));
  assert.equal(listLessons(ledger.db)[0]?.cells[0]?.state, 'verified');
  ledger.close();
});
