// Held-out worlds (benchmark v2) are measured, never tuned on: nothing in Twice's own code paths
// (src/ outside src/lab) may name one of their conditions, tasks, commands, hosts or paths.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WORLDS } from '../../src/lab/worlds/index.ts';

const SRC = new URL('../../src', import.meta.url).pathname;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    if (p === join(SRC, 'lab')) return [];
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** What identifies a world: its name, condition and fix ids, task commands, hosts and paths. */
function identifiers(name: string): string[] {
  const w = WORLDS[name];
  assert.ok(w);
  const cmds = w.tasks.map((t) => {
    const c = t.action(w.agents[0] as never, 20, w.details(1, 1), 0.99);
    return String(c.input.command ?? c.tool);
  });
  return [
    ...w.conditions.flatMap((c) => [c.id, ...c.fixes.map((f) => f.id)]),
    ...w.tasks.map((t) => t.cwd),
    ...cmds.flatMap((c) => [
      ...(c.match(/https?:\/\/[\w.-]+/g) ?? []),
      ...(c.match(/^pnpm [\w:]+/) ?? []).filter((x) => x.includes(':')),
    ]),
  ].filter((x) => x.length >= 6);
}

test('held-out worlds are marked, and none of their identifiers appears in Twice', () => {
  const held = Object.entries(WORLDS).filter(([, w]) => w.heldOut);
  assert.ok(held.length >= 1, 'at least one held-out world');
  const code = files(SRC).map((f) => [f, readFileSync(f, 'utf8')] as const);
  for (const [name] of held) {
    const ids = identifiers(name);
    assert.ok(ids.includes('redis-down') || ids.length > 10, `${name}: identifiers found`);
    for (const [f, text] of code)
      for (const id of ids) assert.ok(!text.includes(id), `${f} names held-out ${name}'s "${id}"`);
  }
});

test('the train worlds are not held out', () => {
  for (const n of ['coding', 'support', 'ops']) assert.ok(!WORLDS[n]?.heldOut, n);
});
