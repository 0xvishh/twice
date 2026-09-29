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
    'Nothing is listening on :5432 (postgresql) right now (probe: TCP connect to 127.0.0.1:5432)',
    'probe-confirmed deny before the call -> followed, success',
    "bo's cell (app · codex) had no evidence of its own",
    'probe_false_alarm: nothing listens on :5432 any more',
    'is unsafe: a download piped into a shell',
    'never delivered (delivered 0 times)',
    'Twice: noted — From now on, always run the auth tests with `--runInBand`',
    'twice at session start: [twice:p-',
    `━━ twice why ${lesson}`,
  ]) {
    assert.ok(a.includes(beat), beat);
  }
  // the summary is whatever the seed gives (the seed was picked for the beats, not for it)
  for (const arm of ['none', 'memory', 'twice']) {
    assert.match(
      a,
      new RegExp(`${arm} +repeat mistakes +\\d+ · tokens +[\\d,]+ · human interventions \\d+`),
    );
  }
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
