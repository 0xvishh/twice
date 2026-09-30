// The Twice arm: decide() through the real pipeline. Simulated sessions write Claude Code
// transcripts, the arm ingests them at Stop through the real adapter, ledger and derivation, and
// the next session gets decisions from what was learned. Plus the `twice bench` / `twice why` CLI.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { type ArmContext, twiceArm } from '../../src/lab/arms.ts';
import { runBench } from '../../src/lab/bench.ts';
import { projectDir, runSession, sessionIdOf } from '../../src/lab/sim.ts';
import {
  AGENTS,
  type Agent,
  COMPLIANCE,
  detailsFor,
  promptFor,
  type SessionSpec,
  TASKS,
} from '../../src/lab/world.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-arm-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** A careful agent: never retries blind or probes, always picks the cheapest right fix. */
const careful: Agent = {
  ...(AGENTS[0] as Agent),
  skill: 1,
  blindRetryRate: 0,
  probeHabit: 0,
  humanAfter: 9,
  gullible: 0,
};

function spec(idx: number, day: number, force: Record<string, boolean>, teach?: string) {
  const task = TASKS.find((x) => x.id === (teach ? 'auth' : 'test'));
  assert.ok(task);
  const details = detailsFor(1, idx);
  const s: SessionSpec = {
    seed: 1,
    idx,
    day,
    minute: 600,
    agent: careful,
    task,
    details,
    prompt: promptFor(task, details, 0),
    force,
    ...(teach ? { teach } : {}),
  };
  return s;
}

test('arm: a session teaches, the next session gets a post-failure hint through the real pipeline', async () => {
  const dir = join(tmp, 'e2e');
  const ctx: ArmContext = { seed: 1, dir, projectsRoot: join(dir, 'projects'), clock: { now: '' } };
  const arm = twiceArm(ctx);
  const env = {
    root: ctx.projectsRoot,
    follow: { ...COMPLIANCE.equal, post: 1 },
    clock: ctx.clock,
  };
  const pg = { 'postgres-down': true, 'registry-timeout': false };

  const first = await runSession(spec(0, 1, pg), arm, env);
  assert.equal(first.hookErrors, 0);
  assert.equal(first.occurrences[0]?.failures, 1);
  assert.equal(first.items.length, 0, 'nothing known yet');

  const second = await runSession(spec(1, 2, pg), arm, env);
  assert.equal(second.hookErrors, 0);
  // one clean unit: said on the prompt that predicts `pnpm test` (ignored in this roll), then the
  // hint after the failure
  assert.deepEqual(
    second.items.map((i) => [i.timing, i.advice, i.verdict]),
    [
      ['prompt', 'compose-up', 'correct'],
      ['post_failure', 'compose-up', 'correct'],
    ],
  );
  const file = join(
    ctx.projectsRoot,
    projectDir(TASKS[0]?.cwd ?? ''),
    `${sessionIdOf(1, 1)}.jsonl`,
  );
  const hint = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.includes('hook_additional_context'))
    .map((l) => JSON.parse(l).attachment.content[0]);
  assert.equal(hint.length, 2);
  assert.match(
    hint[0],
    /^\[twice:l-[0-9a-f]{16}\] In this repo, `pnpm test` failed with service-unavailable \(:5432 postgresql\) in 1 of the last 1 sessions that ran it; `docker compose up -d` fixed it in 1 session \(not yet verified\)\. If this task runs `pnpm test`, run `docker compose up -d` first\.$/,
  );
  assert.match(
    hint[1],
    /^\[twice:l-[0-9a-f]{16}\] Seen here, not yet verified: `pnpm test` fails with service-unavailable \(:5432 postgresql\)\. Resolved in 1 session by: `docker compose up -d`\. Then retry `pnpm test`\.$/,
  );

  // Twice never learns from itself: the hinted chain is excluded, the hint is on the ledger.
  const db = new DatabaseSync(join(dir, 'twice.db'));
  const rows = db
    .prepare(
      `SELECT i.resolution_kind AS kind, v.at, v.compliance, v.outcome FROM interventions v
       JOIN incidents i ON i.fail_event_id = 'claude-code:' || v.session_id || ':call:' || v.ref_call_id`,
    )
    .all();
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [{ kind: 'excluded', at: 'post_failure', compliance: 'followed', outcome: 'success' }],
  );

  // Taught on the live prompt hook: an active user policy sourced from the attested event, and it
  // opens the next session's brief.
  const taught = await runSession(
    spec(2, 3, {}, 'From now on, always run the auth tests with `--runInBand`.'),
    arm,
    env,
  );
  assert.equal(taught.hookErrors, 0);
  const policies = db.prepare('SELECT id, source_event_id, state, authority FROM policies').all();
  assert.equal(policies.length, 1);
  assert.match(String(policies[0]?.source_event_id), /^hook:/);
  assert.deepEqual([policies[0]?.state, policies[0]?.authority], ['active', 'user']);
  const next = await runSession(
    spec(3, 4, { 'postgres-down': false, 'registry-timeout': false }),
    arm,
    env,
  );
  assert.deepEqual(
    next.items.map((i) => [i.timing, i.advice]),
    [['session_start', 'run-in-band']],
  );
  // one episode per prompt: the hook's attested copy doesn't open a second one (a session-start
  // delivery opens its own episode with no intent before the prompt)
  const episodes = db
    .prepare("SELECT count(*) AS n FROM episodes WHERE session_id = ? AND intent != ''")
    .get(sessionIdOf(1, 2));
  assert.equal(episodes?.n, 1);
  db.close();
});

