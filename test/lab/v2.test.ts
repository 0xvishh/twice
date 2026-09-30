// Benchmark v2 (src/lab/v2.ts, llm-agent.ts, worlds/studio.ts, the situational memory arm).

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memoryArm } from '../../src/lab/arms.ts';
import { runBench } from '../../src/lab/bench.ts';
import { tapedLlm } from '../../src/lab/llm-agent.ts';
import { type LlmPolicy, runSession } from '../../src/lab/sim.ts';
import { paired, properties, runSnapshots, V2_CAP } from '../../src/lab/v2.ts';
import {
  AGENTS,
  type Agent,
  COMPLIANCE,
  detailsFor,
  promptFor,
  type SessionSpec,
  schedule,
  TASKS,
} from '../../src/lab/world.ts';
import { studioWorld } from '../../src/lab/worlds/studio.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-v2-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const careful: Agent = {
  ...(AGENTS[0] as Agent),
  skill: 1,
  blindRetryRate: 0,
  probeHabit: 0,
  humanAfter: 9,
};

function s1(idx: number): SessionSpec {
  const t = TASKS.find((x) => x.id === 'test');
  assert.ok(t);
  const details = detailsFor(1, idx);
  return {
    seed: 1,
    idx,
    day: idx + 1,
    minute: 600,
    agent: careful,
    task: t,
    details,
    prompt: promptFor(t, details, 0),
    force: { 'postgres-down': true, 'registry-timeout': false },
  };
}

test('memory-situ: after a failure, the memory keyed on its error comes back, even if the prompt showed it', async () => {
  const arm = memoryArm({ situational: 'post' });
  const root = join(tmp, `r${n++}`);
  const env = { root, follow: COMPLIANCE.equal, clock: { now: '' } };
  await runSession(s1(0), arm, env);
  assert.match(arm.memories().join('\n'), /docker compose up -d/);
  const rec = await runSession({ ...s1(1), agent: { ...careful, follow: COMPLIANCE.equal } }, arm, {
    ...env,
    follow: { ...COMPLIANCE.equal, prompt: 0, session_start: 0, post: 0, context: 0 },
  });
  const at = (t: string) => rec.items.filter((i) => i.timing === t && i.advice === 'compose-up');
  assert.ok(at('prompt').length || at('session_start').length, 'recalled up front');
  assert.ok(at('post_failure').length, 'and again, keyed on the error');
});

test('paired: a verdict only when the interval of the difference excludes 0', () => {
  assert.equal(paired([1, 1, 1], [2, 2.1, 1.9], 'low').verdict, 'win');
  assert.equal(paired([1, 3, 1], [2, 1, 2], 'low').verdict, 'tie');
  assert.equal(paired([0.9, 0.8], [0.5, 0.4], 'high').verdict, 'win');
  assert.equal(paired([3, 3, 3], [1, 1.1, 0.9], 'low').verdict, 'loss');
});

test('studio: the held-out siblings arrive on day 12; every arm meets the same schedule', () => {
  const w = studioWorld(0);
  const specs = schedule(1, 20, AGENTS, w);
  const first = (id: string) => specs.find((s) => s.task.id === id)?.day;
  assert.ok((first('worker') ?? 0) >= 12);
  assert.ok((first('customers') ?? 0) >= 12);
  assert.ok((first('unit') ?? 99) < 12);
  assert.ok(w.heldOut);
});

test('studio: the cheap strategy costs less; the reversion flips the right fix twice', async () => {
  const w = studioWorld(0);
  const r = await runBench({ arms: ['none'], seeds: [1], days: 40, world: w, cap: V2_CAP });
  const recs = r.records.none?.[0] ?? [];
  const g1 = recs.filter((x) => x.scenario === 'G1');
  const tok = (re: RegExp) => {
    const xs = g1.filter((x) => re.test(x.attempt ?? '') && x.retries === 0);
    return xs.reduce((a, x) => a + x.tokens, 0) / xs.length;
  };
  assert.ok(tok(/--changed/) < tok(/run$/));
  const node = (from: number, to: number) =>
    new Set(
      recs
        .filter((x) => x.day >= from && x.day < to)
        .flatMap((x) => x.occurrences.map((o) => o.cond))
        .filter((c) => c.startsWith('node-')),
    );
  assert.deepEqual([...node(0, 12)], ['node-too-old']);
  assert.deepEqual([...node(12, 24)], ['node-too-new']);
  assert.deepEqual([...node(24, 40)], ['node-too-old']);
  const p = properties(recs, w);
  assert.equal(p.cheapShare > 0 && p.cheapShare < 0.5, true);
});

test('LLM tier: the model picks from the options; a recording replays to the same sessions', async () => {
  const seen: string[] = [];
  // a stand-in model: runs whatever fix the injected context or a failure names, else the task
  const fake: LlmPolicy = {
    async choose(_system, user) {
      seen.push(user);
      const opts = [...user.matchAll(/^(\d+)\. `([^`]+)`/gm)];
      const want = opts.find((o) => o[2] === 'docker compose up -d');
      const failed = /FAILED/.test(user.split('Options')[0] ?? '');
      return JSON.stringify({ option: Number(failed && want ? want[1] : 1) });
    },
  };
  const file = join(tmp, 'llm', 'seed-1.jsonl');
  const run = (llm: LlmPolicy) =>
    runSession(s1(5), memoryArm(), {
      root: join(tmp, `r${n++}`),
      follow: COMPLIANCE.equal,
      clock: { now: '' },
      llm,
    });
  const a = await run(tapedLlm(file, 'record', fake));
  assert.ok(a.success);
  assert.ok(a.decisions >= 2);
  assert.match(seen[0] ?? '', /Options \(run exactly one next\):/);
  assert.match(seen[1] ?? '', /ECONNREFUSED 127\.0\.0\.1:5432/);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, a.decisions);
  const b = await run(tapedLlm(file, 'replay'));
  assert.deepEqual({ ...b, sessionId: '' }, { ...a, sessionId: '' });
});

test('snapshots: a frozen arm learns nothing from the batch; C_N at N = 0 is C_0', async () => {
  const snaps = await runSnapshots(
    { arms: ['none', 'memory'], seeds: [1], days: 4, world: studioWorld(0) },
    [0, 20],
  );
  const [s0, s20] = snaps;
  assert.deepEqual(s0?.trained.memory, s0?.empty.memory);
  assert.ok((s20?.trained.memory?.[0]?.[1] ?? 9) <= (s20?.empty.memory?.[0]?.[1] ?? 0));
});
