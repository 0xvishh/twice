// Learned checks (LEARNING_MODEL §7): the read-only call whose output, before any fix, told the
// sessions where the call failed with S from those where it passed untreated.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksOf, fieldsOf } from '../../src/learn/checks.ts';
import type { ActionRow, Lesson } from '../../src/learn/lessons.ts';

let n = 0;
const row = (
  sid: string,
  key: string,
  outcome: string,
  detail: string | null = null,
): ActionRow => ({
  eventId: `e${++n}`,
  sessionId: sid,
  stream: 'main',
  episodeId: `ep-${sid}`,
  ord: n,
  lts: `2026-09-01T10:00:${String(n % 60).padStart(2, '0')}.000Z`,
  workspace: '/srv/crm',
  runtime: 'mcp',
  toolClass: 'mcp',
  actionKey: key,
  cmdNorm: key,
  outcome,
  causeClass: outcome === 'fail' ? 'conflict' : null,
  causeDetail: detail,
  unitId: sid,
  censored: false,
});

const REFUND = 'mcp:crm/refund';
const STATUS = 'mcp:crm/get_account_status';
const REVOKE = 'mcp:crm/revoke_license';
const lesson = (detail: string | null) => ({
  l: { id: 'l-lic', actionKey: REFUND, causeDetail: detail } as Lesson,
  failS: (x: ActionRow) =>
    x.actionKey === REFUND && x.outcome === 'fail' && x.causeDetail === detail,
  isR: (x: ActionRow) => x.actionKey === REVOKE && x.outcome === 'ok',
});

type Call = { row: ActionRow; input: Record<string, unknown> | null; output: string | null };
const status = (license: string, hold = false) =>
  JSON.stringify({ account: `acct_${n}`, status: 'active', license, hold });

/** A session: refund fails with the license conflict, the agent reads status, revokes, refunds. */
function failing(sid: string, detail: string | null, license = 'active'): Call[] {
  return [
    { row: row(sid, REFUND, 'fail', detail), input: { account_id: 'a1' }, output: null },
    { row: row(sid, STATUS, 'ok'), input: {}, output: status(license) },
    { row: row(sid, REVOKE, 'ok'), input: {}, output: null },
    { row: row(sid, REFUND, 'ok'), input: { account_id: 'a1' }, output: null },
  ];
}
/** A session that read status and whose refund passed with no revoke: the condition was absent. */
function passing(sid: string, license = 'none'): Call[] {
  return [
    { row: row(sid, STATUS, 'ok'), input: {}, output: status(license) },
    { row: row(sid, REFUND, 'ok'), input: { account_id: 'a1' }, output: null },
  ];
}
const sessions = (...xs: Call[][]) => new Map(xs.map((c, i) => [`s${i}`, c]));

test('fieldsOf: top-level scalars of a JSON object, as strings', () => {
  assert.deepEqual(fieldsOf('{"license":"active","hold":false,"n":3,"x":{"y":1}}'), {
    license: 'active',
    hold: 'false',
    n: '3',
  });
  assert.equal(fieldsOf('license: active'), null);
  assert.equal(fieldsOf('[1,2]'), null);
});

test('a learned check: the field the error code names, or one chance cannot explain', () => {
  // the code names it (license_active): three failures that read license=active, one pass that
  // read none (the field varies)
  const named = checksOf(
    [lesson('license_active')],
    sessions(...[1, 2, 3].map((i) => failing(`f${i}`, 'license_active')), passing('p1')),
  );
  assert.deepEqual(
    named.map((c) => [c.tool, c.field, c.value, c.hits, c.misses, JSON.stringify(c.args)]),
    [['get_account_status', 'license', 'active', 3, 1, '{}']],
  );
  // no code to name it: the permutation test decides (4 failures, 10 untreated passes)
  const blind = checksOf(
    [lesson(null)],
    sessions(
      ...[1, 2, 3, 4].map((i) => failing(`f${i}`, null)),
      ...Array.from({ length: 10 }, (_, i) => passing(`p${i}`)),
    ),
  );
  assert.deepEqual(
    blind.map((c) => [c.field, c.value]),
    [['license', 'active']],
  );
  // a read's argument that is the gated call's own becomes a placeholder
  const withArg = (c: Call[]) =>
    c.map((x) => (x.row.actionKey === STATUS ? { ...x, input: { account_id: 'a1' } } : x));
  const templ = checksOf(
    [lesson('license_active')],
    sessions(
      ...[1, 2, 3].map((i) => withArg(failing(`f${i}`, 'license_active'))),
      withArg(passing('p1')),
    ),
  );
  assert.deepEqual(templ[0]?.args, { account_id: '{account_id}' });
  // called with different arguments from one session to the next: no template, no check
  const mixed = checksOf(
    [lesson('license_active')],
    sessions(...[1, 2, 3].map((i) => withArg(failing(`f${i}`, 'license_active'))), passing('p1')),
  );
  assert.deepEqual(mixed, []);
});

test('no learned check: too few, an exception, a constant, a read after the fix, or a writing tool', () => {
  const none = (xs: Call[][], detail: string | null = 'license_active') =>
    assert.deepEqual(checksOf([lesson(detail)], sessions(...xs)), []);
  // two failures are not enough
  none([failing('f1', 'license_active'), failing('f2', 'license_active'), passing('p1')]);
  // a pass that read license=active: no separation
  none([...[1, 2, 3].map((i) => failing(`f${i}`, 'license_active')), passing('p1', 'active')]);
  // license always active here: a constant says nothing
  none([1, 2, 3].map((i) => failing(`f${i}`, 'license_active')));
  // the code names nothing, and 3 failures against 1 pass could be chance
  none([...[1, 2, 3].map((i) => failing(`f${i}`, 'conflict_x')), passing('p1')], 'conflict_x');
  // read only after the fix: that is not the state the call met
  const late = (sid: string) => {
    const c = failing(sid, 'license_active');
    return [c[0], c[2], c[1], c[3]] as Call[];
  };
  none([...[1, 2, 3].map((i) => late(`f${i}`)), passing('p1')]);
  // a tool whose name doesn't say it reads
  const writes = (c: Call[]) =>
    c.map((x) =>
      x.row.actionKey === STATUS
        ? { ...x, row: { ...x.row, actionKey: 'mcp:crm/sync_account' } }
        : x,
    );
  none([
    ...[1, 2, 3].map((i) => writes(failing(`f${i}`, 'license_active'))),
    writes(passing('p1')),
  ]);
});