test("arm: real cross-runtime transfer: a codex agent's first occurrence is told on the prompt and denied up front when the probe confirms", async () => {
  const dir = join(tmp, 'xfer');
  const bo: Agent = { ...careful, id: 'bo', runtime: 'codex', model: 'm3' };
  const runtimes = new Map<string, 'claude-code' | 'codex'>([
    [sessionIdOf(1, 0), 'claude-code'],
    [sessionIdOf(1, 1), 'codex'],
  ]);
  const world = {};
  const ctx: ArmContext = {
    seed: 1,
    dir,
    projectsRoot: join(dir, 'projects'),
    clock: { now: '' },
    runtimeOf: (sid) => runtimes.get(sid) ?? 'claude-code',
    world,
  };
  const arm = twiceArm(ctx);
  const env = { root: ctx.projectsRoot, follow: COMPLIANCE.equal, clock: ctx.clock, world };
  const pg = { 'postgres-down': true, 'registry-timeout': false };
  // ada (claude-code) meets S1 and fixes it: one clean incident, a tentative lesson
  const first = await runSession(spec(0, 1, pg), arm, env);
  assert.equal(first.occurrences[0]?.failures, 1);
  // bo (codex, its hooks and its log on the codex runtime) meets it the next day
  const second = await runSession({ ...spec(1, 2, pg), agent: bo }, arm, env);
  assert.equal(second.hookErrors, 0);
  assert.equal(second.occurrences[0]?.failures, 0, 'denied before it could fail');
  // the prompt line (the probe saw Postgres down) was ignored; the deny was followed
  assert.deepEqual(
    second.items.map((i) => [i.timing, i.advice, i.verdict]),
    [
      ['prompt', 'compose-up', 'correct'],
      ['steer', 'compose-up', 'correct'],
    ],
  );
  assert.deepEqual([second.attemptDenies, second.falseDenies], [1, 0]);
  const db = new DatabaseSync(join(dir, 'twice.db'));
  const v = db
    .prepare("SELECT level, probe, compliance, outcome FROM interventions WHERE mode = 'live'")
    .all();
  assert.deepEqual(
    v.map((r) => ({ ...r })),
    [
      // A was next attempted under the deny (censored): no outcome to credit the line with
      { level: 'context', probe: 'present', compliance: 'ignored', outcome: 'unknown' },
      { level: 'validate', probe: 'present', compliance: 'followed', outcome: 'success' },
    ],
  );
  const runtimesSeen = db.prepare('SELECT DISTINCT runtime FROM events ORDER BY runtime').all();
  assert.deepEqual(
    runtimesSeen.map((r) => r.runtime),
    ['claude-code', 'codex'],
  );
  db.close();
});

