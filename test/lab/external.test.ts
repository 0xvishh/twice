// Real memory systems as bench arms (src/lab/external.ts), against in-process fakes of the mem0
// and Supermemory APIs: what each arm sends and delivers, failing open, and record/replay tapes.
// Never the network.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Arm, ArmContext } from '../../src/lab/arms.ts';
import { renderBench, runBench } from '../../src/lab/bench.ts';
import {
  apiKey,
  type ExternalArm,
  type Http,
  mem0Arm,
  supermemoryArm,
  taped,
} from '../../src/lab/external.ts';
import { runSession } from '../../src/lab/sim.ts';
import {
  AGENTS,
  type Agent,
  COMPLIANCE,
  detailsFor,
  promptFor,
  type SessionSpec,
  TASKS,
} from '../../src/lab/world.ts';
import { fake } from './fake-memory.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-external-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

type Json = Record<string, unknown>;

const careful: Agent = {
  ...(AGENTS[0] as Agent),
  skill: 1,
  blindRetryRate: 0,
  probeHabit: 0,
  humanAfter: 9,
  gullible: 0,
};

function s1(idx: number, down: boolean): SessionSpec {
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
    force: { 'postgres-down': down, 'registry-timeout': false },
  };
}

const ctx = (): ArmContext => ({
  seed: 1,
  dir: join(tmp, `d${n}`),
  projectsRoot: join(tmp, `p${n++}`),
  clock: { now: '' },
});

async function sessions(arm: Arm, specs: SessionSpec[]) {
  const root = join(tmp, `r${n++}`);
  const recs = [];
  for (const s of specs) {
    recs.push(await runSession(s, arm, { root, follow: COMPLIANCE.equal, clock: { now: '' } }));
  }
  await arm.close?.();
  return recs;
}

const FACTORIES: Record<ExternalArm, typeof mem0Arm> = {
  mem0: mem0Arm,
  supermemory: supermemoryArm,
};

for (const name of ['mem0', 'supermemory'] as const) {
  test(`${name}: the session goes in under the seed's namespace; the fix comes back next time`, async () => {
    const f = fake();
    const arm = FACTORIES[name]({ tag: 't', http: () => f.http })(ctx());
    const [first, second] = await sessions(arm, [s1(0, true), s1(1, true)]);
    const ns = 'twice-lab-t-s1';
    // a namespace left from an earlier recording is cleared before the first session
    assert.match(JSON.stringify(f.log[0]), new RegExp(`${ns}`));
    assert.equal(f.log[0]?.method, 'DELETE');
    const add = f.log.find(
      (r) => r.path === (name === 'mem0' ? '/v3/memories/add/' : '/v3/documents'),
    );
    const body = add?.body as Json;
    assert.equal(body[name === 'mem0' ? 'user_id' : 'containerTag'], ns);
    assert.deepEqual(body.metadata, { cwd: s1(0, true).task.cwd });
    const sent = JSON.stringify(body);
    assert.match(sent, /ran `pnpm test` → failed: .*5432/);
    assert.match(sent, /ran `docker compose up -d` → ok/);
    // the first session had nothing to recall; the second is told the fix before it acts
    assert.equal(first?.items.length, 0);
    const told = second?.items.filter((i) => i.advice && i.conditions.includes('postgres-down'));
    assert.ok(told?.length, JSON.stringify(second?.items));
    assert.equal(told?.[0]?.verdict, 'correct');
    // at the end of the seed, the namespace is deleted
    assert.equal(f.log.at(-1)?.method, 'DELETE');
    assert.equal(f.mems.length, 0);
  });
}

test('supermemory: waits for extraction after `done`; a status poll tapes only its status', async () => {
  const file = join(tmp, 'tapes-sm', 'supermemory', 'seed-1.jsonl');
  const f = fake();
  const arm = supermemoryArm({ tag: 't', http: () => taped(file, 'record', f.http) })(ctx());
  await sessions(arm, [s1(0, true)]);
  const add = f.log.find((r) => r.path === '/v3/documents');
  assert.equal((add?.body as Json | undefined)?.dreaming, 'instant');
  assert.equal(f.log.filter((r) => r.path === '/v3/documents/d1').length, 2);
  const polls = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.includes('/v3/documents/d1'))
    .map((l) => JSON.parse(l).res);
  assert.deepEqual(polls, [
    { status: 'done', dreamingStatus: 'dreaming' },
    { status: 'done', dreamingStatus: 'done' },
  ]);
});

