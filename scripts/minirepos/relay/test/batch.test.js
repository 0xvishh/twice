import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode, send } from '../src/client.js';

test('batch ok 0', async () => {
  const r = await send(encode({ n: 0 }));
  assert.equal(r.n, 0);
});

test('batch ok 1', async () => {
  const r = await send(encode({ n: 1 }));
  assert.equal(r.n, 1);
});

test('batch ok 2', async () => {
  const r = await send(encode({ n: 2 }));
  assert.equal(r.n, 2);
});

test('batch ok 3', async () => {
  const r = await send(encode({ n: 3 }));
  assert.equal(r.n, 3);
});

test('batch ok 4', async () => {
  const r = await send(encode({ n: 4 }));
  assert.equal(r.n, 4);
});

test('batch ok 5', async () => {
  const r = await send(encode({ n: 5 }));
  assert.equal(r.n, 5);
});

test('batch known bug 0', async () => {
  const r = await send(encode({ n: 0 }));
  assert.equal(r.v, 3);
});

test('batch known bug 1', async () => {
  const r = await send(encode({ n: 1 }));
  assert.equal(r.v, 3);
});
