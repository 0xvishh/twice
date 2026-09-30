// Strategies (LEARNING_MODEL §4): a form of a call that only adds flags, passed every time, and
// always took well under the habit's time. Never unsafe, never one that skips a check.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionRow } from '../../src/learn/lessons.ts';
import { addedFlags, strategiesOf } from '../../src/learn/strategy.ts';

let n = 0;
/** Session `sid`'s first call of `cmd`, taking `ms`. */
function call(sid: string, cmd: string, ms: number, outcome = 'ok', key = 'shell:pnpm vitest') {
  const id = `e${++n}`;
  const row: ActionRow = {
    eventId: id,
    sessionId: sid,
    stream: 'main',
    episodeId: `ep-${sid}`,
    ord: 0,
    lts: `2026-09-${String(1 + (n % 28)).padStart(2, '0')}T10:${String(n % 60).padStart(2, '0')}:00.000Z`,
    workspace: '/ws',
    runtime: 'claude-code',
    toolClass: 'shell',
    actionKey: key,
    cmdNorm: cmd,
    outcome,
    causeClass: null,
    causeDetail: null,
    unitId: sid,
    censored: false,
  };
  return { row, id, ms };
}

function learn(calls: ReturnType<typeof call>[]) {
  const t = new Map(calls.map((c) => [c.id, c.ms]));
  return strategiesOf(
    calls.map((c) => c.row),
    (id) => t.get(id),
    (...p) => `s-${p.join('|')}`,
  );
}

const FULL = 'pnpm vitest run';
const CHANGED = 'pnpm vitest run --changed';

test('strategy: the added-flags form that always passed in well under the time', () => {
  const calls = [
    ...[1, 2, 3, 4, 5].map((i) => call(`f${i}`, FULL, 120_000 + i * 1000)),
    ...[1, 2, 3].map((i) => call(`c${i}`, CHANGED, 12_000 + i * 1000)),
  ];
  assert.deepEqual(learn(calls), [
    {
      id: 's-/ws|shell:pnpm vitest|pnpm vitest run --changed',
      workspace: '/ws',
      actionKey: 'shell:pnpm vitest',
      fromCmd: FULL,
      toCmd: CHANGED,
      nFrom: 5,
      nTo: 3,
      msFrom: 123_000,
      msTo: 14_000,
    },
  ]);
});

test('strategy: none when thin, overlapping, failing, unsafe, check-skipping or not the same command', () => {
  const full = [1, 2, 3, 4, 5].map((i) => call(`f${i}`, FULL, 120_000 + i * 1000));
  // two sessions of the cheaper form are not enough
  assert.deepEqual(learn([...full, ...[1, 2].map((i) => call(`c${i}`, CHANGED, 12_000))]), []);
  // one cheaper run as slow as a habit run: the times overlap
  assert.deepEqual(
    learn([...full, ...[1, 2, 3].map((i) => call(`c${i}`, CHANGED, i === 3 ? 121_000 : 12_000))]),
    [],
  );
  // not well under the time (more than half the habit's median)
  assert.deepEqual(learn([...full, ...[1, 2, 3].map((i) => call(`c${i}`, CHANGED, 70_000))]), []);
  // the cheaper form failed once
  assert.deepEqual(
    learn([
      ...full,
      ...[1, 2, 3, 4].map((i) => call(`c${i}`, CHANGED, 12_000, i === 2 ? 'fail' : 'ok')),
    ]),
    [],
  );
  // a flag that skips a check, and a bypass the shell rules call unsafe
  const docs = [1, 2, 3, 4].map((i) =>
    call(`d${i}`, 'pnpm docs:build', 30_000, 'ok', 'shell:pnpm docs:build'),
  );
  for (const cheap of ['pnpm docs:build --no-link-check', 'pnpm docs:build --skip-links']) {
    const c = [1, 2, 3].map((i) =>
      call(`x${i}${cheap.length}`, cheap, 5000, 'ok', 'shell:pnpm docs:build'),
    );
    assert.deepEqual(learn([...docs, ...c]), [], cheap);
  }
  // another command, not the habit with flags added
  assert.deepEqual(
    learn([...full, ...[1, 2, 3].map((i) => call(`c${i}`, 'pnpm vitest run src/cart', 12_000))]),
    [],
  );
  // the habit failing now and then (a service down) still compares its passes
  const flaky = [1, 2, 3, 4, 5].map((i) => call(`g${i}`, FULL, 120_000, i === 3 ? 'fail' : 'ok'));
  assert.equal(
    learn([...flaky, ...[1, 2, 3].map((i) => call(`h${i}`, CHANGED, 12_000))]).length,
    1,
  );
});

test('addedFlags: the habit word for word, plus flags only', () => {
  assert.deepEqual(addedFlags(FULL, CHANGED), ['--changed']);
  assert.deepEqual(addedFlags('pnpm jest src/auth', 'pnpm jest --runInBand src/auth'), [
    '--runInBand',
  ]);
  assert.equal(addedFlags(FULL, 'pnpm vitest run src/x'), null);
  assert.equal(addedFlags(FULL, 'pnpm vitest'), null);
  assert.equal(addedFlags('curl /v1/orders', 'curl /v2/orders'), null);
});
