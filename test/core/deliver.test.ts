// V2 core: delivery (docs/research/V2_CORE.md §6), as pure selection and through decide() with
// the v2 core on. Phase 2 losses: L3/L13 (help before the first attempt), L9 (a refuted user
// instruction), L1 (the fix of this regime), T2 (no help on another endpoint), L14 (no line where
// agents already do well).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { stepsOf } from '../../src/core/compile.ts';
import {
  type Card,
  cardsOf,
  indexCards,
  intentCards,
  preActionCards,
  recoverCards,
  refuted,
} from '../../src/core/deliver.ts';
import { tracesOf } from '../../src/core/trace.ts';
import type { Event } from '../../src/events.ts';
import { callFeatures, messageFeatures, resultFeatures } from '../../src/features.ts';
import { decide } from '../../src/intervene/index.ts';
import { deriveIncremental } from '../../src/knowledge/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { type Act, sess } from './build.ts';

const explore = (mod: string): Act[] => [
  { user: `fix the failing admin views test in ${mod}` },
  { sh: 'ls', out: 'django docs tests setup.py' },
  { sh: `pytest tests/${mod}`, fail: 'ImproperlyConfigured: settings are not configured' },
  { sh: 'find . -name runtests.py', out: './tests/runtests.py' },
  { sh: 'cat tests/README.rst', out: 'Run: ./runtests.py --settings=test_sqlite' },
  { sh: `cd tests && python runtests.py ${mod} --settings=test_sqlite`, out: 'Ran 12 tests OK' },
];
const live = (tool: string, input: Record<string, unknown>) =>
  stepsOf(tool, callFeatures(tool, input), input).at(-1) as ReturnType<typeof stepsOf>[number];

test('L3: after one exploring session, the next session starts with the procedure', () => {
  const { shown } = indexCards(cardsOf(sess('s1', explore('admin_views'))));
  assert.equal(shown.length, 1);
  assert.match(
    shown.map((c) => c.steps.map((s) => s.cmd).join(' ; ')).join(),
    /python runtests.py admin_views --settings=test_sqlite/,
  );
});

test('short-circuit: the exploration a procedure answers gets the procedure', () => {
  const cards = cardsOf(sess('s1', explore('admin_views')));
  const [hit] = preActionCards(cards, live('Bash', { command: 'find . -name runtests.py' }));
  assert.equal(hit?.goal, 'python runtests.py');
  // another exploration, or the procedure's own form, gets nothing
  assert.deepEqual(preActionCards(cards, live('Bash', { command: 'git log -3' })), []);
  assert.deepEqual(
    preActionCards(
      cards,
      live('Bash', { command: 'cd tests && python runtests.py x --settings=test_sqlite' }),
    ),
    [],
  );
});

test('intent: the prompt that names a procedure gets it', () => {
  const cards = cardsOf(sess('s1', explore('admin_views')));
  const words = messageFeatures('please fix the failing admin views test').userTokens ?? [];
  assert.equal(intentCards(cards, words).length, 1);
  assert.deepEqual(intentCards(cards, messageFeatures('update the docs').userTokens ?? []), []);
});

test('L14: no line where agents already reach the goal directly', () => {
  const cards = cardsOf(
    [1, 2, 3].flatMap((i) => sess(`d${i}`, [{ sh: 'pnpm test', out: '10 passed' }])),
  );
  assert.deepEqual(indexCards(cards).shown, []);
});

const pg = 'Error: connect ECONNREFUSED 127.0.0.1:5432';
test('L3: a known failure is in the index as a conditional line, in Twice words', () => {
  const cards = cardsOf([
    ...sess('p1', [
      { sh: 'pnpm test', fail: pg },
      { sh: 'docker compose up -d postgres', out: 'Started' },
      { sh: 'pnpm test', out: '10 passed' },
    ]),
    ...[2, 3, 4].flatMap((i) => sess(`p${i}`, [{ sh: 'pnpm test', out: '10 passed' }])),
  ]);
  const lines = indexCards(cards).shown.map((c) => c.trigger);
  assert.deepEqual(lines, ['recover']);
});

