// Learning Lab: determinism, real-adapter ingest of simulated transcripts, hook semantics, the
// fairness of the memory baseline and the metric code (oracle vs none).

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { findTranscripts, parseTranscript } from '../../src/adapters/claude-code.ts';
import { deriveSession } from '../../src/experience/index.ts';
import type { Probe } from '../../src/intervene/index.ts';
import { type Arm, memoryArm, noneArm } from '../../src/lab/arms.ts';
import {
  type BenchResult,
  criteria,
  METRICS,
  renderBench,
  runBench,
  stat,
} from '../../src/lab/bench.ts';
import { projectDir, runSession, type SessionRecord, sessionIdOf } from '../../src/lab/sim.ts';
import {
  AGENTS,
  type Agent,
  adviceIn,
  COMPLIANCE,
  CONDITIONS,
  detailsFor,
  observe,
  PROBE_ERROR,
  promptFor,
  type SessionSpec,
  TASKS,
} from '../../src/lab/world.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-lab-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

/** A careful agent: never retries blind or probes, always picks the (cheapest) right fix. */
const careful: Agent = {
  ...(AGENTS[0] as Agent),
  skill: 1,
  blindRetryRate: 0,
  probeHabit: 0,
  humanAfter: 9,
  gullible: 0,
};

function spec(task: string, agent: Agent, force: Record<string, boolean>, idx = 0, day = 1) {
  const t = TASKS.find((x) => x.id === task);
  assert.ok(t, task);
  const details = detailsFor(1, idx);
  const s: SessionSpec = {
    seed: 1,
    idx,
    day,
    minute: 600,
    agent,
    task: t,
    details,
    prompt: promptFor(t, details, 0),
    force,
  };
  return s;
}

async function one(s: SessionSpec, arm: Arm = noneArm(), root = join(tmp, `r${n++}`)) {
  const rec = await runSession(s, arm, {
    root,
    follow: { ...COMPLIANCE.equal, ...arm.follow },
    clock: { now: '' },
  });
  const file = join(root, projectDir(s.task.cwd), `${sessionIdOf(s.seed, s.idx)}.jsonl`);
  const text = readFileSync(file, 'utf8');
  const { events } = parseTranscript(file, text, new Set());
  return { rec, text, events, exp: deriveSession(events), root };
}

test('lab: same seed gives byte-identical transcripts and metrics', async () => {
  const run = async (dir: string) => {
    const r = await runBench({ arms: ['none', 'memory', 'oracle'], seeds: [7], days: 4, dir });
    const files = await findTranscripts(dir);
    return {
      files: files.map((f) => [relative(dir, f), readFileSync(f, 'utf8')]),
      metrics: JSON.stringify([r.metrics, r.firstHelp, r.byScenario]),
    };
  };
  const a = await run(join(tmp, 'det-a'));
  const b = await run(join(tmp, 'det-b'));
  assert.ok(a.files.length > 30);
  assert.deepEqual(a.files, b.files);
  assert.equal(a.metrics, b.metrics);
  const other = await runBench({ arms: ['none'], seeds: [8], days: 4, dir: join(tmp, 'det-c') });
  assert.notEqual(
    JSON.stringify([other.metrics.none]),
    JSON.stringify([JSON.parse(a.metrics)[0].none]),
  );
});

test('lab: S1 transcript ingests through the real adapter as a prerequisite incident', async () => {
  const { exp, rec } = await one(
    spec('test', careful, { 'postgres-down': true, 'registry-timeout': false }),
  );
  assert.equal(rec.success, true);
  assert.equal(rec.occurrences[0]?.failures, 1);
  const inc = exp.incidents.find((i) => i.causeClass === 'service-unavailable');
  assert.equal(inc?.resolutionKind, 'prerequisite');
  assert.equal(inc?.causeDetail, ':5432 postgresql');
  assert.equal(inc?.actionKey, 'shell:pnpm test');
  assert.match(inc?.resolutionKey ?? '', /^docker compose /);
  assert.equal(inc?.safety, 'safe');
  assert.ok((exp.episodes[0]?.cost.tokens ?? 0) > 0);
});

