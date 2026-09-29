// `twice demo`: deterministic, fast, and every story beat it narrates really happens in the run.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { runDemo } from '../../src/lab/demo.ts';

test('demo: the same seed prints the same run, and the story beats happen', async () => {
  const a = await runDemo();
  assert.equal(await runDemo(), a);
  const lesson = /lesson {4}(l-[0-9a-f]{16}): tentative\./.exec(a)?.[1];
  assert.ok(lesson, 'day 1 forms a tentative lesson');
  for (const beat of [
    'R = `docker compose up -d` (prerequisite)',
    '-> verified: lift',
    "Known issue in other agents' sessions (not yet seen here)",
    'is unsafe: a download piped into a shell',
    'never delivered (delivered 0 times)',
    'Twice: noted — From now on, always run the auth tests with `--runInBand`',
    'twice at session start: [twice:p-',
    '-> revalidating',
    `━━ twice why ${lesson}`,
  ]) {
    assert.ok(a.includes(beat), beat);
  }
  // the summary: Twice ahead of memory on this seed, and memory's poisoned advice was served
  const row = (arm: string) => {
    const m = new RegExp(
      `${arm} +repeat mistakes +(\\d+) · tokens +([\\d,]+) · human interventions (\\d+)`,
    ).exec(a);
    assert.ok(m, arm);
    return m.slice(1).map((x) => Number(x.replaceAll(',', '')));
  };
  const [memory, twice] = [row('memory'), row('twice')];
  for (const i of [0, 1, 2]) assert.ok((twice[i] ?? 0) <= (memory[i] ?? 0), `metric ${i}`);
  assert.match(a, /and served it [1-9]\d* times? in later sessions/);
});

test('cli: twice demo runs in well under 15 s', () => {
  const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
  const t = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [cli, 'demo'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Number(process.hrtime.bigint() - t) / 1e9 < 15);
  assert.match(r.stdout, /^twice demo · seed \d+/);
});
