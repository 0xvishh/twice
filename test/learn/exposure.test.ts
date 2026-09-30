// Exposure (LEARNING_MODEL §4): the argument that separates a lesson's failing first attempts from
// its passing ones, only when chance can't explain it, and never past what was seen.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ArgObs, exposed, exposureOf } from '../../src/learn/exposure.ts';

const refund = (amount: number, hit: boolean, account = `acct_${amount}`): ArgObs => ({
  hit,
  args: { account_id: account, amount },
});

test('exposure: a number that separates failing from passing first attempts, on the side seen', () => {
  const obs = [
    ...[659, 812, 1204, 1990].map((a) => refund(a, true)),
    ...[20, 88, 140, 233, 301, 377, 399, 250].map((a) => refund(a, false)),
  ];
  const x = exposureOf(obs);
  assert.deepEqual(x, { arg: 'amount', op: '>=', value: '659', hits: 4, misses: 8 });
  // the observed hit side only: nothing is claimed inside the gap (400-658)
  assert.equal(exposed(x as NonNullable<typeof x>, { amount: 700 }), true);
  assert.equal(exposed(x as NonNullable<typeof x>, { amount: 600 }), false);
  assert.equal(exposed(x as NonNullable<typeof x>, { amount: 'lots' }), false);
  // the low side (scaling to 1 replica fails, 2 or more passes)
  const scale = (replicas: number, hit: boolean): ArgObs => ({
    hit,
    args: { replicas, service: `svc${replicas}${hit}` },
  });
  const low = exposureOf([
    ...[1, 1, 1, 1].map((r) => scale(r, true)),
    ...[3, 4, 2, 5, 3, 4, 2, 6].map((r) => scale(r, false)),
  ]);
  assert.deepEqual(low, { arg: 'replicas', op: '<=', value: '1', hits: 4, misses: 8 });
  // a string every failing attempt had and no passing one did
  const region = (r: string, hit: boolean, n: number): ArgObs => ({ hit, args: { region: r, n } });
  const r = exposureOf([
    ...[0, 1, 2, 3].map((i) => region('us-east-1', true, i * 10 + 5)),
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => region(i % 2 ? 'eu-west-1' : 'us-west-2', false, i)),
  ]);
  assert.deepEqual(r, { arg: 'region', op: '=', value: 'us-east-1', hits: 4, misses: 8 });
});

test('exposure: none when chance could explain it, an exception exists, or a side is too thin', () => {
  // 2 hits and 2 misses: a random number separates them a third of the time
  assert.equal(
    exposureOf([refund(900, true), refund(700, true), refund(20, false), refund(30, false)]),
    null,
  );
  // one exception is no separation
  const mixed = [
    ...[659, 812, 1204, 1990].map((a) => refund(a, true)),
    ...[20, 88, 140, 233, 301, 377, 399, 700].map((a) => refund(a, false)),
  ];
  assert.equal(exposureOf(mixed), null);
  // all failing (the record's case) or all passing: no exposure to learn
  assert.equal(exposureOf([900, 800, 700, 1000, 1200].map((a) => refund(a, true))), null);
  assert.equal(exposureOf([20, 30, 40, 50, 60].map((a) => refund(a, false))), null);
});