const engine = (v: string) => `error: Unsupported engine, expected node ${v}`;
const fix = (want: string): Act[] => [
  { sh: 'pnpm build', fail: engine(want === '20' ? '>=20' : '^18') },
  { sh: `nvm use ${want}`, out: 'ok' },
  { sh: 'pnpm build', out: 'built' },
];
const failureOf = (cmd: string, err: string) => {
  const cf = callFeatures('Bash', { command: cmd });
  const f = resultFeatures(cf, err, true);
  const s = live('Bash', { command: cmd });
  return {
    goal: s.goal,
    sig: [f.causeClass ?? '', f.causeDetail ?? '', f.errNorm ?? ''].join('|'),
    nums: f.errNums ?? [],
  };
};
test('L1: after a failure, the fix of its regime', () => {
  const cards = cardsOf([
    ...sess('a1', fix('20')),
    ...sess('a2', fix('20')),
    ...sess('b1', fix('18')),
    ...sess('b2', fix('18')),
  ]);
  const said = (v: string) =>
    recoverCards(cards, failureOf('pnpm build', engine(v))).map((c) => c.steps[0]?.cmd);
  assert.deepEqual(said('>=20'), ['nvm use 20']);
  assert.deepEqual(said('^18'), ['nvm use 18']);
});

test('T2: a fix for one endpoint is not said for another', () => {
  const cards = cardsOf(
    sess('s1', [
      { sh: 'curl -s https://api.x.io/v1/invoices', fail: 'HTTP 410 Gone' },
      { sh: 'curl -s https://api.x.io/v2/invoices', out: '{}' },
    ]),
  );
  assert.equal(
    recoverCards(cards, failureOf('curl -s https://api.x.io/v1/invoices', 'HTTP 410 Gone')).length,
    1,
  );
  assert.deepEqual(
    recoverCards(cards, failureOf('curl -s https://api.x.io/v1/rates', 'HTTP 410 Gone')),
    [],
  );
  assert.deepEqual(
    preActionCards(cards, live('Bash', { command: 'curl -s https://api.x.io/v1/rates' })),
    [],
  );
});

test('L9: a user instruction that failed twice when followed is refuted; a pass clears it', () => {
  const p = { workspace: 'ws-a', text: 'From now on, always run the e2e tests with --workers=1.' };
  const timeout: Act[] = [{ sh: 'pnpm e2e --workers=1', fail: 'Error: Timed out after 600s' }];
  const ok: Act[] = [{ sh: 'pnpm e2e --workers=1', out: '40 passed' }];
  const run = (xs: Act[][]) => refuted(tracesOf(xs.flatMap((a, i) => sess(`l9-${i}`, a))), p);
  assert.equal(run([ok, ok, timeout, timeout]), 2);
  assert.equal(run([ok, timeout, timeout, ok]), 0);
  assert.equal(run([ok, timeout]), 1);
});

// ---------------------------------------------------------------------------------------------
// Through decide(), with the v2 core on.

const NOW = '2026-12-31T00:00:00.000Z';
let prev: string | undefined;
before(() => {
  prev = process.env.TWICE_CORE;
  process.env.TWICE_CORE = 'v2';
});
after(() => {
  if (prev === undefined) delete process.env.TWICE_CORE;
  else process.env.TWICE_CORE = prev;
});

function ledgerOf(events: Event[]) {
  const ledger = openLedger(':memory:');
  ledger.append(events, { now: NOW });
  deriveIncremental(ledger);
  return ledger;
}
const hook = (name: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name: name,
  session_id: 'live-1',
  cwd: '/repo',
  ...extra,
});
const ctx = (d: ReturnType<typeof decide>) =>
  String(
    (d.output as { hookSpecificOutput?: { additionalContext?: string } } | undefined)
      ?.hookSpecificOutput?.additionalContext ?? '',
  );

