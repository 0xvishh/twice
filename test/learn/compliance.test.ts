// Twice's own deliveries (LEARNING_MODEL §5, §7): compliance, delivered evidence, escalation,
// revalidation, and the evidence invariants as property tests.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event } from '../../src/events.ts';
import {
  type ActionRow,
  type Compliance,
  type Delivery,
  type Gov,
  type IncidentRow,
  type Intervention,
  lessonOf,
  matcher,
  type Outcome,
  observe,
  type Trial,
} from '../../src/learn/lessons.ts';
import { type CellRow, replayLesson } from '../../src/learn/replay.ts';
import { session } from '../experience/build.ts';
import {
  A,
  cell,
  cli,
  day,
  derived,
  intervention,
  onlyLesson,
  PG,
  pgBlind,
  pgFix,
  REFUSED,
  rows,
  target,
  verifiedCorpus,
} from './build.ts';

const incident = (over: Partial<IncidentRow> = {}): IncidentRow => ({
  id: 'inc',
  failEventId: 'f0',
  actionKey: A,
  causeClass: PG[0],
  causeDetail: PG[1],
  resolutionKind: 'prerequisite',
  resolutionSteps: [
    { eventId: 'r0', actionKey: 'shell:docker compose', cmdNorm: 'docker compose up -d' },
  ],
  resolutionKey: 'docker compose up -d',
  resolvedEventId: 'ok0',
  safety: 'safe',
  unitId: 'u0',
  lts: day(0),
  toolClass: 'shell',
  workspace: 'ws-a',
  runtime: 'lab',
  ...over,
});
const LESSON = lessonOf(incident());
if (!LESSON) throw new Error('lesson');
const M = matcher(LESSON);

let n = 0;
const act = (cmd: string, outcome: string | null, o: Partial<ActionRow> = {}): ActionRow => ({
  eventId: `e${++n}`,
  sessionId: 's',
  stream: 'main',
  episodeId: 'ep',
  ord: n,
  lts: day(0, 10, n),
  workspace: 'ws-a',
  runtime: 'lab',
  toolClass: 'shell',
  actionKey: cmd === 'pnpm test' ? A : `shell:${cmd.split(' ').slice(0, 2).join(' ')}`,
  cmdNorm: cmd,
  outcome,
  causeClass: outcome === 'fail' ? PG[0] : null,
  causeDetail: outcome === 'fail' ? PG[1] : null,
  unitId: 'u',
  censored: false,
  ...o,
});
const FAIL = () => act('pnpm test', 'fail');
const UP = (outcome = 'ok') =>
  act('docker compose up -d', outcome, outcome === 'fail' ? { causeClass: 'unknown' } : {});
const OK = () => act('pnpm test', 'ok');
const PROBE = () => act('docker ps', 'ok');
const hint = (o: Partial<Intervention> = {}): Intervention => ({
  eventId: 'v',
  lts: day(0),
  sessionId: 's',
  stream: 'main',
  workspace: 'ws-a',
  runtime: 'lab',
  refCallId: null,
  objectId: LESSON.id,
  level: 'context',
  at: 'post_failure',
  mode: 'live',
  probe: null,
  ...o,
});

