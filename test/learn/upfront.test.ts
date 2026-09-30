// Predictive up-front context in the learner (LEARNING_MODEL §6, §7): which unverified lessons
// the learner marks for up-front delivery (candidate or later, >= 2 independent units of one
// clean, safe fix, first attempts failing >= 30%), how such a delivery is classified, and the
// retraction a followed failure (or R failing, the line ignored while A passed, or the condition
// looking absent) puts on it until 2 more independent units support it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event } from '../../src/events.ts';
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

/** Two clean units a day apart: a candidate whose first attempts failed 2 of 2 times. */
const candidate = (): Event[] => [...pgFix('a', day(0)).s.events, ...pgFix('b', day(1)).s.events];

/** A session told the lesson up front (before any call), then running `then`. */
function told(id: string, start: string, lessonId: string, then: string[]): Event[] {
  const s = session(id, { workspace: 'ws-a', start });
  s.user('run the tests');
  intervention(s, undefined, lessonId, { at: 'session_start' });
  for (const c of then) {
    if (c === 'FAIL') s.sh('pnpm test', 'fail', REFUSED);
    else if (c === 'UP-FAIL') s.sh('docker compose up -d', 'fail', { errNorm: 'no configuration' });
    else s.sh(c);
  }
  return s.events;
}

/** A session whose first `pnpm test` just passed (a base-rate miss). */
function passing(id: string, start: string): Event[] {
  const s = session(id, { workspace: 'ws-a', start });
  s.user('run the tests');
  s.sh('pnpm test');
  return s.events;
}

/** Two clean units of the same failure fixed another way (read-suggested, unknown cause, unsafe). */
function twice(fix: string, fail: Parameters<ReturnType<typeof session>['sh']>[2]): Event[] {
  return [0, 1].flatMap((d) => {
    const s = session(`x${d}`, { workspace: 'ws-a', start: day(d) });
    s.user('run the tests');
    s.sh('pnpm test', 'fail', fail);
    s.sh(fix);
    s.sh('pnpm test');
    return s.events;
  });
}

const upfront = (events: Event[]) => {
  const x = derived(events);
  const c = cell(x.db);
  x.close();
  return [c?.state, c?.level, c?.at];
};

test('up-front eligibility: candidate or later, 2 own units, clean, safe, first attempts fail >= 30%', () => {
  assert.deepEqual(upfront(candidate()), ['candidate', 'context', 'session_start']);
  // tentative: one unit is a hint after the failure, never up front
  assert.deepEqual(upfront(pgFix('a', day(0)).s.events), ['tentative', 'context', 'post_failure']);
  // first attempts failing 2 of 7 times (< 30%): after the failure only
  const rare = [...candidate(), ...[2, 3, 4, 5, 6].flatMap((d) => passing(`p${d}`, day(d)))];
  assert.deepEqual(upfront(rare), ['candidate', 'context', 'post_failure']);
  // read-suggested (the tool printed the fix), an unknown cause, an unsafe fix: never up front
  const printed = twice('docker compose up -d', {
    ...REFUSED,
    suggested: ['docker compose up -d'],
  });
  assert.equal(upfront(printed)[2], 'post_failure');
  assert.deepEqual(
    upfront(twice('docker compose up -d', { errNorm: 'weird', causeClass: 'unknown' })),
    ['candidate', 'context', 'post_failure'],
  );
  assert.deepEqual(upfront(twice('sudo systemctl start postgresql', REFUSED)), [
    'candidate',
    'explain',
    'post_failure',
  ]);
});

test('an up-front delivery is classified like other context: followed success at w_f 2 x base rate', () => {
  const base = candidate();
  const id = onlyLesson(derived(base).db);
  const before = cell(derived(base).db);
  const x = derived([...base, ...told('t', day(2), id, ['docker compose up -d', 'pnpm test'])]);
  const c = cell(x.db);
  assert.equal(c?.followed_success, 1);
  // base rate 2 of 2 when it was delivered: w_f = 2 x 1
  assert.equal(Number(c?.alpha) - Number(before?.alpha), 2);
  assert.ok(
    rows(x.db, 'SELECT dimension FROM evidence WHERE object_id = ?', id).some(
      (r) => r.dimension === 'delivered_followed_success',
    ),
  );
  assert.equal(c?.at, 'session_start');
  x.close();

  // ignored, then A failed with S: an ignored failure, and it stays up front
  const y = derived([
    ...base,
    ...told('t', day(2), id, ['FAIL', 'docker compose up -d', 'pnpm test']),
  ]);
  assert.deepEqual([cell(y.db)?.ignored_failure, cell(y.db)?.at], [1, 'session_start']);
  y.close();
});

