import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode, send } from '../src/client.js';

test('encode ok 0', async () => {
  const r = await send(encode({ n: 0 }));
  assert.equal(r.n, 0);
});

test('encode ok 1', async () => {
  const r = await send(encode({ n: 1 }));
  assert.equal(r.n, 1);
});

test('encode ok 2', async () => {
  const r = await send(encode({ n: 2 }));
  assert.equal(r.n, 2);
});

test('encode ok 3', async () => {
  const r = await send(encode({ n: 3 }));
  assert.equal(r.n, 3);
});