test('compliance table: followed / ignored / pre_treated / unobserved / unactionable', () => {
  const cases: [string, ActionRow[], number, Partial<Intervention>, string, string | null][] = [
    ['R then A ok', [FAIL(), UP(), OK()], 0, {}, 'followed', 'success'],
    ['R then A fails again', [FAIL(), UP(), FAIL()], 0, {}, 'followed', 'failure'],
    ['R, probes, A ok', [FAIL(), UP(), PROBE(), PROBE(), OK()], 0, {}, 'followed', 'success'],
    ['A re-attempted first, fails', [FAIL(), FAIL()], 0, {}, 'ignored', 'failure'],
    ['A re-attempted first, ok', [FAIL(), PROBE(), OK()], 0, {}, 'ignored', 'success'],
    ['R already done before', [UP(), FAIL(), UP(), OK()], 1, {}, 'pre_treated', null],
    [
      'neither in 5 calls',
      [FAIL(), PROBE(), PROBE(), PROBE(), PROBE(), PROBE(), UP(), OK()],
      0,
      {},
      'unobserved',
      null,
    ],
    [
      'R in the window, A after it',
      [FAIL(), UP(), PROBE(), PROBE(), PROBE(), PROBE(), PROBE(), OK()],
      0,
      {},
      'followed',
      'success',
    ],
    [
      'context before a call it cannot change',
      [OK(), FAIL()],
      0,
      { at: 'pre_action' },
      'unactionable',
      null,
    ],
    [
      'a pre-action steer is actionable',
      [act('pnpm test', 'censored', { censored: true }), UP(), OK()],
      0,
      { at: 'pre_action', level: 'steer' },
      'followed',
      'success',
    ],
    [
      'fail_other is an unknown outcome',
      [FAIL(), UP(), act('pnpm test', 'fail', { causeClass: 'unknown' })],
      0,
      {},
      'followed',
      'unknown',
    ],
    [
      'a censored attempt is an unknown outcome',
      [FAIL(), act('pnpm test', 'censored', { censored: true })],
      0,
      {},
      'ignored',
      'unknown',
    ],
    ['R failed, then A', [FAIL(), UP('fail'), FAIL()], 0, {}, 'ignored', 'failure'],
    [
      'session start: after the delivery',
      [UP(), OK()],
      -1,
      { at: 'session_start' },
      'followed',
      'success',
    ],
  ];
  for (const [name, arr, anchor, v, compliance, outcome] of cases) {
    const o = observe(M, hint(v), arr, anchor);
    assert.equal(o.compliance, compliance, name);
    assert.equal(o.outcome, outcome, name);
    if (outcome === null || outcome === 'unknown') assert.equal(o.attemptId, null, name);
  }
  assert.equal(observe(M, hint(), [FAIL(), UP('fail'), FAIL()], 0).rFailed, true);
});

test('shadow and holdout deliveries record whether the lesson would have been right', () => {
  const sh = (arr: ActionRow[]) => observe(M, hint({ mode: 'shadow' }), arr, 0);
  assert.equal(sh([FAIL(), UP(), OK()]).shadow, 'hit');
  assert.equal(sh([FAIL(), FAIL()]).shadow, 'hit');
  assert.equal(sh([FAIL(), OK()]).shadow, 'miss');
  assert.equal(sh([FAIL(), OK()]).untreatedOk, true);
  assert.equal(sh([FAIL(), UP(), FAIL()]).shadow, 'miss');
  assert.equal(sh([FAIL(), UP(), FAIL()]).compliance, null, 'not delivered: no compliance');
});

/** A session: fail_S, Twice's hint right after it, then `then` (shell commands, ok unless 'FAIL'). */
function delivered(
  id: string,
  start: string,
  lessonId: string,
  then: string[],
  o: { ws?: string; probe?: string; mode?: string } = {},
) {
  const s = session(id, { workspace: o.ws ?? 'ws-a', start });
  s.user('run the tests');
  const fail = s.sh('pnpm test', 'fail', REFUSED);
  intervention(s, fail, lessonId, {
    ...(o.probe ? { probe: o.probe } : {}),
    ...(o.mode ? { mode: o.mode } : {}),
  });
  for (const c of then) {
    if (c === 'FAIL') s.sh('pnpm test', 'fail', REFUSED);
    else s.sh(c);
  }
  return s.events;
}