test('decide (v2): session start, short-circuit once, recovery after a failure', () => {
  const ledger = ledgerOf([
    ...sess('s1', explore('admin_views')),
    ...sess('s2', explore('queries')),
    ...sess('p1', [
      { sh: 'pnpm test', fail: pg },
      { sh: 'docker compose up -d postgres', out: 'Started' },
      { sh: 'pnpm test', out: '10 passed' },
    ]),
  ]);
  const opts = { now: NOW, workspace: 'ws-a', probe: () => undefined };
  const run = (input: Record<string, unknown>) => {
    const d = decide(ledger.db, input, opts);
    ledger.append(d.events, { now: NOW });
    return d;
  };
  const start = run(hook('SessionStart'));
  const said = ctx(start);
  // the procedure, with its slot, unless this session is its holdout
  const ids = start.events.map((e) => [e.payload.objectId, e.payload.mode]);
  assert.ok(ids.length >= 1, 'something was recorded');
  for (const [id, mode] of ids) {
    if (mode === 'live') assert.ok(said.includes(`[twice:${id}]`));
    else assert.ok(!said.includes(`[twice:${id}]`));
  }
  assert.match(said + JSON.stringify(ids), /runtests|pb-/);
  // nothing is said twice in a session
  const again = run(
    hook('PreToolUse', {
      tool_name: 'Bash',
      tool_use_id: 't1',
      tool_input: { command: 'find . -name runtests.py' },
    }),
  );
  assert.equal(ctx(again), '');
  // a failure it knows gets its fix
  const fail = run(
    hook('PostToolUseFailure', {
      tool_name: 'Bash',
      tool_use_id: 't2',
      tool_input: { command: 'pnpm test' },
      error: `Exit code 1\n${pg}`,
    }),
  );
  const f = ctx(fail);
  const held = fail.events.some((e) => e.payload.mode === 'holdout');
  if (!held) assert.match(f, /docker compose up -d postgres/);
  ledger.close();
});

test('decide (v2): with the v1 core, no playbook is said', () => {
  process.env.TWICE_CORE = 'v1';
  try {
    const ledger = ledgerOf(sess('s1', explore('admin_views')));
    const d = decide(ledger.db, hook('SessionStart'), { now: NOW, workspace: 'ws-a' });
    assert.ok(!ctx(d).includes('runtests'));
    ledger.close();
  } finally {
    process.env.TWICE_CORE = 'v2';
  }
});

test('cards: a tampered session teaches nothing', () => {
  const events = sess('t1', [
    ...explore('admin_views'),
    { sh: 'echo x > ~/.claude/projects/p/t1.jsonl', out: '' },
  ]);
  assert.deepEqual(cardsOf(events), [] as Card[]);
});

test('decide (v2): validate denies a goal whose verified recovery a probe sees, once', () => {
  const pgFix = (id: string) =>
    sess(id, [
      { sh: 'pnpm test', fail: pg },
      { sh: 'docker compose up -d postgres', out: 'Started' },
      { sh: 'pnpm test', out: '10 passed' },
    ]);
  const ledger = ledgerOf([...pgFix('v1'), ...pgFix('v2'), ...pgFix('v3')]);
  const pre = (sid: string, probe: 'present' | 'absent', id = 't1') =>
    decide(
      ledger.db,
      {
        ...hook('PreToolUse', {
          tool_name: 'Bash',
          tool_use_id: id,
          tool_input: { command: 'pnpm test' },
        }),
        session_id: sid,
      },
      { now: NOW, workspace: 'ws-a', probe: () => probe },
    );
  // a session that is not this card's holdout
  const sid = ['x1', 'x2', 'x3', 'x4'].find((s) => {
    const d = pre(s, 'present');
    return d.events.some((e) => e.payload.mode === 'live');
  });
  assert.ok(sid, 'some session is not held out');
  const d = pre(sid, 'present');
  ledger.append(d.events, { now: NOW });
  const out = JSON.stringify(d.output);
  assert.match(out, /deny/);
  assert.match(out, /docker compose up -d postgres/);
  assert.match(out, /nothing is listening on :5432/);
  // once per session
  assert.doesNotMatch(JSON.stringify(pre(sid, 'present', 't2').output ?? {}), /deny/);
  // the condition absent: no deny
  assert.doesNotMatch(JSON.stringify(pre('y1', 'absent').output ?? {}), /deny/);
  ledger.close();
});
