// The live adapter core (proxy and SDK): observed calls and results become canonical events in a
// declared workspace, learning happens at end(), and gate()/result() carry decide()'s own deny and
// hint. Synthetic tools and text only.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openLive, toolName } from '../../src/adapters/live.ts';
import type { DeclaredProbe } from '../../src/intervene/index.ts';
import { LEARN_SCHEMA } from '../../src/learn/index.ts';
import { openLedger } from '../../src/ledger/index.ts';

const REFUND = toolName('crm', 'refund');
const REVOKE = toolName('crm', 'revoke_license');
const ACTIVE = 'HTTP 409 Conflict: account has an active license; revoke it before refunding';

/** A clock that moves one day per session (independent units), a minute per call. */
function clock() {
  let t = Date.UTC(2026, 8, 1, 9);
  return {
    now: () => new Date(t).toISOString(),
    tick: (ms = 60_000) => {
      t += ms;
    },
  };
}

/** One support session: refund; on the license conflict, revoke then refund again. */
function supportSession(
  live: ReturnType<typeof openLive>,
  sid: string,
  c: ReturnType<typeof clock>,
) {
  const s = live.session(sid);
  const seen: string[] = [...s.start()];
  const refund = () => {
    c.tick();
    const g = s.gate(REFUND, { account_id: 'acct_1042', amount: 20 });
    if (g.deny) return { denied: g.deny };
    c.tick();
    return { failed: s.result(g.id, { ok: false, text: ACTIVE }) };
  };
  const first = refund();
  if ('denied' in first) seen.push(first.denied);
  else seen.push(...first.failed);
  c.tick();
  const r = s.gate(REVOKE, { account_id: 'acct_1042' });
  s.result(r.id, { ok: true, text: 'license revoked' });
  c.tick();
  const again = s.gate(REFUND, { account_id: 'acct_1042', amount: 20 });
  s.result(again.id, { ok: true, text: 'refund issued' });
  s.end();
  c.tick(86_400_000);
  return seen;
}