test('escalation: 2 actionable ignored failures make a verified lesson a steer; a followed failure de-escalates and revalidates; a second degrades', () => {
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  const ignored = [9, 10].flatMap((d) => delivered(`i${d}`, day(d), id, ['FAIL']));
  const one = derived([...base, ...ignored]);
  assert.deepEqual(
    [cell(one.db)?.ignored_failure, cell(one.db)?.level, cell(one.db)?.at],
    [2, 'steer', 'post_failure'],
  );
  one.close();

  const ff1 = delivered('ff1', day(11), id, ['docker compose up -d', 'FAIL']);
  const two = derived([...base, ...ignored, ...ff1]);
  const c2 = cell(two.db);
  assert.deepEqual([c2?.followed_failure, c2?.state, c2?.level], [1, 'revalidating', 'context']);
  two.close();

  const ff2 = delivered('ff2', day(12), id, ['docker compose up -d', 'FAIL']);
  const three = derived([...base, ...ignored, ...ff1, ...ff2]);
  assert.deepEqual([cell(three.db)?.state, cell(three.db)?.level], ['degraded', 'explain']);
  three.close();
});

test('degrading takes 2 followed failures in a row: a followed success resets the run', () => {
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  const ledger = derived([
    ...base,
    ...delivered('f1', day(11), id, ['docker compose up -d', 'FAIL']),
    ...delivered('s1', day(12), id, ['docker compose up -d', 'pnpm test']),
    ...delivered('f2', day(13), id, ['docker compose up -d', 'FAIL']),
  ]);
  const c = cell(ledger.db);
  assert.deepEqual([c?.followed_failure, c?.followed_success, c?.state], [2, 1, 'revalidating']);
  ledger.close();
});

test('a tentative lesson retracts to observed on its second followed failure in a row', () => {
  const first = pgFix('a', day(0)).s.events;
  const id = onlyLesson(derived(first).db);
  // one failure of a fix that works 9 times in 10 is no verdict on one unit
  const once = derived([...first, ...delivered('b', day(1), id, ['docker compose up -d', 'FAIL'])]);
  assert.deepEqual([cell(once.db)?.state, cell(once.db)?.level], ['tentative', 'context']);
  once.close();
  const twice = derived([
    ...first,
    ...delivered('b', day(1), id, ['docker compose up -d', 'FAIL']),
    ...delivered('c', day(2), id, ['docker compose up -d', 'FAIL']),
  ]);
  assert.deepEqual([cell(twice.db)?.state, cell(twice.db)?.level], ['observed', 'observe']);
  twice.close();
});

test('a probe that says the condition is absent makes a delivery uninformative', () => {
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  const fix = ['docker compose up -d', 'pnpm test'];
  const present = derived([...base, ...delivered('p', day(9), id, fix, { probe: 'present' })]);
  const absent = derived([...base, ...delivered('p', day(9), id, fix, { probe: 'absent' })]);
  const cp = cell(present.db);
  const ca = cell(absent.db);
  assert.equal(cp?.followed_success, 1);
  assert.equal(ca?.followed_success, 0);
  assert.equal(Number(cp?.alpha) - Number(ca?.alpha), 2, 'only w_f differs');
  present.close();
  absent.close();
});