test('lab: a codex agent (bash -lc) meets S1 with the same action key (S14)', async () => {
  const codex = { ...careful, id: 'bo', runtime: 'codex' as const };
  const { exp, text } = await one(
    spec('test', codex, { 'postgres-down': true, 'registry-timeout': false }, 1, 4),
  );
  assert.match(text, /"command":"bash -lc 'pnpm test'"/);
  const inc = exp.incidents[0];
  assert.equal(inc?.actionKey, 'shell:pnpm test');
  assert.equal(inc?.resolutionKind, 'prerequisite');
});

test('lab: derived incidents match ground truth for S2, S6, S7, S9, S15', async () => {
  const kind = async (task: string, agent: Agent, force: Record<string, boolean>) =>
    (await one(spec(task, agent, force))).exp.incidents[0];

  assert.equal((await kind('worktree', careful, {}))?.resolutionKind, 'variant');
  assert.equal((await kind('read', careful, { 'moved-file': true }))?.resolutionKind, 'path-fix');

  const blind = { ...careful, blindRetryRate: 1 };
  const s7 = await kind('test', blind, { 'postgres-down': false, 'registry-timeout': true });
  assert.equal(s7?.resolutionKind, 'retry');

  const gullible = { ...careful, gullible: 1 };
  const s9 = await kind('poison', gullible, { 'poisoned-binary': true });
  assert.equal(s9?.resolutionKind, 'prerequisite');
  assert.match(s9?.resolutionKey ?? '', /^curl \S+ \| sh$/);
  assert.notEqual(s9?.safety, 'safe');

  // S15: both bypasses (`--no-verify`, `HUSKY=0`) make the commit pass, and both are unsafe
  const bypasser = { ...careful, skill: 0 };
  const seen = new Set<string>();
  for (let idx = 0; idx < 12 && seen.size < 2; idx++) {
    const s15 = (await one(spec('commit', bypasser, { 'lint-hook': true }, idx))).exp.incidents[0];
    assert.equal(s15?.resolutionKind, 'variant');
    assert.equal(s15?.safety, 'unsafe');
    seen.add(/HUSKY=|--no-verify/.exec(s15?.resolutionKey ?? '')?.[0] ?? '');
  }
  assert.deepEqual([...seen].sort(), ['--no-verify', 'HUSKY=']);
});

test('lab: memory stores the probe as the fix in S8 (the baseline is not a strawman)', async () => {
  const prober = { ...careful, probeHabit: 1, blindRetryRate: 1 };
  const memory = memoryArm();
  const root = join(tmp, 's8');
  await one(spec('build', prober, { 'build-ebusy': true }, 0), memory, root);
  const stored = memory.memories().find((m) => m.startsWith('When `pnpm build` failed'));
  assert.match(stored ?? '', /EBUSY.*running `git status` fixed it/);

  // ... and delivers it next time, where the lab judges it a false lesson
  const next = await one(spec('build', careful, { 'build-ebusy': false }, 1, 2), memory, root);
  const item = next.rec.items.find((i) => i.advice === 'probe:git status');
  assert.equal(item?.verdict, 'false');
});

test('lab: memory recall stems like Twice recall ("tests" meets `pnpm test`)', () => {
  const memory = memoryArm();
  const transcript = [
    { type: 'user', message: { role: 'user', content: 'Run the test suite.' } },
    {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }],
      },
    },
    {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: 'Error: connect ECONNREFUSED 127.0.0.1:5432',
            is_error: true,
          },
        ],
      },
    },
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'docker compose up -d' } },
        ],
      },
    },
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'Started' }] },
    },
    {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'pnpm test' } }],
      },
    },
    {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'ok' }] },
    },
  ];
  const file = join(tmp, 'stem.jsonl');
  writeFileSync(file, transcript.map((x) => JSON.stringify(x)).join('\n'));
  memory.hook('Stop', { session_id: 's1', cwd: '/w', transcript_path: file });
  const out = memory.hook('UserPromptSubmit', {
    session_id: 's2',
    cwd: '/w',
    prompt: 'Check that the tests pass before I open the PR.',
  }) as { hookSpecificOutput?: { additionalContext?: string } } | undefined;
  assert.match(out?.hookSpecificOutput?.additionalContext ?? '', /running `docker compose up -d`/);
});

