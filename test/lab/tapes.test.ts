// Every committed recording (lab-tapes*/<dir>/run.json) replays to its committed numbers, with no
// hook errors (a request the tape doesn't hold is one). A new recording must be pinned here too:
// the last test fails for a tape directory with no entry.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runBench } from '../../src/lab/bench.ts';
import { EXTERNAL_FACTORIES, type ExternalArm, tapedClients } from '../../src/lab/external.ts';
import { tapedLlm } from '../../src/lab/llm-agent.ts';
import { V2_CAP } from '../../src/lab/v2.ts';
import { worldNamed } from '../../src/lab/worlds/index.ts';

const ROOT = new URL('../..', import.meta.url).pathname;

/** Per tape directory: per arm, repeat mistakes / opportunity, false lesson rate, context tokens /
 * task (means over the recorded seeds, as docs/BENCHMARK.md reports them), and the hook errors the
 * recording holds (a request that failed live fails the same way on replay). */
const PINNED: Record<string, Record<string, [number, number, number, number?]>> = {
  'lab-tapes': {
    'mem0-local': [0.8952, 0.3158, 290.91],
    supermemory: [1.2601, 0.2605, 166.67],
  },
  'lab-tapes-worlds/support': { supermemory: [1.0891, 0.0166, 202.83] },
  'lab-tapes-worlds/ops': { supermemory: [0.7945, 0.1129, 189.47] },
  // benchmark v2: situational retrieval, equal context cap; two Supermemory status polls timed out
  'lab-tapes-v2': {
    'mem0-local-situ': [0.8672, 0.2559, 545.99],
    'supermemory-situ': [1.064, 0.2466, 360.34, 2],
  },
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
      ...(run.cap ? { cap: V2_CAP } : {}),
    });
    for (const [arm, [repeat, falseLesson, overhead, errors]] of Object.entries(arms)) {
      const m = r.metrics[arm];
      assert.equal(r.hookErrors[arm], errors ?? 0, `${dir} ${arm}: hook errors`);
      assert.equal(m?.repeatMistake.mean.toFixed(4), repeat.toFixed(4), `${dir} ${arm} repeat`);
      assert.equal(m?.falseLesson.mean.toFixed(4), falseLesson.toFixed(4), `${dir} ${arm} false`);
      assert.equal(m?.overhead.mean.toFixed(2), overhead.toFixed(2), `${dir} ${arm} context`);
    }
  });
}

/** LLM-tier tapes (lab-tapes-llm/<world>): per arm, repeat mistakes / opportunity and context
 * tokens / task, replayed from the recorded model replies. */
const PINNED_LLM: Record<string, Record<string, [number, number]>> = {
  'lab-tapes-llm/coding': {
    none: [1.0881, 0],
    memory: [0.5161, 146.72],
    'memory-situ': [0.5323, 243.22],
    twice: [0.2368, 30.79],
  },
  'lab-tapes-llm/studio': {
    none: [0.8688, 0],
    memory: [0.477, 168.29],
    'memory-situ': [0.3948, 328.76],
    twice: [0.5267, 46.08],
  },
};

for (const [dir, arms] of Object.entries(PINNED_LLM)) {
  test(`${dir} (LLM tier) replays to its committed numbers`, async () => {
    const run = JSON.parse(readFileSync(join(ROOT, dir, 'run.json'), 'utf8'));
    const r = await runBench({
      arms: run.arms,
      seeds: run.seeds,
      days: run.days,
      compliance: run.compliance,
      world: worldNamed(run.world),
      ...(run.cap ? { cap: V2_CAP } : {}),
      llm: (arm, seed) => tapedLlm(join(ROOT, dir, arm, `seed-${seed}.jsonl`), 'replay'),
    });
    for (const [arm, [repeat, overhead]] of Object.entries(arms)) {
      const m = r.metrics[arm];
      assert.equal(r.hookErrors[arm], 0, `${dir} ${arm}: hook errors`);
      assert.equal(m?.repeatMistake.mean.toFixed(4), repeat.toFixed(4), `${dir} ${arm} repeat`);
      assert.equal(m?.overhead.mean.toFixed(2), overhead.toFixed(2), `${dir} ${arm} context`);
    }
  });
}

test('every committed tape directory is pinned above', () => {
  const found = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /^lab-tapes[^/]*\/.*run\.json$/.test(f))
    .map((f) => dirname(f));
  assert.deepEqual(found.sort(), [...Object.keys(PINNED), ...Object.keys(PINNED_LLM)].sort());
});