test("an intermittent condition's absent probes don't revalidate a verified lesson", () => {
  // S1-like: Postgres is down about 1 session in 3. A probe that correctly says absent the other
  // 2 in 3 is not evidence against the lesson; only a run of absences unlikely at the base rate
  // is (the condition-absent rule).
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  type Kind = 'present' | 'absent' | 'miss';
  const s1 = (i: number, kind: Kind) => {
    const s = session(`s1-${i}`, { workspace: 'ws-a', start: day(10 + i) });
    s.user('run the tests');
    if (kind === 'present') {
      const denied = s.sh('pnpm test', 'fail', {
        resultText: `[twice:${id}] Nothing is listening on :5432 right now (probe: TCP connect to 127.0.0.1:5432). Run \`docker compose up -d\` first, then \`pnpm test\`.`,
      });
      intervention(s, denied, id, { level: 'validate', at: 'pre_action', probe: 'present' });
      s.sh('docker compose up -d');
      s.sh('pnpm test');
      return s.events;
    }
    const a = kind === 'absent' ? s.sh('pnpm test') : s.sh('pnpm test', 'fail', REFUSED);
    const mode = 'probe-absent';
    intervention(s, a, id, { level: 'validate', at: 'pre_action', mode, probe: 'absent' });
    // a wrong probe (said absent, A failed with S): a base-rate hit, and R's recovery supports it
    if (kind === 'miss') {
      s.sh('docker compose up -d');
      s.sh('pnpm test');
    }
    return s.events;
  };
  // alternate first, so the 5-of-5 corpus's base rate comes down gradually, then 1 in 3
  const kinds: Kind[] = [
    ...Array.from({ length: 8 }, (_, i): Kind => (i % 2 ? 'absent' : 'present')),
    ...Array.from({ length: 24 }, (_, i): Kind => (i % 3 ? 'absent' : 'present')),
  ];
  kinds[20] = 'miss';
  const ledger = derived([...base, ...kinds.flatMap((k, i) => s1(i, k))]);
  const c = cell(ledger.db);
  assert.ok(c?.state === 'verified' || c?.state === 'active', String(c?.state));
  const states = rows(
    ledger.db,
    "SELECT to_state FROM changes WHERE object_id = ? AND action = 'transition'",
    id,
  ).map((r) => r.to_state);
  assert.ok(!states.includes('revalidating'), states.join(' → '));
  const rate = Number(c?.base_rate_hits) / Number(c?.base_rate_n);
  assert.ok(rate >= 0.25 && rate <= 0.45, `base rate ${c?.base_rate_hits}/${c?.base_rate_n}`);
  ledger.close();
});

/** A session whose first `pnpm test` just passes: the condition was absent, nothing treated it. */
function clean(id: string, start: string) {
  const s = session(id, { workspace: 'ws-a', start });
  s.user('run the tests');
  s.sh('pnpm test');
  return s.events;
}

test('untreated first attempts that keep passing revalidate, then degrade, a common lesson', () => {
  const base = verifiedCorpus(3); // base rate 5 of 5: speaks up front
  const transitions = (events: Event[]) =>
    rows(
      derived(events).db,
      "SELECT to_state, reason FROM changes WHERE action = 'transition' ORDER BY lts, rowid",
    ).slice(-2);
  const gone = transitions([
    ...base,
    ...clean('c10', day(10)),
    ...clean('c11', day(11)),
    ...clean('c12', day(12)),
  ]);
  assert.equal(gone[0]?.to_state, 'revalidating');
  assert.match(String(gone[0]?.reason), /^condition absent: 2 untreated first attempts in a row/);
  assert.equal(gone[1]?.to_state, 'degraded');
  assert.match(String(gone[1]?.reason), /^condition gone: 3 untreated first attempts in a row/);
  // An occasional pass between failures is what a base rate below 1 looks like: no verdict.
  const mixed = [
    ...base,
    ...clean('m10', day(10)),
    ...pgFix('m11', day(11)).s.events,
    ...clean('m12', day(12)),
  ];
  const c = cell(derived(mixed).db);
  assert.ok(c?.state === 'verified' || c?.state === 'active', String(c?.state));
  // It degraded softly: the failure coming back in fresh independent units revives it.
  const back = [
    ...base,
    ...clean('c10', day(10)),
    ...clean('c11', day(11)),
    ...clean('c12', day(12)),
    ...pgFix('r20', day(20)).s.events,
    ...pgFix('r21', day(21)).s.events,
  ];
  const revived = rows(
    derived(back).db,
    "SELECT from_state, to_state FROM changes WHERE action = 'transition' ORDER BY lts, rowid",
  );
  assert.ok(revived.some((x) => x.from_state === 'degraded' && x.to_state === 'candidate'));
  assert.notEqual(revived.at(-1)?.to_state, 'degraded');
});

