// Hook latency end to end, as Claude Code runs it: the installed command (a shell, node, the built
// dist/hook.mjs, no TypeScript at runtime) spawned 30 times per event on a ledger with ~5k
// knowledge objects. Budgets (docs/ARCHITECTURE.md): PreToolUse p95 <= 120 ms, other events
// <= 300 ms, Stop <= 1 s for a 2k-line session tail. The asserts are generous (tests run in
// parallel on shared CPUs); the diagnostics carry the real numbers.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeSnapshot } from '../../src/hook.ts';
import { commandFor } from '../../src/install.ts';
import { LEARN_SCHEMA } from '../../src/learn/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { transcript } from '../transcript.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-latency-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RUNS = 30;
/** Budget x slack: a loaded CI box must not fail the suite; the diagnostic is the measurement. */
const SLACK = 3;
const BUDGET: Record<string, number> = {
  SessionStart: 300,
  UserPromptSubmit: 300,
  PreToolUse: 120,
  'PreToolUse (a lesson here names it: decide)': 120,
  PostToolUse: 300,
  PostToolUseFailure: 300,
  Stop: 1000,
};

/** ~5k objects: 2,500 lessons with cells over 50 workspaces, 1,500 policies, 1,000 facts. */
function seed(db: string, ws: string): void {
  const l = openLedger(db);
  const d = l.db;
  d.exec(LEARN_SCHEMA);
  const steps = JSON.stringify([
    { eventId: 'e-fix', actionKey: 'shell:docker compose', cmdNorm: 'docker compose up -d' },
  ]);
  const lesson = d.prepare(
    `INSERT INTO lessons (id, key_ver, tool_class, action_key, cause_class, cause_detail,
     resolution_kind, resolution_key, resolution_steps, safety, text)
     VALUES (?, 1, 'shell', ?, 'service-unavailable', ?, 'prerequisite', 'docker compose up -d', ?, 'safe', ?)`,
  );
  const cell = d.prepare(
    `INSERT INTO lesson_cells (lesson_id, workspace, runtime, state, level, at, approved, a, b, c, d,
     heldout_a, heldout_b, heldout_c, heldout_d, alpha, beta, base_rate_hits, base_rate_n,
     followed_success, followed_failure, ignored_success, ignored_failure, units, formed_lts,
     state_since_lts, last_evidence_lts, evidence_cutoff_lts)
     VALUES (?, ?, 'claude-code', ?, 'context', 'post_failure', 0, 3, 0, 0, 2, 3, 0, 0, 2, 5, 1, ?,
     20, 1, 0, 0, 0, 3, ?, ?, ?, NULL)`,
  );
  const fts = d.prepare('INSERT INTO fts (text, kind, object_id) VALUES (?, ?, ?)');
  const workspaces = Array.from({ length: 50 }, (_, i) => (i === 0 ? ws : `/ws/${i}`));
  const states = ['tentative', 'candidate', 'shadow', 'verified', 'active'];
  const recent = new Date(Date.now() - 86_400_000).toISOString();
  d.exec('BEGIN');
  for (let i = 0; i < 2500; i++) {
    const text = `\`cmd${i % 300} run\` fails with service-unavailable: run docker compose up first ${i}`;
    lesson.run(`l-${i}`, `shell:cmd${i % 300} run`, `:${59000 + (i % 40)}`, steps, text);
    cell.run(
      `l-${i}`,
      workspaces[i % 50] ?? ws,
      states[i % 5] ?? 'verified',
      i % 20,
      recent,
      recent,
      recent,
    );
    fts.run(text, 'lesson', `l-${i}`);
  }
  for (let i = 0; i < 1500; i++) {
    const text = `always run task ${i} with flag number ${i % 97} in this workspace`;
    d.prepare(
      `INSERT INTO policies (id, workspace, subject_key, polarity, text, level, at, authority,
       verification, source_event_id, state, state_since_lts) VALUES (?, ?, '', 'do', ?, 'context',
       'session_start', 'user', 'unverified', ?, 'active', ?)`,
    ).run(`p-${i}`, workspaces[i % 50] ?? ws, text, `ev-${i}`, recent);
    fts.run(text, 'policy', `p-${i}`);
  }
  for (let i = 0; i < 1000; i++) {
    d.prepare(
      `INSERT INTO facts (id, kind, workspace, subject_key, subject_text, value, authority,
       source_event_id, valid_from_lts, valid_to_lts, superseded_by, state)
       VALUES (?, 'fact', ?, ?, ?, ?, 'user', ?, ?, NULL, NULL, 'active')`,
    ).run(
      `f-${i}`,
      workspaces[i % 50] ?? ws,
      `service ${i}`,
      `service ${i}`,
      `port ${i}`,
      `ev-f${i}`,
      recent,
    );
    fts.run(`service ${i} port ${i}`, 'fact', `f-${i}`);
  }
  d.exec('COMMIT');
  writeSnapshot(d, dirname(db));
  l.close();
}

