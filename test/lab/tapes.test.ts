// Every committed recording (lab-tapes*/<dir>/run.json) replays to its committed numbers, with no
// hook errors (a request the tape doesn't hold is one). A new recording must be pinned here too:
// the last test fails for a tape directory with no entry.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runBench } from '../../src/lab/bench.ts';
import { EXTERNAL_FACTORIES, type ExternalArm, tapedClients } from '../../src/lab/external.ts';
import { worldNamed } from '../../src/lab/worlds/index.ts';

const ROOT = new URL('../..', import.meta.url).pathname;

/** Per tape directory: per arm, repeat mistakes / opportunity, false lesson rate, context tokens /
 * task (means over the recorded seeds, as docs/BENCHMARK.md reports them). */
const PINNED: Record<string, Record<string, [number, number, number]>> = {
  'lab-tapes': {
    'mem0-local': [0.8952, 0.3158, 290.91],
    supermemory: [1.2601, 0.2605, 166.67],
  },
  'lab-tapes-worlds/support': { supermemory: [1.0891, 0.0166, 202.83] },
  'lab-tapes-worlds/ops': { supermemory: [0.7945, 0.1129, 189.47] },
};

for (const [dir, arms] of Object.entries(PINNED)) {
  test(`${dir} replays to its committed numbers`, async () => {
    const run = JSON.parse(readFileSync(join(ROOT, dir, 'run.json'), 'utf8'));
    const http = tapedClients(join(ROOT, dir), 'replay');
    const r = await runBench({
      arms: Object.keys(arms).map((a) =>
        EXTERNAL_FACTORIES[a as ExternalArm]({ tag: run.tag, http }),
      ),
      seeds: run.seeds,
      days: run.days,
      compliance: run.compliance,
      world: worldNamed(run.world),
    });
    for (const [arm, [repeat, falseLesson, overhead]] of Object.entries(arms)) {
      const m = r.metrics[arm];
      assert.equal(r.hookErrors[arm], 0, `${dir} ${arm}: hook errors`);
      assert.equal(m?.repeatMistake.mean.toFixed(4), repeat.toFixed(4), `${dir} ${arm} repeat`);
      assert.equal(m?.falseLesson.mean.toFixed(4), falseLesson.toFixed(4), `${dir} ${arm} false`);
      assert.equal(m?.overhead.mean.toFixed(2), overhead.toFixed(2), `${dir} ${arm} context`);
    }
  });
}

test('every committed tape directory is pinned above', () => {
  const found: string[] = [];
  const walk = (d: string) => {
    if (existsSync(join(ROOT, d, 'run.json'))) found.push(d);
    for (const e of readdirSync(join(ROOT, d), { withFileTypes: true }))
      if (e.isDirectory()) walk(join(d, e.name));
  };
  for (const e of readdirSync(ROOT)) if (/^lab-tapes/.test(e)) walk(e);
  assert.deepEqual(found.sort(), Object.keys(PINNED).sort());
});
