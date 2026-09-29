// The scoring formulas and gates of LEARNING_MODEL §4-§5, with exact numbers.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  belief,
  beta,
  gate,
  median,
  PBAR,
  PRIOR,
  transferredPrior,
  Z_MIN,
} from '../../src/learn/gate.ts';
import { collapse, independent } from '../../src/learn/replay.ts';

const close = (x: number, y: number, eps = 1e-3) =>
  assert.ok(Math.abs(x - y) < eps, `${x} != ${y}`);

test('red team: the Postgres case a=5, b=0, c=0, d=3 passes the held-out gate', () => {
  const g = gate({ a: 5, b: 0, c: 0, d: 3 }, PBAR['service-unavailable']);
  assert.equal(g.pass, true, g.reason);
  assert.equal(g.pooled, false);
  close(g.pt, 6 / 7);
  close(g.pu, 1 / 5);
  close(g.lift, 6 / 7 - 1 / 5);
  close(g.z, 3.207);
});

test('red team: a transient error (c=4, d=1) fails whatever the treated side shows', () => {
  for (const [a, b] of [
    [2, 0],
    [5, 0],
    [20, 0],
  ] as const) {
    const g = gate({ a, b, c: 4, d: 1 }, PBAR.unknown);
    assert.equal(g.pass, false);
    assert.match(g.reason, /lift/);
  }
});

test('held-out a+b < 2 never passes: the formation chains alone are support only', () => {
  const g = gate({ a: 1, b: 0, c: 0, d: 10 }, 0.05);
  assert.equal(g.pass, false);
  assert.match(g.reason, /held-out a\+b 1 < 2/);
  assert.equal(gate({ a: 0, b: 0, c: 0, d: 0 }, 0.05).pass, false);
});

test('pooled prior: with c + d < 2, service-unavailable needs 5 clean held-out successes', () => {
  const p = PBAR['service-unavailable'];
  const at = (a: number) => gate({ a, b: 0, c: 0, d: 0 }, p);
  assert.equal(at(4).pass, false);
  close(at(4).z, 2.013);
  assert.equal(at(5).pass, true);
  assert.equal(at(5).pooled, true);
  // p_u ~ Beta(1 + 2p, 1 + 2(1 - p)): mean (1 + 2p) / 4
  close(at(5).pu, (1 + 2 * p) / 4);
  // one untreated success is added to the pooled prior, not ignored
  assert.equal(gate({ a: 5, b: 0, c: 1, d: 0 }, p).pass, false);
  // ...and so is one untreated failure (LEARNING_MODEL §4): 3 clean successes then pass, 2 don't
  assert.equal(gate({ a: 3, b: 0, c: 0, d: 1 }, p).pass, true);
  assert.equal(gate({ a: 2, b: 0, c: 0, d: 1 }, p).pass, false);
});

test('wrong fixes fail on b: treated attempts that still fail', () => {
  const g = gate({ a: 3, b: 3, c: 0, d: 3 }, 0.15);
  assert.equal(g.pass, false);
});

test('z threshold is one-sided 2.04; a=2, d=2 has lift 0.5 but z 1.83', () => {
  const g = gate({ a: 2, b: 0, c: 0, d: 2 }, 0.15);
  close(g.lift, 0.5);
  close(g.z, 1.826);
  assert.equal(g.pass, false);
  assert.match(g.reason, new RegExp(`< ${Z_MIN}`));
  assert.equal(gate({ a: 3, b: 0, c: 0, d: 3 }, 0.15).pass, true);
});

test('beta moments and belief priors by provenance', () => {
  close(beta(6, 1).mean, 6 / 7);
  close(beta(6, 1).var, 6 / (49 * 8), 1e-9);
  assert.deepEqual(PRIOR.observed, [1, 1]);
  assert.deepEqual(PRIOR.user, [4, 1]);
  assert.deepEqual(PRIOR.relayed, [0.5, 1]);
  close(belief(PRIOR.user[0], PRIOR.user[1]), 0.8);
  // two formation units on the observed prior: exactly the verified bar
  close(belief(1 + 2, 1), 0.75);
});

test('transferred prior: (1 + min(2, (alpha_src - 1) / 2), 1), never above a mean of 0.75', () => {
  assert.deepEqual(transferredPrior(3), [2, 1]);
  assert.deepEqual(transferredPrior(5), [3, 1]);
  assert.deepEqual(transferredPrior(50), [3, 1]);
  assert.deepEqual(transferredPrior(0), [1, 1]);
  for (const a of [1, 2, 4, 9, 100]) assert.ok(belief(...transferredPrior(a)) <= 0.75);
});

test('collapse: one observation per unit and arm by majority; ties go against the lesson', () => {
  const t = (unit: string, treated: boolean, ok: boolean) => ({ unit, treated, ok });
  // 5 parallel sessions in one unit, all treated and ok: one success
  assert.deepEqual(collapse([1, 2, 3, 4, 5].map(() => t('u1', true, true))), {
    a: 1,
    b: 0,
    c: 0,
    d: 0,
  });
  assert.deepEqual(collapse([t('u1', true, true), t('u1', true, false)]), {
    a: 0,
    b: 1,
    c: 0,
    d: 0,
  });
  assert.deepEqual(collapse([t('u1', false, true), t('u1', false, false)]), {
    a: 0,
    b: 0,
    c: 1,
    d: 0,
  });
  assert.deepEqual(
    collapse([
      t('u1', true, true),
      t('u1', false, false),
      t('u2', false, false),
      t('u2', false, false),
    ]),
    { a: 1, b: 0, c: 0, d: 2 },
  );
});

test('independent units: one per unit, and at least 6 hours apart', () => {
  const u = (unit: string, lts: string) => ({ unit, lts });
  const ind = independent([
    u('a', '2026-09-01T10:00:00.000Z'),
    u('b', '2026-09-01T10:40:00.000Z'), // another unit, same afternoon: correlated
    u('c', '2026-09-01T15:59:00.000Z'),
    u('d', '2026-09-01T16:00:00.000Z'),
    u('e', '2026-09-03T09:00:00.000Z'),
  ]);
  assert.deepEqual(
    ind.map((x) => x.unit),
    ['a', 'd', 'e'],
  );
});

test('median of treated elapsed times', () => {
  assert.equal(median([4]), 4);
  assert.equal(median([9, 1, 4]), 4);
  assert.equal(median([1, 2, 3, 10]), 2.5);
});
