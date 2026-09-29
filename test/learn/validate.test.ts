// Probe-gated validate deliveries in the learner (LEARNING_MODEL §4, §5, §7): compliance and
// evidence of a pre-action deny whose probe saw the condition, the base rate it observes, the
// untreated sessions a probe-absent check leaves, and the capped prior a transfer forms.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event } from '../../src/events.ts';
import { decide } from '../../src/intervene/index.ts';
import { transferredPrior } from '../../src/learn/gate.ts';
import { session } from '../experience/build.ts';
import {
  cell,
  day,
  derived,
  intervention,
  onlyLesson,
  pgFix,
  REFUSED,
  rows,
  verifiedCorpus,
} from './build.ts';

/** A session whose first `pnpm test` a validate deny censored (probe present), then `then`. */
function validated(
  id: string,
  start: string,
  lessonId: string,
  then: string[],
  o: { ws?: string } = {},
): Event[] {
  const s = session(id, { workspace: o.ws ?? 'ws-a', start });
  s.user('run the tests');
  const denied = s.sh('pnpm test', 'fail', {
    resultText: `[twice:${lessonId}] Nothing is listening on :5432 right now (probe: TCP connect to 127.0.0.1:5432). Run \`docker compose up -d\` first, then \`pnpm test\`.`,
  });
  intervention(s, denied, lessonId, { level: 'validate', at: 'pre_action', probe: 'present' });
  for (const c of then) {
    if (c === 'FAIL') s.sh('pnpm test', 'fail', REFUSED);
    else if (c === 'UP-FAIL') s.sh('docker compose up -d', 'fail', { errNorm: 'no configuration' });
    else s.sh(c);
  }
  return s.events;
}

const dims = (db: Parameters<typeof rows>[0], id: string) =>
  rows(db, 'SELECT dimension FROM evidence WHERE object_id = ? ORDER BY lts, dimension', id).map(
    (r) => String(r.dimension),
  );

test('validate followed (R ran, then A ok): followed success at w_f 2; the probe is a base-rate hit', () => {
  const first = pgFix('a', day(0)).s.events; // tentative: base rate 1 of 1
  const id = onlyLesson(derived(first).db);
  const plain = cell(derived(first).db);
  const x = derived([
    ...first,
    ...validated('v', day(1), id, ['docker compose up -d', 'pnpm test']),
  ]);
  const c = cell(x.db);
  assert.equal(c?.followed_success, 1);
  assert.equal(Number(c?.alpha) - Number(plain?.alpha), 2, 'w_f 2: the probe saw the condition');
  assert.deepEqual([c?.base_rate_hits, c?.base_rate_n], [2, 2], 'censored first A: the probe hit');
  assert.ok(dims(x.db, id).includes('delivered_followed_success'));
  // no incident from Twice's own deny (its chain is censored); the followed success supports it,
  // as a followed post-failure hint does
  assert.equal(rows(x.db, "SELECT * FROM incidents WHERE resolution_kind != 'excluded'").length, 1);
  x.close();
});

test('validate ignored and A worked: a false alarm, no evidence about R, a base-rate miss', () => {
  const first = pgFix('a', day(0)).s.events;
  const id = onlyLesson(derived(first).db);
  for (const then of [['pnpm test'], ['UP-FAIL', 'pnpm test']]) {
    const x = derived([...first, ...validated('v', day(1), id, then)]);
    const c = cell(x.db);
    const d = dims(x.db, id);
    assert.ok(d.includes('probe_false_alarm'), then.join(' '));
    assert.ok(!d.some((e) => e.startsWith('delivered_')), then.join(' '));
    assert.deepEqual([c?.ignored_success, c?.followed_success, c?.followed_failure], [0, 0, 0]);
    assert.deepEqual([c?.base_rate_hits, c?.base_rate_n], [1, 2], 'A untreated passed: a miss');
    assert.equal(c?.state, 'tentative', 'no verdict on R');
    x.close();
  }
});

test('validate ignored and A failed: the probe was right (ignored failure, a base-rate hit)', () => {
  const base = verifiedCorpus(3);
  const id = onlyLesson(derived(base).db);
  const x = derived([...base, ...validated('v', day(9), id, ['FAIL', 'docker compose up -d'])]);
  const c = cell(x.db);
  assert.equal(c?.ignored_failure, 1);
  assert.ok(dims(x.db, id).includes('delivered_ignored_failure'));
  x.close();
});

