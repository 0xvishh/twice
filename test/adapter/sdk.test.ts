// The SDK: guard() gates and observes a host app's own tool, context() and user() carry the
// session's lines, end() derives. Synthetic tools only.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { errorText, openTwice, TwiceDenied } from '../../src/sdk.ts';

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

test('sdk: errorText gives the cause rules the status, message and explicit code', () => {
  assert.equal(
    errorText(new HttpError(409, 'account has an active license', 'license_active')),
    'HTTP 409 account has an active license (code: license_active)',
  );
  assert.equal(errorText(new TypeError('bad')), 'TypeError: bad');
  assert.equal(errorText('plain'), 'plain');
});

test('sdk: a guarded tool learns from its real outcomes, hints, then denies before the call', async () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-sdk-'));
  let t = Date.UTC(2026, 8, 1, 9);
  const twice = openTwice({
    workspace: 'ops-prod',
    ledgerPath: join(home, 'twice.db'),
    now: () => {
      t += 60_000;
      return new Date(t).toISOString();
    },
  });
  let ran = 0;
  const deploy = { flagOn: false };
  const session = async (id: string) => {
    deploy.flagOn = false;
    const s = twice.session(id);
    const seen: string[] = [...s.context()];
    const ship = s.guard('deploy/release', async (a: { service: string }) => {
      ran++;
      if (!deploy.flagOn) {
        throw new HttpError(
          409,
          `release of ${a.service} blocked: conflict, feature flag new-billing is off`,
          'flag_off',
        );
      }
      return { released: a.service };
    });
    const flag = s.guard('deploy/enable_flag', async (_: { flag: string }) => {
      deploy.flagOn = true;
      return { ok: true };
    });
    try {
      await ship({ service: 'billing' });
    } catch (e) {
      if (e instanceof TwiceDenied) seen.push(`DENIED ${e.message}`);
      else seen.push(...((e as { twice?: string[] }).twice ?? []));
    }
    await flag({ flag: 'new-billing' });
    assert.deepEqual(await ship({ service: 'billing' }), { released: 'billing' });
    s.end();
    t += 86_400_000;
    return seen;
  };
  assert.deepEqual(await session('d1'), []);
  const two = await session('d2');
  assert.match(
    two[0] ?? '',
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `mcp__deploy__release` fails with conflict \(flag_off\)\. Resolved in 1 session by: `mcp__deploy__enable_flag/,
  );
  // a prerequisite's record needs 5 failed first attempts before it denies (RECORD_MIN)
  for (const id of ['d3', 'd4', 'd5']) {
    assert.match((await session(id))[0] ?? '', /fails with conflict \(flag_off\)/, id);
  }
  const before = ran;
  const three = await session('d6');
  assert.match(three[0] ?? '', /^DENIED \[twice:l-[\w-]+\] Not running `mcp__deploy__release`/);
  assert.equal(ran - before, 1, 'the denied call never ran; only the retry after the fix did');
  twice.close();
});

test('sdk: a returned failure (failed option) is observed and its hint delivered', async () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-sdk-'));
  let t = Date.UTC(2026, 8, 1, 9);
  const twice = openTwice({
    workspace: 'w',
    ledgerPath: join(home, 'twice.db'),
    now: () => {
      t += 60_000;
      return new Date(t).toISOString();
    },
  });
  const hints: string[] = [];
  for (const id of ['r1', 'r2']) {
    const s = twice.session(id);
    let unlocked = false;
    const get = s.guard(
      'api/orders',
      async () =>
        unlocked ? { status: 200 } : { status: 401, error: 'Unauthorized: session expired' },
      {
        failed: (r) => (r.status >= 400 ? `HTTP ${r.status} ${r.error}` : undefined),
        onHint: (l) => hints.push(...l),
      },
    );
    const login = s.guard('api/login', async () => {
      unlocked = true;
      return 'ok';
    });
    await get({});
    await login({});
    await get({});
    s.end();
    t += 86_400_000;
  }
  assert.equal(hints.length, 1);
  assert.match(
    hints[0] ?? '',
    /`mcp__api__orders` fails with auth\. Resolved in 1 session by: `mcp__api__login`/,
  );
  twice.close();
});

test('sdk: a check the host declares denies before the call while it sees the condition', async () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-sdk-'));
  let t = Date.UTC(2026, 8, 1, 9);
  let down = true;
  const seen: Record<string, unknown>[] = [];
  const twice = openTwice({
    workspace: 'ops',
    ledgerPath: join(home, 'twice.db'),
    now: () => {
      t += 60_000;
      return new Date(t).toISOString();
    },
    probes: [
      {
        when: 'deploy/release',
        cause: 'service-unavailable',
        name: 'deploy/get_release_checks',
        check: (args) => {
          seen.push(args);
          return down;
        },
      },
    ],
  });
  const outcomes: string[] = [];
  for (const sid of ['a', 'b', 'c']) {
    down = sid !== 'c'; // in session c the dependency is healthy: no deny, the release just runs
    const s = twice.session(sid);
    const release = s.guard('deploy/release', async (_: { service: string }) => {
      if (down) throw Object.assign(new Error('dependency payments-db unhealthy'), { status: 503 });
      return 'released';
    });
    const restart = s.guard('ops/restart', async (_: { service: string }) => {
      down = false;
      return 'ok';
    });
    try {
      outcomes.push(await release({ service: 'api' }));
    } catch (e) {
      outcomes.push((e as Error).name);
    }
    await restart({ service: 'payments-db' });
    await release({ service: 'api' });
    s.end();
    t += 86_400_000;
  }
  assert.deepEqual(outcomes, ['Error', 'TwiceDenied', 'released']);
  assert.deepEqual(seen[0], { service: 'api' }, 'the check sees the call');
  twice.close();
});