const pct = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.ceil(p * xs.length) - 1] ?? 0;

test('latency: the installed hook command, 30 spawns per event, on a 5k-object ledger', async (t) => {
  // The build, as `pnpm build` makes it, into a scratch dist/.
  const dist = join(tmp, 'dist');
  execFileSync(join(ROOT, 'node_modules', '.bin', 'tsc'), [
    '-p',
    join(ROOT, 'tsconfig.build.json'),
    '--outDir',
    dist,
  ]);
  copyFileSync(join(dist, 'hook.js'), join(dist, 'hook.mjs'));
  const hook = join(dist, 'hook.mjs');
  const home = join(tmp, 'home');
  const ws = join(tmp, 'app');
  mkdirSync(ws, { recursive: true });
  seed(join(home, 'twice.db'), ws);
  const claude = join(tmp, 'claude');
  const proj = join(claude, 'projects', '-app');
  mkdirSync(proj, { recursive: true });
  const env = { ...process.env, TWICE_HOME: home, CLAUDE_CONFIG_DIR: claude };

  // No TypeScript at runtime: the bundle runs with type stripping off.
  const bare = spawnSync(
    process.execPath,
    [
      '--no-experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
      hook,
      'hook',
      'PostToolUse',
    ],
    {
      input: '{}',
      env,
      encoding: 'utf8',
    },
  );
  assert.deepEqual([bare.status, bare.stderr], [0, '']);

  const err = 'Exit code 1\nError: connect ECONNREFUSED 127.0.0.1:59003';
  const base = (i: number) => ({
    session_id: `lat-${i}`,
    cwd: ws,
    transcript_path: join(proj, `lat-${i}.jsonl`),
  });
  const inputs: Record<string, (i: number) => object> = {
    SessionStart: (i) => ({ ...base(i), source: 'startup' }),
    UserPromptSubmit: (i) => ({
      ...base(i),
      prompt: `please run task ${i} with flag number 3 and check service 12`,
    }),
    // The common case: no lesson in this workspace is about the call (the snapshot answers).
    PreToolUse: (i) => ({
      ...base(i),
      tool_name: 'Bash',
      tool_input: { command: 'ls -la src' },
      tool_use_id: `t${i}`,
    }),
    // A lesson here is about `cmd50 run`: the full path, with a real TCP probe.
    'PreToolUse (a lesson here names it: decide)': (i) => ({
      ...base(i),
      tool_name: 'Bash',
      tool_input: { command: 'cmd50 run --fast' },
      tool_use_id: `t${i}`,
    }),
    PostToolUse: (i) => ({
      ...base(i),
      tool_name: 'Bash',
      tool_input: { command: 'cmd3 run' },
      tool_use_id: `t${i}`,
      tool_response: { stdout: 'ok' },
    }),
    PostToolUseFailure: (i) => ({
      ...base(i),
      tool_name: 'Bash',
      tool_input: { command: 'cmd3 run' },
      tool_use_id: `t${i}`,
      error: err,
      is_interrupt: false,
    }),
  };
  // Stop: each run ingests a fresh 2k-line session (667 tool calls) and derives.
  const steps = Array.from({ length: 667 }, (_, k) =>
    k % 10 === 3
      ? { bash: `cmd${k % 7} run`, fails: 'Error: connect ECONNREFUSED 127.0.0.1:59003' }
      : { bash: `cmd${k % 7} run` },
  );
  for (let i = 0; i < RUNS; i++)
    writeFileSync(join(proj, `lat-${i}.jsonl`), `${transcript(`lat-${i}`, steps, { cwd: ws })}\n`);
  inputs.Stop = (i) => ({ ...base(i), stop_hook_active: false });

  const lines: string[] = [];
  for (const [label, make] of Object.entries(inputs)) {
    const event = label.split(' ')[0] ?? label;
    const times: number[] = [];
    let said = 0;
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      const r = spawnSync(commandFor(event, hook), {
        shell: true,
        input: JSON.stringify({ hook_event_name: event, ...make(i) }),
        env,
        encoding: 'utf8',
      });
      times.push(performance.now() - t0);
      assert.deepEqual([r.status, r.stderr], [0, ''], event);
      if (r.stdout) said++;
    }
    const [p50, p95] = [pct(times, 0.5), pct(times, 0.95)];
    lines.push(
      `${label}: p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms (budget ${BUDGET[label]} ms; ${said}/${RUNS} with output)`,
    );
    assert.ok(p95 <= (BUDGET[label] ?? 0) * SLACK, `${label} p95 ${p95.toFixed(0)} ms`);
  }

  // A long session: 4,000 tool calls (~26 MB) on this ledger. The Stop hook only ingests the new
  // tail (the backlog first, 4 MB per Stop) and hands derivation to a detached process, whose cost
  // grows with the session and the ledger: measured too, run in the foreground.
  const big = join(proj, 'big-1.jsonl');
  const many = Array.from({ length: 4000 }, (_, k) =>
    k % 10 === 3
      ? { bash: `cmd${k % 7} run`, fails: 'Error: connect ECONNREFUSED 127.0.0.1:59003' }
      : { bash: `cmd${k % 7} run --n ${k}` },
  );
  writeFileSync(big, `${transcript('big-1', [{ user: 'go' }, ...many], { cwd: ws })}\n`);
  const stop = () => {
    const t0 = performance.now();
    const r = spawnSync(commandFor('Stop', hook), {
      shell: true,
      input: JSON.stringify({ session_id: 'big-1', cwd: ws, transcript_path: big }),
      env,
      encoding: 'utf8',
    });
    assert.deepEqual([r.status, r.stderr], [0, ''], 'Stop');
    return performance.now() - t0;
  };
  for (let i = 0; i <= statSync(big).size / (4 << 20) + 1; i++) stop();
  const turns: number[] = [];
  for (let i = 0; i < 5; i++) {
    const more = transcript('big-1', [{ bash: `ls ${i}` }], { cwd: ws });
    appendFileSync(big, `${more.replaceAll('2026-09-01T', '2026-09-02T')}\n`);
    turns.push(stop());
  }
  const more = transcript('big-1', [{ bash: 'ls last' }], { cwd: ws });
  appendFileSync(big, `${more.replaceAll('2026-09-01T', '2026-09-03T')}\n`);
  stop();
  const t0 = performance.now();
  const derive = spawnSync(process.execPath, [hook, 'derive', join(home, 'twice.db')], { env });
  const derived = performance.now() - t0;
  assert.equal(derive.status, 0);
  lines.push(
    `Stop, 4,000-call session, one more call: p50 ${pct(turns, 0.5).toFixed(0)} ms, max ${Math.max(...turns).toFixed(0)} ms (budget 1000 ms); its detached derivation ${derived.toFixed(0)} ms`,
  );
  assert.ok(Math.max(...turns) <= 1000 * SLACK, `long-session Stop ${Math.max(...turns)} ms`);
  for (const l of lines) t.diagnostic(l);
  // The runs did real work: hints and briefs went out, and every Stop tail landed. A Stop that met
  // another derivation's lock hands its tail to its detached derivation, which lands it shortly
  // after (it may wait 10 s for the lock): wait for that, bounded.
  const landed = () => {
    const l = openLedger(join(home, 'twice.db'));
    const n = Number(
      l.db
        .prepare(
          "SELECT count(DISTINCT session_id) AS n FROM events WHERE channel = 'transcript-backfill'",
        )
        .get()?.n,
    );
    l.close();
    return n;
  };
  let sessions = landed();
  for (let i = 0; i < 120 && sessions < RUNS + 1; i++) {
    await new Promise((done) => setTimeout(done, 100));
    sessions = landed();
  }
  assert.equal(sessions, RUNS + 1);
});