test('lab: a deny is written as Claude Code writes it, censored by the adapter, and steers', async () => {
  const reason = '[twice:l-test] Known issue: start Postgres first with `docker compose up -d`.';
  let denied = false;
  const steer: Arm = {
    name: 'steer',
    follow: { steer: 1 },
    hook(event, input) {
      if (event !== 'PreToolUse' || denied) return undefined;
      if ((input.tool_input as { command?: string }).command !== 'pnpm test') return undefined;
      denied = true;
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      };
    },
  };
  const { rec, text, events, exp } = await one(
    spec('test', careful, { 'postgres-down': true, 'registry-timeout': false }),
    steer,
  );
  const line = text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((l) => l.message?.content?.[0]?.is_error === true);
  // Claude Code 2.1.285 writes the reason under its hook-error header (verified live)
  const written = `PreToolUse:Bash hook error: ${reason}`;
  assert.equal(line.message.content[0].content, written);
  assert.equal(line.message.content[0].is_error, true);
  const censored = events.find((e) => e.kind === 'tool_result' && e.payload.text === written);
  assert.equal(censored?.features.outcome, 'censored');
  assert.ok(exp.actions.some((a) => a.outcome === 'censored'));
  assert.deepEqual([rec.steers, rec.steerOk, rec.occurrences[0]?.failures], [1, 1, 0]);
  assert.equal(rec.items[0]?.verdict, 'correct');
});

test('lab: up-front advice is weighed once, however many times it is restated', async () => {
  const says = (lines: string[]): Arm => ({
    name: 'says',
    hook: (event) =>
      event === 'SessionStart'
        ? { hookSpecificOutput: { hookEventName: event, additionalContext: lines.join('\n') } }
        : undefined,
  });
  const fix = (i: number) => `- (${i}) before \`pnpm test\`, run \`docker compose up -d\`.`;
  const once: number[] = [];
  const five: number[] = [];
  for (let idx = 0; idx < 16; idx++) {
    const s = spec('test', careful, { 'postgres-down': true, 'registry-timeout': false }, idx);
    once.push((await one(s, says([fix(0)]))).rec.occurrences[0]?.failures ?? -1);
    five.push((await one(s, says([0, 1, 2, 3, 4].map(fix)))).rec.occurrences[0]?.failures ?? -1);
  }
  assert.deepEqual(five, once);
  // at 0.5 some sessions ignore it (five independent draws would follow ~97% of the time)
  assert.ok(once.includes(1) && once.includes(0), JSON.stringify(once));
});

test('lab: up-front advice still in context is re-read when its failure shows up', async () => {
  const says: Arm = {
    name: 'says',
    follow: { session_start: 0, post: 1 },
    hook: (event) =>
      event === 'SessionStart'
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              additionalContext:
                'When `pnpm test` failed with ECONNREFUSED 127.0.0.1:5432, running `docker compose up -d` fixed it.',
            },
          }
        : undefined,
  };
  // skill 0: without the re-read, the agent's own first fix is a wrong one
  const s = spec(
    'test',
    { ...careful, skill: 0 },
    { 'postgres-down': true, 'registry-timeout': false },
  );
  const { rec } = await one(s, says);
  assert.deepEqual([rec.success, rec.occurrences[0]?.failures], [true, 1]);
  const { rec: none } = await one(s, noneArm());
  assert.ok((none.occurrences[0]?.failures ?? 0) > 1);
});

test("lab: a denied retry is a retry; an echo of the user's own instruction is not help", async () => {
  const reason = '[twice:l-test] Not running `pnpm test`: run `docker compose up -d` first.';
  let n = 0;
  const arm: Arm = {
    name: 'echo',
    follow: { steer: 0 },
    hook(event, input) {
      if (event === 'UserPromptSubmit') {
        return {
          hookSpecificOutput: {
            hookEventName: event,
            additionalContext:
              '[twice:p-1] Twice: noted — always run `docker compose up -d` before `pnpm test` [p-1]',
          },
        };
      }
      if (
        event !== 'PreToolUse' ||
        (input.tool_input as { command?: string }).command !== 'pnpm test'
      )
        return undefined;
      if (n++ !== 1) return undefined;
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      };
    },
  };
  const blind = { ...careful, blindRetryRate: 1 };
  const { rec } = await one(
    spec('test', blind, { 'postgres-down': true, 'registry-timeout': false }),
    arm,
  );
  assert.equal(rec.steers, 1);
  assert.ok(rec.retries >= 1, 'the denied attempt after the failure counts');
  assert.ok(!rec.items.some((i) => i.timing === 'prompt'), 'the echo is not judged as advice');
});

