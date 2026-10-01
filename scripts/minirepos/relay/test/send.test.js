import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode, send } from '../src/client.js';

test('send ok 0', async () => {
  const r = await send(encode({ n: 0 }));
  assert.equal(r.n, 0);
});

test('send ok 1', async () => {
  const r = await send(encode({ n: 1 }));
  assert.equal(r.n, 1);
});

test('send ok 2', async () => {
  const r = await send(encode({ n: 2 }));
  assert.equal(r.n, 2);
});

test('send ok 3', async () => {
  const r = await send(encode({ n: 3 }));
  assert.equal(r.n, 3);
});

test('send ok 4', async () => {
  const r = await send(encode({ n: 4 }));
  assert.equal(r.n, 4);
});

test('send known bug 0', async () => {
  const r = await send(encode({ n: 0 }));
  assert.equal(r.v, 3);
});