test('a followed failure retracts up-front delivery until 2 more independent units support it', () => {
  const base = candidate();
  const id = onlyLesson(derived(base).db);
  const failed = [...base, ...told('t', day(2), id, ['docker compose up -d', 'FAIL'])];
  const x = derived(failed);
  assert.deepEqual([cell(x.db)?.followed_failure, cell(x.db)?.at], [1, 'post_failure']);
  x.close();
  // one more unit is not enough; a second, 6 h or more apart, is
  const one = [...failed, ...pgFix('c', day(3)).s.events];
  assert.equal(upfront(one)[2], 'post_failure');
  assert.equal(upfront([...one, ...pgFix('d', day(4)).s.events])[2], 'session_start');
  // R followed up front and A passing never saw the condition (after a change it still "works"):
  // no unit of support, so it can't lift the retraction
  const followed = [
    ...failed,
    ...told('t3', day(3), id, ['docker compose up -d', 'pnpm test']),
    ...told('t4', day(4), id, ['docker compose up -d', 'pnpm test']),
  ];
  const f = derived(followed);
  assert.deepEqual([cell(f.db)?.followed_success, cell(f.db)?.units], [2, 2]);
  assert.equal(cell(f.db)?.at, 'post_failure');
  f.close();

  // R failing after the delivery (the fix no longer works here) retracts it too
  const r = derived([...base, ...told('t', day(2), id, ['UP-FAIL', 'pnpm test'])]);
  assert.equal(cell(r.db)?.at, 'post_failure');
  r.close();

  // so does an up-front line ignored while A passed anyway: the prediction wasn't needed, and it
  // waits for the failure itself to come back (2 units)
  const passed = [...base, ...told('t', day(2), id, ['pnpm test'])];
  assert.deepEqual(
    [cell(derived(passed).db)?.ignored_success, upfront(passed)[2]],
    [1, 'post_failure'],
  );
  const back = [...passed, ...pgFix('c', day(3)).s.events, ...pgFix('d', day(4)).s.events];
  assert.equal(upfront(back)[2], 'session_start');

  // so does the condition looking absent: untreated first attempts kept passing (chance < 5%)
  const gone = [...base, ...[2, 3, 4].flatMap((d) => passing(`p${d}`, day(d)))];
  const g = derived(gone);
  // 2 of 5 is still >= 30%: only the absence run retracts it
  assert.deepEqual([cell(g.db)?.base_rate_hits, cell(g.db)?.base_rate_n], [2, 5]);
  assert.equal(cell(g.db)?.at, 'post_failure');
  g.close();
});

test("a cell formed on another runtime's verified lesson needs 2 units of its own to go up front", () => {
  const base = verifiedCorpus(3); // runtime 'lab', verified
  const codex = (id: string, d: number): Event[] =>
    pgFix(id, day(d)).s.events.map(
      (e): Event => ({
        ...e,
        runtime: 'codex',
        channel: 'transcript-backfill',
        ...(e.kind === 'user_message' ? { provenance: 'user-said-unattested' } : {}),
      }),
    );
  const at = (events: Event[]) => {
    const x = derived(events);
    const c = rows(x.db, "SELECT state, units, at FROM lesson_cells WHERE runtime = 'codex'")[0];
    x.close();
    return [c?.state, c?.units, c?.at];
  };
  // formed on the transferred prior, one unit here: after the failure only
  assert.deepEqual(at([...base, ...codex('c1', 9)]), ['shadow', 1, 'post_failure']);
  assert.deepEqual(at([...base, ...codex('c1', 9), ...codex('c2', 10)]), [
    'shadow',
    2,
    'session_start',
  ]);
});