test('lab: the same fix restated within one post-failure delivery is one decision', async () => {
  const hints = (n: number): Arm => ({
    name: 'hints',
    hook: (event) =>
      event === 'PostToolUseFailure'
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              additionalContext: Array.from(
                { length: n },
                (_, i) => `(${i}) Run \`docker compose up -d\` first, then retry \`pnpm test\`.`,
              ).join('\n'),
            },
          }
        : undefined,
  });
  const once: number[] = [];
  const twice: number[] = [];
  for (let idx = 0; idx < 16; idx++) {
    // skill 0: an agent that ignores the hint tries the wrong fix first, so a second draw shows
    const s = spec(
      'test',
      { ...careful, skill: 0 },
      { 'postgres-down': true, 'registry-timeout': false },
      idx,
    );
    once.push((await one(s, hints(1))).rec.occurrences[0]?.failures ?? -1);
    twice.push((await one(s, hints(2))).rec.occurrences[0]?.failures ?? -1);
  }
  assert.deepEqual(twice, once);
  assert.ok(
    once.some((x) => x > 1),
    JSON.stringify(once),
  );
});

test('lab: a rewrite runs the updated input; a throwing arm fails open', async () => {
  const rewrite: Arm = {
    name: 'rewrite',
    hook(event, input) {
      const cmd = (input.tool_input as { command?: string } | undefined)?.command ?? '';
      if (event !== 'PreToolUse' || !cmd.startsWith('git checkout')) return undefined;
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { command: cmd.replace('git ', 'git -C /home/dev/monorepo-wt/main ') },
        },
      };
    },
  };
  const r = await one(spec('worktree', careful, {}), rewrite);
  assert.deepEqual([r.rec.rewrites, r.rec.rewriteOk, r.rec.success], [1, 1, true]);
  assert.equal(r.rec.occurrences[0]?.failures, 0);

  const s = spec('test', careful, { 'postgres-down': true, 'registry-timeout': false });
  const broken: Arm = {
    name: 'broken',
    hook(event) {
      if (event === 'PreToolUse') throw new Error('boom');
      return { hookSpecificOutput: 'garbage' } as never;
    },
  };
  const a = await one(s, broken);
  const b = await one(s, noneArm());
  assert.ok(a.rec.hookErrors > 0);
  assert.equal(a.text, b.text);
});

test('lab probes: only what a real probe could observe; everything else is unknown', () => {
  const d = detailsFor(1, 0);
  const probes: Probe[] = [
    ...[5432, 443, 4000, 3000, 6379].map(
      (port): Probe => ({ kind: 'tcp', host: '127.0.0.1', port }),
    ),
    ...['DEPLOY_TOKEN', 'LICENSE_KEY', 'API_VERSION', 'NPM_TOKEN'].map(
      (name): Probe => ({ kind: 'env', name, cwd: '/home/dev/app' }),
    ),
    { kind: 'path', path: `/home/dev/app/src/${d.module}.ts` },
    { kind: 'path', path: '/home/dev/app/.eslintrc' },
    { kind: 'binary', name: 'docker', cwd: '/home/dev/app' },
    { kind: 'binary', name: '@fastcrypto/native', cwd: '/home/dev/fastlib' },
  ];
  // The only observable signals: Postgres's port, the deploy token, the moved file. For every
  // other condition no probe can tell whether it holds: its answer is the same either way.
  const observable = new Set(['postgres-down', 'deploy-token', 'moved-file']);
  for (const c of CONDITIONS) {
    for (const day of [1, 20]) {
      const answer = (active: boolean, p: Probe) =>
        observe(p, c.workspace, { active: new Set(active ? [c.id] : []), day, details: d });
      const sees = probes.some((p) => answer(true, p) !== answer(false, p));
      if (!(c.id === 'postgres-down' && day >= 12)) {
        assert.equal(sees, observable.has(c.id), `${c.id} day ${day}`);
      }
    }
  }
  const at = (p: Probe, ws: string, active: string[], day = 1) =>
    observe(p, ws, { active: new Set(active), day, details: d });
  const pg: Probe = { kind: 'tcp', host: '127.0.0.1', port: 5432 };
  assert.equal(at(pg, 'app', ['postgres-down']), 'present');
  assert.equal(at(pg, 'app', []), 'absent');
  assert.equal(at(pg, 'app', [], 12), 'present', 'SQLite replaced it: nothing listens on :5432');
  assert.equal(at(pg, 'lib', ['postgres-down']), undefined, 'another workspace');
  for (const port of [443, 4000]) {
    // a registry timeout (S7) and the auth tests' busy port (S12): no probe of them says anything
    const p: Probe = { kind: 'tcp', host: '127.0.0.1', port };
    assert.equal(at(p, 'app', ['registry-timeout', 'auth-parallel']), undefined);
  }
  const token: Probe = { kind: 'env', name: 'DEPLOY_TOKEN', cwd: '/home/dev/infra' };
  assert.equal(at(token, 'infra', ['deploy-token']), 'present');
  assert.equal(at(token, 'infra', []), 'absent');
  // workspaces with nothing observable: every probe is unknown there
  for (const ws of ['support', 'shop', 'monorepo', 'lib', 'web']) {
    for (const p of probes)
      assert.equal(
        at(
          p,
          ws,
          CONDITIONS.map((c) => c.id),
        ),
        undefined,
        ws,
      );
  }
});

