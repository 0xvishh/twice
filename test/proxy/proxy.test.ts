// `twice proxy`: the MCP call path. In process (a simulated clock) for what the proxy learns and
// says; spawned through the CLI for the pass-through contract and failing open. Synthetic server.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { holdout } from '../../src/intervene/index.ts';
import { deriveIncremental } from '../../src/knowledge/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { clientSession, loadProbes, type ProxyProbe, proxy } from '../../src/proxy.ts';
import { cli } from '../learn/build.ts';
import { ACTIVE, serveCrm } from './crm-server.ts';

const CLI = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
const SERVER = join(import.meta.dirname, 'crm-server.ts');

type Msg = { id?: number; result?: Record<string, unknown>; error?: { message: string } };
const req = (id: number, method: string, params: object = {}) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params });
const call = (id: number, name: string) =>
  req(id, 'tools/call', { name, arguments: { account_id: 'acct_1042' } });
const SESSION = [
  req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} }),
  JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  call(2, 'refund'),
  call(3, 'revoke_license'),
  call(4, 'refund'),
];
const texts = (m: Msg | undefined) =>
  ((m?.result?.content as { text: string }[] | undefined) ?? []).map((b) => b.text);

/** One client connection through the proxy to a fresh CRM server, on a simulated clock. */
async function connect(
  home: string,
  at: number,
  sid: string,
  probes: ProxyProbe[] = [],
): Promise<Map<number, Msg>> {
  const [cin, cout, sin, sout] = [0, 1, 2, 3].map(() => new PassThrough());
  const out: string[] = [];
  cout?.on('data', (b: Buffer) => out.push(b.toString()));
  let t = at;
  const serving = serveCrm(sin as PassThrough, sout as PassThrough).then(() => sout?.end());
  const done = proxy(
    cin as PassThrough,
    cout as PassThrough,
    sin as PassThrough,
    sout as PassThrough,
    {
      workspace: 'support',
      ledgerPath: join(home, 'twice.db'),
      sessionId: sid,
      probes,
      now: () => {
        t += 60_000;
        return new Date(t).toISOString();
      },
    },
  );
  // one line per turn, so the server answers each before the next arrives (a client waits too)
  for (const line of SESSION) {
    cin?.write(`${line}\n`);
    await new Promise((r) => setTimeout(r, 5));
  }
  cin?.end();
  await serving.catch(() => undefined);
  await done;
  return new Map(
    out
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Msg)
      .map((m) => [m.id ?? -1, m]),
  );
}