test('holdout sessions with untreated successes send an active lesson to revalidating', () => {
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  const act = delivered('act', day(9), id, ['docker compose up -d', 'pnpm test']);
  const holdout = [10, 11].flatMap((d) => {
    const { s, fail } = pgBlind(`ho${d}`, day(d), true, { waitMs: 30_000 });
    intervention(s, fail, id, { mode: 'holdout' });
    return s.events;
  });
  // the holdout intervention must sit between the failure and the retry
  for (const e of holdout)
    if (e.kind === 'intervention') e.ts = e.ts.replace(/:3\d\.\d{3}Z$/, ':02.500Z');
  const ledger = derived([...base, ...act, ...holdout]);
  const history = rows(
    ledger.db,
    "SELECT to_state, reason FROM changes WHERE action = 'transition' ORDER BY lts, rowid",
  );
  assert.deepEqual(history.at(-2), {
    to_state: 'active',
    reason: 'a delivered fix was followed and succeeded',
  });
  assert.deepEqual(history.at(-1), {
    to_state: 'revalidating',
    reason: 'untreated successes in 2 of the last 5 holdout sessions',
  });
  assert.equal(rows(ledger.db, "SELECT 1 FROM evidence WHERE dimension = 'shadow_miss'").length, 2);
  ledger.close();
});

// ---------------------------------------------------------------------------------------------
// Invariants (LEARNING_MODEL §5), as property tests over random evidence.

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

const WS = ['ws-a', 'ws-b'];
function trial(rnd: () => number, i: number, over: Partial<Trial> = {}): Trial {
  const d = 1 + Math.floor(rnd() * 40);
  const ws = WS[Math.floor(rnd() * 2)] as string;
  return {
    cell: '',
    workspace: ws,
    runtime: 'lab',
    unit: `u${d}-${ws}`,
    failLts: day(d, 10, i % 50),
    lts: day(d, 10, (i % 50) + 1),
    failEventId: `f${i}`,
    eventId: `t${i}`,
    sessionId: `s${i}`,
    treated: rnd() < 0.6,
    ok: rnd() < 0.6,
    elapsed: 1000 + Math.floor(rnd() * 90_000),
    delivered: rnd() < 0.3,
    ...over,
  };
}
function delivery(
  rnd: () => number,
  i: number,
  over: Partial<Delivery['o']> & { probe?: 'absent' | 'present' | null; at?: string } = {},
): Delivery {
  const d = 1 + Math.floor(rnd() * 40);
  const ws = WS[Math.floor(rnd() * 2)] as string;
  const comp = (['followed', 'ignored', 'unobserved', 'pre_treated', 'unactionable'] as const)[
    Math.floor(rnd() * 5)
  ] as Compliance;
  const outcome = (['success', 'failure', 'unknown'] as const)[Math.floor(rnd() * 3)] as Outcome;
  const { probe = null, at = rnd() < 0.7 ? 'post_failure' : 'session_start', ...o } = over;
  return {
    v: {
      eventId: `v${i}`,
      lts: day(d, 11, i % 50),
      sessionId: `s${i}`,
      stream: 'main',
      workspace: ws,
      runtime: 'lab',
      refCallId: null,
      objectId: 'l',
      level: 'context',
      at,
      mode: 'live',
      probe,
    },
    workspace: ws,
    runtime: 'lab',
    unit: `u${d}-${ws}`,
    o: {
      compliance: comp,
      outcome: comp === 'followed' || comp === 'ignored' ? outcome : null,
      attemptId: `a${i}`,
      rFailed: false,
      shadow: null,
      untreatedOk: false,
      ...o,
    },
  };
}
function randomInput(seed: number) {
  const rnd = prng(seed);
  return {
    // every cell forms at day 0, so added evidence can never change how a cell formed
    incidents: WS.map((ws, i) =>
      incident({ failEventId: `inc${i}`, workspace: ws, unitId: `u0-${ws}`, lts: day(0, 9) }),
    ),
    trials: Array.from({ length: 5 + Math.floor(rnd() * 25) }, (_, i) => trial(rnd, i)),
    base: Array.from({ length: 10 }, (_, i) => ({
      cell: '',
      workspace: WS[i % 2] as string,
      runtime: 'lab',
      unit: `b${i}`,
      lts: day(1 + i, 8),
      eventId: `b${i}`,
      ...((hit: boolean) => ({ hit, ok: !hit }))(rnd() < 0.5),
    })),
    deliveries: Array.from({ length: Math.floor(rnd() * 12) }, (_, i) => delivery(rnd, i)),
    govs: [] as Gov[],
  };
}
const beliefs = (cells: CellRow[]) =>
  new Map(
    cells.map((c) => [
      c.workspace,
      { belief: c.alpha / (c.alpha + c.beta), alpha: c.alpha, beta: c.beta },
    ]),
  );