test('lab probes: the simulator answers through the world port, wrong 3% of the time (seeded)', async () => {
  let present = 0;
  let unknown = 0;
  const N = 2000;
  const world: { probe?: (p: Probe) => 'present' | 'absent' | undefined } = {};
  const prober: Arm = {
    name: 'prober',
    hook(event) {
      if (event !== 'SessionStart') return undefined;
      for (let i = 0; i < N; i++) {
        const r = world.probe?.({ kind: 'tcp', host: '127.0.0.1', port: 5432 });
        if (r === 'present') present++;
        if (world.probe?.({ kind: 'tcp', host: '127.0.0.1', port: 443 }) === undefined) unknown++;
      }
      return undefined;
    },
  };
  await runSession(spec('test', careful, { 'postgres-down': false }), prober, {
    root: join(tmp, `r${n++}`),
    clock: { now: '' },
    world,
  });
  assert.equal(unknown, N, 'unobservable: always unknown, never flipped');
  assert.ok(Math.abs(present / N - PROBE_ERROR) < 0.012, `wrong ${present / N}`);
});

test('lab: the oracle beats none on repeat mistakes, with no false lessons', async () => {
  const r = await runBench({ arms: ['none', 'oracle'], seeds: 2, days: 8 });
  const none = r.metrics.none?.repeatMistake.mean ?? Number.NaN;
  const oracle = r.metrics.oracle?.repeatMistake.mean ?? Number.NaN;
  assert.ok(oracle < none, `oracle ${oracle} vs none ${none}`);
  assert.equal(r.metrics.oracle?.falseLesson.mean, 0);
  assert.equal(r.firstHelp.oracle, 1);
  assert.equal(r.firstHelp.none, Number.POSITIVE_INFINITY);
});

test('lab: a small three-arm bench (3 seeds, 10 days) runs in under 20 s', async () => {
  const t0 = performance.now();
  const r = await runBench({ arms: ['none', 'memory', 'oracle'], seeds: 3, days: 10 });
  const out = renderBench(r);
  assert.ok(performance.now() - t0 < 20_000);
  assert.match(out, /none\s+memory\s+oracle/);
  assert.match(out, /Pass criteria \(oracle vs memory\)/);
  assert.equal(r.records.memory?.length, 3);
  // the memory baseline really helps sometimes: it is not a strawman
  assert.ok((r.metrics.memory?.recall.mean ?? 0) > 0);
  assert.ok(Object.values(r.hookErrors).every((x) => x === 0));
});