test('proxy: learns from what it relays; hint on the failing result, then a deny, then the brief', async () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-proxy-'));
  const day = 86_400_000;
  const t0 = Date.UTC(2026, 8, 1, 9);
  const one = await connect(home, t0, 'p1');
  assert.deepEqual(texts(one.get(2)), [ACTIVE], 'first time: the server result, untouched');
  assert.equal(one.get(1)?.result?.instructions, 'CRM tools for support.');

  const two = await connect(home, t0 + day, 'p2');
  const hinted = texts(two.get(2));
  assert.equal(hinted[0], ACTIVE);
  assert.match(
    hinted[1] ?? '',
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `mcp__crm__refund` fails with conflict\. Resolved in 1 session by: `mcp__crm__revoke_license/,
  );
  assert.equal(two.get(2)?.result?.isError, true);

  // a prerequisite's record needs 5 failed first attempts before it denies (RECORD_MIN): until
  // then, the hint on the failing result
  for (const k of [3, 4, 5]) {
    const x = texts((await connect(home, t0 + (k - 1) * day, `p${k}`)).get(2));
    assert.match(x[1] ?? '', /fails with conflict/, `p${k}`);
  }
  // the first session after them outside this lesson's 10% holdout (a holdout runs A untreated)
  const l0 = openLedger(join(home, 'twice.db'));
  const lessonId = String(l0.db.prepare('SELECT id FROM lessons').get()?.id);
  l0.close();
  let k = 6;
  while (holdout(`p${k}`, lessonId)) k++;
  const three = await connect(home, t0 + (k - 1) * day, `p${k}`);
  const denied = three.get(2);
  assert.equal(denied?.result?.isError, true);
  assert.match(
    texts(denied)[0] ?? '',
    /^\[twice:l-[\w-]+\] Not running `mcp__crm__refund`: it failed with conflict on the first try in each of the last 5 sessions/,
  );
  assert.deepEqual(texts(three.get(4)), ['refund issued']);

  // What the user taught at the CLI goes out in the brief, after the server's own instructions.
  const l = openLedger(join(home, 'twice.db'));
  const at = new Date(t0 + k * day).toISOString();
  l.append(
    [
      cli(
        'teach',
        at,
        { text: 'never refund more than 500 without a manager' },
        { workspace: 'support' },
      ),
    ],
    { now: at },
  );
  deriveIncremental(l);
  l.close();
  const four = await connect(home, t0 + 4 * day, 'p4');
  assert.match(
    String(four.get(1)?.result?.instructions),
    /^CRM tools for support\.\n\n\[twice:p-[\w-]+\] Your instruction: never refund more than 500 without a manager/,
  );
});

test('proxy (spawned): pass-through contract; nothing but protocol on stdout', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-proxy-'));
  const r = spawnSync(
    process.execPath,
    [CLI, 'proxy', '--workspace', 'support', '--', process.execPath, SERVER],
    {
      env: { ...process.env, TWICE_HOME: home },
      input: `${[...SESSION, req(5, 'tools/list'), req(6, 'nope')].join('\n')}\n`,
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  const msgs = r.stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Msg & { jsonrpc: string });
  assert.ok(msgs.every((m) => m.jsonrpc === '2.0'));
  const by = new Map(msgs.map((m) => [m.id, m]));
  assert.deepEqual(texts(by.get(4)), ['refund issued']);
  assert.deepEqual(by.get(5)?.result?.tools, [{ name: 'refund' }, { name: 'revoke_license' }]);
  assert.equal(by.get(6)?.error?.message, 'no method');
  // every line arrived before the server answered initialize: the calls still waited for its name
  const l = openLedger(join(home, 'twice.db'));
  const keys = l.db.prepare('SELECT DISTINCT action_key AS k FROM actions ORDER BY k').all();
  l.close();
  assert.deepEqual(
    keys.map((r) => r.k),
    ['mcp:crm/refund', 'mcp:crm/revoke_license'],
  );
});

test('proxy: sessions of one client: shared at start-up, a new one for a later start', () => {
  const t = Date.now();
  // without /proc (not Linux) every connection is its own session
  if (process.platform === 'linux') assert.equal(clientSession(t), clientSession(t));
  assert.notEqual(clientSession(t), clientSession(t + 60_000));
});

test('proxy (spawned): fails open when the ledger cannot open; the exit code is the server’s', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-proxy-'));
  mkdirSync(join(home, 'twice.db')); // a directory where the db should be
  const r = spawnSync(process.execPath, [CLI, 'proxy', '--', process.execPath, SERVER], {
    env: { ...process.env, TWICE_HOME: home },
    input: `${SESSION.join('\n')}\n`,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const last = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}') as Msg;
  assert.deepEqual(texts(last), ['refund issued']);
  const gone = spawnSync(
    process.execPath,
    [CLI, 'proxy', '--', process.execPath, '-e', 'process.exit(3)'],
    {
      env: { ...process.env, TWICE_HOME: home },
      input: '',
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  assert.equal(gone.status, 3);
});

test('proxy: a declared check (a read-only tool on the same server) denies while it sees the condition', async () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-proxy-'));
  const day = 86_400_000;
  const t0 = Date.UTC(2026, 8, 1, 9);
  // learn the lesson first (two sessions), then declare the check
  await connect(home, t0, 'q1');
  const probes = [
    {
      when: 'refund',
      cause: 'conflict',
      call: { tool: 'get_license', args: { account_id: '{account_id}' } },
      present: 'active',
    },
    { when: 'refund', call: { tool: 'delete_license' }, present: 'x' },
  ];
  const r = await connect(home, t0 + day, 'q2', probes);
  const denied = r.get(2);
  assert.equal(denied?.result?.isError, true);
  assert.match(
    texts(denied)[0] ?? '',
    /^\[twice:l-[\w-]+\] Conflict holds for this call right now \(probe: crm\/get_license\)\. Run `mcp__crm__revoke_license/,
  );
  assert.deepEqual(texts(r.get(4)), ['refund issued']);
});

test('proxy: probes files keep only checks that read', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-proxy-'));
  const file = join(home, 'probes.json');
  writeFileSync(
    file,
    JSON.stringify({
      crm: [
        { when: 'refund', call: { tool: 'get_account_status' }, present: 'x' },
        { when: 'refund', call: { tool: 'revoke_license' }, present: 'x' },
        { when: 'refund', get: 'https://status.example/{account_id}', present: 'x' },
        { when: 'refund', get: 'file:///etc/passwd', present: 'x' },
      ],
    }),
  );
  assert.deepEqual(
    loadProbes(file, 'crm').map((p) => p.call?.tool ?? p.get),
    ['get_account_status', 'https://status.example/{account_id}'],
  );
  assert.deepEqual(loadProbes(file, 'billing'), []);
});