test('external arms fail open: an API error is a hook error, the session runs as without memory', async () => {
  const down: Http = {
    sleep: async () => {},
    send: async (req) => {
      throw new Error(`HTTP 503 on ${req.path}`);
    },
  };
  const [rec] = await sessions(mem0Arm({ tag: 't', http: () => down })(ctx()), [s1(0, true)]);
  assert.ok(Number(rec?.hookErrors) > 0);
  assert.equal(rec?.success, true);
  assert.equal(rec?.items.length, 0);
});

test('tapes: a recording replays to the same deliveries; a changed request is refused', async () => {
  const file = join(tmp, 'tapes', 'mem0', 'seed-1.jsonl');
  const f = fake();
  const specs = [s1(0, true), s1(1, true), s1(2, false)];
  const rec = mem0Arm({ tag: 't', http: () => taped(file, 'record', f.http) })(ctx());
  const recorded = await sessions(rec, specs);
  assert.ok(readFileSync(file, 'utf8').split('\n').filter(Boolean).length === f.log.length);
  assert.throws(() => taped(file, 'record', f.http), /exists/);

  const play = mem0Arm({ tag: 't', http: () => taped(file, 'replay') })(ctx());
  const replayed = await sessions(play, specs);
  assert.deepEqual(replayed, recorded);
  assert.equal(
    replayed.reduce((x, r) => x + r.hookErrors, 0),
    0,
  );

  // another namespace asks different questions than the tape answers
  const other = mem0Arm({ tag: 'u', http: () => taped(file, 'replay') })(ctx());
  const [r] = await sessions(other, specs.slice(0, 1));
  assert.ok(Number(r?.hookErrors) > 0);
  assert.throws(() => taped(join(tmp, 'none.jsonl'), 'replay'), /no tape/);
});

test('tapes: an interrupted recording resumes; the taped part replays and nothing of it is sent', async () => {
  const specs = [s1(0, true), s1(1, true), s1(2, false)];
  const straightTape = join(tmp, 'resume', 'a', 'mem0', 'seed-1.jsonl');
  const fa = fake();
  const straight = await sessions(
    mem0Arm({ tag: 't', http: () => taped(straightTape, 'record', fa.http) })(ctx()),
    specs,
  );
  // the same recording, killed after two sessions (no close): the remote keeps what it got
  const tape = join(tmp, 'resume', 'b', 'mem0', 'seed-1.jsonl');
  const fb = fake();
  const killed = mem0Arm({ tag: 't', http: () => taped(tape, 'record', fb.http) })(ctx());
  const root = join(tmp, `r${n++}`);
  for (const x of specs.slice(0, 2)) {
    await runSession(x, killed, { root, follow: COMPLIANCE.equal, clock: { now: '' } });
  }
  const sent = fb.log.length;
  const resumed = await sessions(
    mem0Arm({ tag: 't', http: () => taped(tape, 'resume', fb.http) })(ctx()),
    specs,
  );
  assert.deepEqual(resumed, straight);
  assert.equal(readFileSync(tape, 'utf8'), readFileSync(straightTape, 'utf8'));
  // only the third session and the final cleanup went out: the first clear was replayed
  assert.equal(fb.log.length - sent, fa.log.length - sent);
  assert.notEqual(fb.log[sent]?.method, 'DELETE');
});

test('bench: pass criteria against every memory baseline present', async () => {
  const fakes = new Map<string, ReturnType<typeof fake>>();
  const http = (arm: ExternalArm, seed: number) => {
    const k = `${arm}-${seed}`;
    if (!fakes.has(k)) fakes.set(k, fake());
    return (fakes.get(k) as ReturnType<typeof fake>).http;
  };
  const r = await runBench({
    arms: [
      'none',
      'memory',
      mem0Arm({ tag: 't', http }),
      supermemoryArm({ tag: 't', http }),
      'oracle',
    ],
    seeds: 1,
    days: 3,
  });
  assert.deepEqual(r.arms, ['none', 'memory', 'mem0', 'supermemory', 'oracle']);
  const out = renderBench(r);
  for (const b of ['memory', 'mem0', 'supermemory']) {
    assert.match(out, new RegExp(`Pass criteria \\(oracle vs ${b}\\):`));
  }
  assert.match(out, /Context lines naming a known fix or instruction: .*mem0 /);
  assert.equal(r.hookErrors.mem0 ?? 0, 0);
});

test('apiKey: strips whitespace and invisible characters pasted into the key', () => {
  assert.equal(apiKey('mem0', { MEM0_API_KEY: ' m0-\u200Babc\n' }), 'm0-abc');
  assert.equal(apiKey('supermemory', { SUPERMEMORY_API_KEY: 'sm_\uFEFFxyz' }), 'sm_xyz');
  assert.equal(apiKey('mem0', {}), '');
});