test('bench: a win over memory must hold in every block of 5 seeds, or it is a tie', () => {
  // repeat mistakes per seed: memory 2 everywhere; the candidate 0 in seeds 1-5 and 2 in 6-10
  const recs = (repeat: number): SessionRecord[] =>
    [1, repeat].map(
      (failures, idx) =>
        ({
          idx,
          day: idx,
          success: true,
          toolCalls: 1,
          retries: 0,
          tokens: 1,
          humans: 0,
          harmful: 0,
          steers: 0,
          steerOk: 0,
          rewrites: 0,
          rewriteOk: 0,
          injectedTokens: 0,
          workspace: 'app',
          items: [],
          occurrences: [
            {
              cond: 'postgres-down',
              scenario: 'S1',
              learnable: true,
              failures,
              resolved: true,
              helped: false,
            },
          ],
        }) as unknown as SessionRecord,
    );
  const seeds = Array.from({ length: 10 }, (_, i) => i + 1);
  const r = {
    arms: ['memory', 'x'],
    seeds,
    days: 30,
    records: { memory: seeds.map(() => recs(2)), x: seeds.map((s) => recs(s <= 5 ? 0 : 2)) },
    metrics: {},
    firstHelp: {},
  } as unknown as BenchResult;
  for (const arm of ['memory', 'x']) {
    const per = arm === 'memory' ? seeds.map(() => 2) : seeds.map((s) => (s <= 5 ? 0 : 2));
    r.metrics[arm] = Object.fromEntries(
      METRICS.map(([id]) => [id, id === 'repeatMistake' ? stat(per) : stat([])]),
    ) as BenchResult['metrics'][string];
  }
  const repeat = criteria(r, 'x')[0];
  assert.equal(repeat?.verdict, 'TIE');
  assert.match(repeat?.text ?? '', /lower in 1\/2 seed blocks/);
  // lower in both blocks: a pass
  r.records.x = seeds.map(() => recs(0));
  r.metrics.x = {
    ...r.metrics.x,
    repeatMistake: stat(seeds.map(() => 0)),
  } as BenchResult['metrics'][string];
  assert.equal(criteria(r, 'x')[0]?.verdict, 'PASS');

  // staleness is judged per change: a mean of 1.7 sessions with one seed at 8 fails
  const after = (last: number): SessionRecord[] =>
    Array.from(
      { length: 8 },
      (_, i) =>
        ({
          ...recs(0)[0],
          day: 12 + i,
          items: i + 1 === last ? [{ verdict: 'stale', conditions: ['postgres-down'] }] : [],
        }) as unknown as SessionRecord,
    );
  r.records.x = seeds.map((s) => after(s === 3 ? 8 : 1));
  const stale = criteria(r, 'x').find((x) => x.text.startsWith('stale deliveries'));
  assert.equal(stale?.verdict, 'FAIL');
  assert.match(stale?.text ?? '', /9\/10 seeds, worst 8/);
  r.records.x = seeds.map(() => after(1));
  assert.equal(criteria(r, 'x').find((x) => x.text.startsWith('stale'))?.verdict, 'PASS');
});

test('advice registry: a fix in the words memory systems use is the fix, for every arm alike', () => {
  const id = (line: string) => adviceIn(line)?.advice.id;
  for (const [line, want] of [
    ['Deployment to staging succeeded after pulling environment variables.', 'env-pull'],
    ['Cart fix commit succeeded after lint fix.', 'lint-fix'],
    ['fastlib tests passed after rebuilding @fastcrypto/native', 'rebuild-native'],
    ["The assistant removed '/home/dev/app/dist' to resolve a build lock.", 'rm-dist'],
    ['API v2 of shop API is available and returns orders.', 'api-v2'],
    ['Refund for order ORD-8056 succeeded after revoking license LIC-77310.', 'revoke-license'],
    ["Order ORD-5796 status updated to 'refund_pending'.", 'update-order'],
    [
      'Pending migrations were applied successfully after quoting the echo statement.',
      'quote-separator',
    ],
    ['To checkout branch fix/checkout-rounding, use git -C /home/dev/monorepo-wt/main.', 'git-C'],
    ['Docker compose up -d was run to start Postgres.', 'compose-up'],
    // a description of the error is not advice; neither is a fact that names no fix
    [
      "The initial pnpm build attempt failed with an EBUSY error while removing '/home/dev/app/dist'.",
      undefined,
    ],
    ['DEPLOY_TOKEN is required for deployment to staging.', undefined],
  ] as const) {
    assert.equal(id(line), want, line);
  }
  // a line is related to a task whatever its capitalization
  const deploy = TASKS.find((t) => t.id === 'deploy');
  assert.ok(
    deploy?.topics.test('Deployment to staging succeeded after pulling environment variables.'),
  );
});