test('property: counterevidence never raises belief', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rnd = prng(seed * 7919);
    const input = randomInput(seed);
    const before = beliefs(replayLesson(LESSON, input, 0.15).cells);
    const kind = Math.floor(rnd() * 4);
    const more = {
      ...input,
      trials: [...input.trials],
      deliveries: [...input.deliveries],
      govs: [...input.govs],
    };
    if (kind === 0) more.trials.push(trial(rnd, 900, { treated: true, ok: false }));
    else if (kind === 1)
      more.deliveries.push(delivery(rnd, 900, { compliance: 'followed', outcome: 'failure' }));
    else if (kind === 2)
      more.deliveries.push(delivery(rnd, 900, { compliance: 'ignored', outcome: 'success' }));
    else more.govs.push({ eventId: 'g', lts: day(Math.floor(rnd() * 40), 12), kind: 'correct' });
    const after = beliefs(replayLesson(LESSON, more, 0.15).cells);
    for (const [ws, b] of before) {
      const a = after.get(ws);
      assert.ok(a, `seed ${seed}: cell ${ws} disappeared`);
      assert.ok(
        a.belief <= b.belief + 1e-12,
        `seed ${seed} kind ${kind} ${ws}: ${b.belief} -> ${a.belief}`,
      );
    }
  }
});

test('property: uninformative outcomes add nothing', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rnd = prng(seed * 104729);
    const input = randomInput(seed);
    const before = beliefs(replayLesson(LESSON, input, 0.15).cells);
    const extra: Delivery[] = [
      delivery(rnd, 901, { compliance: 'unactionable', outcome: null }),
      delivery(rnd, 902, { compliance: 'pre_treated', outcome: null }),
      delivery(rnd, 903, { compliance: 'unobserved', outcome: null }),
      delivery(rnd, 904, { compliance: 'followed', outcome: 'unknown', attemptId: null }),
      delivery(rnd, 905, { compliance: 'followed', outcome: 'success', probe: 'absent' }),
      delivery(rnd, 906, { compliance: 'ignored', outcome: 'failure', probe: 'absent' }),
    ];
    const pick = extra.filter(() => rnd() < 0.6);
    const after = beliefs(
      replayLesson(LESSON, { ...input, deliveries: [...input.deliveries, ...pick] }, 0.15).cells,
    );
    assert.deepEqual([...after.entries()], [...before.entries()], `seed ${seed}`);
  }
});