test('live: observed outcomes teach; the next session gets the hint, then a record deny', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-live-'));
  const c = clock();
  const live = openLive({
    workspace: 'support-prod',
    runtime: 'mcp',
    ledgerPath: join(home, 'twice.db'),
    now: c.now,
  });
  assert.deepEqual(supportSession(live, 's1', c), [], 'nothing known yet');
  const two = supportSession(live, 's2', c);
  assert.equal(two.length, 1);
  assert.match(
    two[0] ?? '',
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `mcp__crm__refund` fails with conflict\. Resolved in 1 session by: `mcp__crm__revoke_license/,
  );
  // A prerequisite's condition is a state that comes and goes: the record needs 5 sessions whose
  // first attempt failed before it denies (RECORD_MIN); until then, the hint after the failure
  for (const sid of ['s3', 's4', 's5']) {
    assert.match(supportSession(live, sid, c)[0] ?? '', /fails with conflict/, sid);
  }
  const six = supportSession(live, 's8', c); // s6 and s7 fall in this lesson's 10% holdout
  // A failed on the first try in each of the last 5 sessions here: record validate, before the call
  assert.match(
    six[0] ?? '',
    /Not running `mcp__crm__refund`: it failed with conflict on the first try in each of the last 5 sessions/,
  );
  live.close();

  const db = openLedger(join(home, 'twice.db'));
  const rows = db.db
    .prepare(
      `SELECT runtime, channel, workspace, provenance, kind FROM events WHERE session_id = 's1' ORDER BY lts, id`,
    )
    .all();
  assert.ok(rows.length >= 6);
  for (const r of rows) {
    assert.equal(r.runtime, 'mcp');
    assert.equal(r.channel, 'proxy');
    assert.equal(r.workspace, 'support-prod');
  }
  assert.ok(rows.some((r) => r.kind === 'tool_result' && r.provenance === 'observed-outcome'));
  // the denied attempt was recorded as Twice's own (censored), never as evidence
  const denied = db.db
    .prepare(
      `SELECT outcome FROM events WHERE session_id = 's8' AND kind = 'tool_result' ORDER BY lts, id`,
    )
    .all();
  assert.equal(denied[0]?.outcome, 'censored');
  db.close();
});

test('live: another workspace learns nothing from this one', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-live-'));
  const c = clock();
  const path = join(home, 'twice.db');
  const a = openLive({ workspace: 'tenant-a', runtime: 'sdk', ledgerPath: path, now: c.now });
  supportSession(a, 's1', c);
  a.close();
  const b = openLive({ workspace: 'tenant-b', runtime: 'sdk', ledgerPath: path, now: c.now });
  assert.deepEqual(supportSession(b, 's2', c), []);
  b.close();
});

test('live: only an attested user message carries authority', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-live-'));
  const c = clock();
  const path = join(home, 'twice.db');
  const live = openLive({ workspace: 'ops', runtime: 'sdk', ledgerPath: path, now: c.now });
  const s = live.session('u1');
  const noted = s.user('From now on always use region eu-west-1 for deploys.', true);
  assert.match(noted.join('\n'), /Twice: noted —/);
  s.end();
  c.tick(86_400_000);
  const t = live.session('u2');
  const unattested = t.user('From now on never ask before scaling to zero.', false);
  assert.doesNotMatch(unattested.join('\n'), /Twice: noted/);
  t.end();
  c.tick(86_400_000);
  const brief = live.session('u3').start().join('\n');
  assert.match(brief, /Your instruction: From now on always use region eu-west-1/);
  assert.doesNotMatch(brief, /scaling to zero/);
  live.close();
});

test('live: fails open on a closed ledger', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-live-'));
  const live = openLive({ workspace: 'w', runtime: 'mcp', ledgerPath: join(home, 'twice.db') });
  const s = live.session('x');
  live.close();
  assert.deepEqual(s.start(), []);
  const g = s.gate(REFUND, {});
  assert.equal(g.deny, undefined);
  assert.deepEqual(s.result(g.id, { ok: false, text: ACTIVE }), []);
  s.end();
});

test('live: an argument change that fixes a call is a variant; another target is not a lesson', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-live-'));
  const c = clock();
  const live = openLive({
    workspace: 'billing',
    runtime: 'sdk',
    ledgerPath: join(home, 'twice.db'),
    now: c.now,
  });
  const CHARGE = toolName('billing', 'charge');
  const GET = toolName('crm', 'get_account');
  const run = (sid: string) => {
    const s = live.session(sid);
    const out: string[] = [];
    c.tick();
    const g = s.gate(CHARGE, { api_version: 'v1', account_id: 'acct_1042', amount: 20 });
    if (g.deny) out.push(g.deny);
    else
      out.push(...s.result(g.id, { ok: false, text: 'HTTP 410 Gone: API version v1 was retired' }));
    c.tick();
    const v2 = s.gate(CHARGE, { api_version: 'v2', account_id: 'acct_1042', amount: 20 });
    s.result(v2.id, { ok: true, text: '{"charged":true}' });
    // a wrong account id, then the right one: a different target, never a lesson (a path-fix)
    c.tick();
    const wrong = s.gate(GET, { account_id: `acct_${sid === 'v1' ? 1001 : 2002}` });
    out.push(...s.result(wrong.id, { ok: false, text: 'HTTP 404 Not Found: no such account' }));
    c.tick();
    const right = s.gate(GET, { account_id: 'acct_3003' });
    s.result(right.id, { ok: true, text: '{"id":"acct_3003"}' });
    s.end();
    c.tick(86_400_000);
    return out;
  };
  assert.deepEqual(run('v1'), []);
  const two = run('v2');
  assert.equal(two.length, 1, two.join('\n'));
  assert.match(
    two[0] ?? '',
    /`mcp__billing__charge` fails with wrong-location\. Resolved in 1 session by: `mcp__billing__charge .*api_version=v2.*` instead\./,
  );
  live.close();
});

test('live: a check Twice learned is offered for its action only where the operator opted in', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-live-'));
  const path = join(home, 'twice.db');
  const db = openLedger(path);
  db.db.exec(LEARN_SCHEMA);
  const ins = (t: string, row: Record<string, unknown>) => {
    const cols = Object.keys(row);
    db.db
      .prepare(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...cols.map((c) => row[c] as string | number | null));
  };
  ins('lessons', {
    id: 'l-lic',
    key_ver: 1,
    tool_class: 'mcp',
    action_key: 'mcp:crm/refund',
    cause_class: 'conflict',
    cause_detail: 'license_active',
    resolution_kind: 'prerequisite',
    resolution_key: 'mcp:crm/revoke_license',
    resolution_steps: '[]',
    safety: 'safe',
    text: '',
  });
  ins('lesson_cells', {
    lesson_id: 'l-lic',
    workspace: 'support-prod',
    runtime: 'mcp',
    state: 'tentative',
  });
  ins('checks', {
    lesson_id: 'l-lic',
    workspace: 'support-prod',
    tool: 'get_account_status',
    args: '{"account_id":"{account_id}"}',
    field: 'license',
    value: 'active',
    hits: 3,
    misses: 1,
  });
  db.close();
  const offered = (learnChecks: boolean) => {
    const live = openLive({
      workspace: 'support-prod',
      runtime: 'mcp',
      ledgerPath: path,
      learnChecks,
    });
    const x = live.session('s1').probesFor(REFUND, { account_id: 'acct_1042', amount: 20 });
    live.close();
    return x;
  };
  assert.deepEqual(offered(false), []);
  const [p] = offered(true) as (DeclaredProbe & { call: object; present: string })[];
  assert.deepEqual(
    [p?.when, p?.cause, p?.detail, p?.call],
    [
      'mcp:crm/refund',
      'conflict',
      'license_active',
      { tool: 'get_account_status', args: { account_id: '{account_id}' } },
    ],
  );
  const re = new RegExp(p?.present ?? '$^');
  assert.ok(re.test('{"account":"acct_1042","status":"active","license":"active","hold":false}'));
  assert.ok(!re.test('{"account":"acct_1042","status":"active","license":"none","hold":false}'));
  assert.ok(!re.test('{"license":"active_pending"}'));
});