test('arm: a short bench runs the real pipeline deterministically, fails open never, harms nothing', async () => {
  const run = (d: string) =>
    runBench({ arms: ['none', 'twice'], seeds: [3], days: 10, dir: join(tmp, d) });
  const a = await run('b1');
  const b = await run('b2');
  assert.equal(a.hookErrors.twice, 0);
  assert.equal(JSON.stringify(a.metrics), JSON.stringify(b.metrics));
  const recs = a.records.twice?.[0] ?? [];
  assert.equal(recs.length, 90);
  assert.equal(
    recs.reduce((n, r) => n + r.harmful, 0),
    0,
  );
  const items = recs.flatMap((r) => r.items);
  assert.ok(items.some((i) => i.timing === 'post_failure' && i.verdict === 'correct'));
  assert.ok(items.every((i) => !i.harmful));
  // Twice never learns from itself, over the whole run: every chain its hints touched is excluded.
  const db = new DatabaseSync(join(tmp, 'b1', 'arm1', 'seed-3', 'twice.db'));
  const kinds = db
    .prepare(
      `SELECT DISTINCT i.resolution_kind AS k FROM interventions v
       JOIN incidents i ON i.fail_event_id = 'claude-code:' || v.session_id || ':call:' || v.ref_call_id
       WHERE v.at = 'post_failure' AND v.mode = 'live'`,
    )
    .all()
    .map((r) => r.k);
  assert.deepEqual(kinds, ['excluded']);
  db.close();
});

test('cli: twice bench --json and twice why', () => {
  const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
  const bench = spawnSync(
    process.execPath,
    [cli, 'bench', '--seeds', '1', '--days', '3', '--compliance', 'realistic', '--json'],
    { encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(bench.status, 0, bench.stderr);
  const out = JSON.parse(bench.stdout);
  assert.deepEqual(out.arms, ['none', 'memory', 'twice']);
  assert.equal(out.compliance, 'realistic');
  assert.equal(out.records, undefined);
  assert.ok(out.metrics.twice.tokens.mean > 0);
  const bad = spawnSync(process.execPath, [cli, 'bench', '--compliance', 'lax'], {
    encoding: 'utf8',
  });
  assert.equal(bad.status, 1);

  // why: the glass box over the e2e arm's ledger
  const home = join(tmp, 'e2e');
  const db = new DatabaseSync(join(home, 'twice.db'));
  const id = String(db.prepare('SELECT id FROM lessons ORDER BY id LIMIT 1').get()?.id);
  const pid = String(db.prepare('SELECT id FROM policies LIMIT 1').get()?.id);
  db.close();
  const why = (x: string, ...flags: string[]) =>
    spawnSync(process.execPath, [cli, 'why', x, ...flags], {
      encoding: 'utf8',
      env: { ...process.env, TWICE_HOME: home },
    });
  const text = why(id);
  assert.equal(text.status, 0, text.stderr);
  for (const section of [
    `lesson ${id} (safe`,
    'cells (workspace · runtime)',
    'held-out a/b/c/d',
    'belief',
    'base rate',
    'incidents (fail -> R -> success',
    'deliveries (at · level · mode',
    'post_failure · context · live -> followed, success',
    'evidence',
    'history',
    'relations: none',
    'would invalidate it',
  ]) {
    assert.ok(text.stdout.includes(section), `${section}\n${text.stdout}`);
  }
  assert.match(why(pid).stdout, /^policy p-[0-9a-f]{16}: "From now on, always run the auth tests/);
  assert.equal(JSON.parse(why(id, '--json').stdout).kind, 'lesson');
  const none = why('l-nope');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no lesson, policy or fact with id l-nope/);
});