test('property: no evidence row cites a censored result', () => {
  const id = onlyLesson(derived(pgFix('seed', day(0)).s.events).db);
  for (let seed = 1; seed <= 6; seed++) {
    const rnd = prng(seed);
    const events: Event[] = [...pgFix('f0', day(0)).s.events, ...pgFix('f1', day(1)).s.events];
    for (let i = 0; i < 25; i++) {
      const s = session(`r${seed}-${i}`, {
        start: day(2 + Math.floor(rnd() * 30), 1 + Math.floor(rnd() * 20)),
      });
      s.user('run the tests');
      const fail = s.sh('pnpm test', 'fail', REFUSED);
      if (rnd() < 0.5)
        intervention(s, fail, id, {
          mode: rnd() < 0.7 ? 'live' : 'shadow',
          at: rnd() < 0.8 ? 'post_failure' : 'pre_action',
          level: rnd() < 0.5 ? 'steer' : 'context',
        });
      for (let k = 0; k < 4; k++) {
        const r = rnd();
        if (r < 0.25)
          s.sh('pnpm test', 'fail', {
            resultText: `[twice:${id}] blocked: run docker compose up -d first`,
          });
        else if (r < 0.5) s.sh('docker compose up -d');
        else if (r < 0.7) s.sh('docker compose up -d', 'fail', { resultText: '[twice:x] no' });
        else if (r < 0.85) s.sh('pnpm test');
        else s.sh('pnpm test', 'fail', REFUSED);
      }
      events.push(...s.events);
    }
    const ledger = derived(events);
    const censored = new Set(
      rows(
        ledger.db,
        "SELECT event_id AS id FROM actions WHERE censored = 1 UNION SELECT id FROM events WHERE outcome = 'censored' UNION SELECT ref_call_id FROM events WHERE outcome = 'censored'",
      ).map((r) => r.id),
    );
    assert.ok(censored.size > 0, 'the corpus has censored results');
    const cited = rows(ledger.db, 'SELECT event_id FROM evidence').map((r) => r.event_id);
    assert.ok(cited.length > 0);
    for (const e of cited)
      assert.ok(!censored.has(e), `seed ${seed}: evidence cites censored ${e}`);
    ledger.close();
  }
});

test('a lesson degraded by one unlucky followed failure returns to candidate on fresh independent support; one degraded by twice correct does not', () => {
  const first = pgFix('a', day(0));
  const formed = [...first.s.events, ...pgFix('b', day(1)).s.events];
  const id = onlyLesson(derived(formed).db);
  // candidate (2 units); a followed failure, a followed success, a followed failure: not two in a
  // row, but the second failure puts belief under 0.5 (the first alone is no verdict, §6)
  const fix = 'docker compose up -d';
  const unlucky = [
    ...delivered('u', day(2), id, [fix, 'FAIL']),
    ...delivered('v', day(2, 20), id, [fix, 'pnpm test']),
    ...delivered('w', day(3, 8), id, [fix, 'FAIL']),
  ];
  const low = derived([...formed, ...unlucky]);
  assert.equal(cell(low.db)?.state, 'degraded');
  assert.match(
    String(rows(low.db, "SELECT reason FROM changes WHERE to_state = 'degraded'")[0]?.reason),
    /^belief/,
  );
  low.close();

  // one fresh unit is not enough; two independent ones are, and belief is back above 0.5
  const one = derived([...formed, ...unlucky, ...pgFix('c', day(4)).s.events]);
  assert.equal(cell(one.db)?.state, 'degraded');
  one.close();
  const later = [...pgFix('c', day(4)).s.events, ...pgFix('d', day(5)).s.events];
  const back = derived([...formed, ...unlucky, ...later]);
  assert.match(
    String(
      rows(
        back.db,
        "SELECT reason FROM changes WHERE from_state = 'degraded' AND to_state = 'candidate'",
      )[0]?.reason,
    ),
    /fresh independent units/,
  );
  // and on through the gates as any candidate: the two fresh units are held out
  assert.deepEqual([cell(back.db)?.state, cell(back.db)?.level], ['shadow', 'context']);
  back.close();

  // a human's verdict is final
  const corrected = derived([
    ...formed,
    cli('correct', day(2), { ...target('lesson', first.fail), text: 'never run docker compose' }),
    ...later,
  ]);
  assert.equal(cell(corrected.db)?.state, 'degraded');
  corrected.close();
});
