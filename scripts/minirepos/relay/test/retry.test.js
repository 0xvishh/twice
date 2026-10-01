import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode, send } from '../src/client.js';

test('retry ok 0', async () => {
  const r = await send(encode({ n: 0 }));
  assert.equal(r.n, 0);
});

test('retry ok 1', async () => {
  const r = await send(encode({ n: 1 }));
  assert.equal(r.n, 1);
});

test('retry ok 2', async () => {
  const r = await send(encode({ n: 2 }));
  assert.equal(r.n, 2);
});

test('retry known bug 0', async () => {
  const r = await send(encode({ n: 0 }));
  assert.equal(r.v, 3);
});