test('R failing after a validate deny revalidates a firm lesson; decide() then pauses validation', () => {
  const ws = '/nonexistent/twice-validate';
  const base = verifiedCorpus(3, ws);
  const id = onlyLesson(derived(base).db);
  const x = derived([...base, ...validated('v', day(12), id, ['UP-FAIL', 'pnpm test'], { ws })]);
  assert.equal(cell(x.db, ws)?.state, 'revalidating');
  const pre = {
    session_id: 's-next',
    transcript_path: '/dev/null',
    cwd: ws,
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'pnpm test' },
    tool_use_id: 'toolu_1',
  };
  let probed = 0;
  const out = decide(x.db, pre, {
    now: day(13),
    probe: () => {
      probed++;
      return 'present';
    },
  });
  assert.deepEqual([out.output, probed], [undefined, 0], 'the last word here was a false alarm');
  x.close();
});

test('a false alarm in a transferred cell with no state of its own is still kept', () => {
  const first = pgFix('a', day(0)).s.events; // tentative in 'lab': no verified source, no transfer
  const id = onlyLesson(derived(first).db);
  const codex = validated('b', day(1), id, ['pnpm test']).map(
    (e): Event => ({
      ...e,
      runtime: 'codex',
      channel: e.kind === 'intervention' ? 'hook-tool' : 'transcript-backfill',
      ...(e.kind === 'user_message' ? { provenance: 'user-said-unattested' } : {}),
    }),
  );
  const x = derived([...first, ...codex]);
  assert.deepEqual(
    rows(x.db, 'SELECT runtime FROM lesson_cells').map((r) => r.runtime),
    ['lab'],
    'no codex cell',
  );
  const fa = rows(x.db, "SELECT cell_key FROM evidence WHERE dimension = 'probe_false_alarm'");
  assert.deepEqual(
    fa.map((r) => JSON.parse(String(r.cell_key))[1]),
    ['codex'],
  );
  x.close();
});

test('probe-absent: nothing delivered, so the session stays untreated evidence', () => {
  const first = pgFix('a', day(0)).s.events;
  const id = onlyLesson(derived(first).db);
  const chain = (mode: string) => {
    const s = session('p', { workspace: 'ws-a', start: day(1) });
    s.user('run the tests');
    const a = s.sh('pnpm test', 'fail', REFUSED); // the probe was wrong: the condition was there
    intervention(s, a, id, { level: 'validate', at: 'pre_action', mode, probe: 'absent' });
    s.sh('docker compose up -d');
    s.sh('pnpm test');
    return derived([...first, ...s.events]);
  };
  const quiet = chain('probe-absent');
  assert.equal(cell(quiet.db)?.units, 2, 'its own fix is a clean incident: independent support');
  assert.equal(cell(quiet.db)?.state, 'candidate');
  const kinds = rows(quiet.db, 'SELECT mode FROM interventions').map((r) => r.mode);
  assert.deepEqual(kinds, ['probe-absent']);
  quiet.close();
  const live = chain('live');
  assert.equal(cell(live.db)?.units, 1, 'a live delivery treated the chain: not evidence');
  live.close();
});

test("transfer: another runtime's validate forms its own cell with a capped prior", () => {
  const base = verifiedCorpus(3); // runtime 'lab', verified
  const id = onlyLesson(derived(base).db);
  const src = cell(derived(base).db);
  // as the codex adapter and its hooks would write them
  const codex = validated('b', day(9), id, ['docker compose up -d', 'pnpm test']).map(
    (e): Event => ({
      ...e,
      runtime: 'codex',
      channel: e.kind === 'intervention' ? 'hook-tool' : 'transcript-backfill',
      ...(e.kind === 'user_message' ? { provenance: 'user-said-unattested' } : {}),
    }),
  );
  const x = derived([...base, ...codex]);
  const cells = rows(x.db, 'SELECT * FROM lesson_cells ORDER BY runtime');
  const b = cells.find((r) => r.runtime === 'codex');
  assert.ok(b, 'a codex cell');
  const [a0] = transferredPrior(Number(src?.alpha));
  assert.ok(a0 <= 3, 'capped at (3, 1)');
  assert.equal(b.state, 'shadow');
  assert.equal(Number(b.alpha), a0 + 2, 'capped prior + its own followed success (w_f 2)');
  assert.equal(b.beta, 1);
  const reasons = rows(x.db, "SELECT reason FROM changes WHERE cell_key LIKE '%codex%'");
  assert.equal(reasons[0]?.reason, 'transferred prior from a verified cell');
  assert.ok(dims(x.db, id).includes('cross_agent'));
  x.close();
});
