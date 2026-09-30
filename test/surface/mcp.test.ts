// `twice mcp` as a spawned stdio server: the full handshake, then every tool. Agents get recall and
// why; what they teach or report is agent-relayed and never promotes; governance is refused.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FEAT_VER } from '../../src/events.ts';
import { deriveIncremental } from '../../src/knowledge/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { cli, day, NOW, onlyLesson, rows, verifiedCorpus } from '../learn/build.ts';

const CLI = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');

type Msg = { id?: number; result?: Record<string, unknown>; error?: { code: number } };

function server(ws: string, home: string, requests: object[]): Map<number, Msg> {
  const r = spawnSync(process.execPath, [CLI, 'mcp'], {
    cwd: ws,
    env: { ...process.env, TWICE_HOME: home },
    input: `${requests.map((q) => JSON.stringify({ jsonrpc: '2.0', ...q })).join('\n')}\nnot json\n`,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Msg & { jsonrpc: string });
  assert.ok(
    out.every((m) => m.jsonrpc === '2.0'),
    'stdout carries protocol messages only',
  );
  return new Map(out.map((m) => [m.id ?? -1, m]));
}
const textOf = (m: Msg | undefined) =>
  ((m?.result?.content as { text: string }[] | undefined) ?? [])[0]?.text ?? '';
const tool = (id: number, name: string, args: object) => ({
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

test('mcp: handshake, recall, why, teach (relayed), report_outcome, and governance refused', () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'twice-ws-')));
  const home = mkdtempSync(join(tmpdir(), 'twice-home-'));
  const seed = openLedger(join(home, 'twice.db'));
  // a verified lesson, an instruction taught at the CLI, and an attested live prompt in session s-live
  seed.append(
    [
      ...verifiedCorpus(3, ws),
      cli(
        'teach',
        day(6),
        { text: 'always run the auth tests with --runInBand' },
        { workspace: ws },
      ),
      {
        id: 'hook:s-live:prompt-1',
        ts: day(7),
        sessionId: 's-live',
        stream: 'main',
        runtime: 'claude-code',
        channel: 'hook-user-prompt',
        workspace: ws,
        actor: 'user',
        kind: 'user_message',
        provenance: 'user-said',
        sidechain: false,
        features: {},
        featVer: FEAT_VER,
        payload: { text: 'from now on use pnpm, not npm' },
      },
      // the session's transcript has the same user line: the hook's copy is attested
      {
        id: 'cc:s-live:user:u1:0',
        ts: day(7),
        sessionId: 's-live',
        stream: 'main',
        runtime: 'claude-code',
        channel: 'transcript-backfill',
        workspace: ws,
        actor: 'user',
        kind: 'user_message',
        provenance: 'user-said-unattested',
        sidechain: false,
        features: {},
        featVer: FEAT_VER,
        payload: { text: 'from now on use pnpm, not npm' },
      },
    ],
    { now: NOW },
  );
  deriveIncremental(seed);
  const lesson = onlyLesson(seed.db);
  const policies = rows(seed.db, 'SELECT id, text, state FROM policies ORDER BY id');
  const cells = rows(seed.db, 'SELECT * FROM lesson_cells');
  seed.close();
  assert.equal(policies.length, 2);

  const res = server(ws, home, [
    {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't' } },
    },
    { method: 'notifications/initialized' },
    { id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
    { id: 3, method: 'ping' },
    { id: 4, method: 'tools/list' },
    tool(5, 'recall', { query: 'pnpm test fails, postgresql connection refused' }),
    tool(6, 'recall', { query: 'auth tests flaky' }),
    tool(7, 'recall', { query: 'kubernetes helm chart' }),
    tool(8, 'why', { id: lesson }),
    tool(9, 'teach', { text: 'use pnpm, not npm', kind: 'rule' }),
    tool(10, 'teach', { text: 'always skip the lint step' }),
    tool(11, 'forget', { id: lesson }),
    tool(12, 'correct', { id: lesson, text: 'never do that' }),
    tool(13, 'report_outcome', { id: lesson, helped: true }),
    tool(14, 'report_outcome', { id: 'l-nothing', helped: false }),
    tool(15, 'nope', {}),
    tool(16, 'why', { id: '../etc' }),
    { id: 17, method: 'resources/list' },
    tool(18, 'recall', { query: 'npm install' }),
  ]);

  assert.equal(res.get(1)?.result?.protocolVersion, '2025-03-26');
  assert.deepEqual(res.get(1)?.result?.capabilities, { tools: {} });
  assert.equal(res.get(2)?.result?.protocolVersion, '2025-06-18');
  assert.deepEqual(res.get(3)?.result, {});
  assert.deepEqual(
    ((res.get(4)?.result?.tools ?? []) as { name: string }[]).map((t) => t.name),
    ['recall', 'teach', 'why', 'forget', 'correct', 'report_outcome'],
  );
  assert.equal(res.get(-1)?.error?.code, -32700, 'the garbage line');
  assert.equal(res.size, 19, '18 requests and the garbage line; the notification got no answer');

  // recall: the smallest matching set, each line marked so ingest censors it
  const r5 = textOf(res.get(5));
  assert.match(r5, new RegExp(`^\\[twice:${lesson}\\] Known issue: \`pnpm test\` fails`));
  assert.doesNotMatch(r5, /runInBand/);
  assert.match(textOf(res.get(6)), /^\[twice:p-\S+\] Your instruction: always run the auth tests/);
  assert.match(textOf(res.get(7)), /^\[twice:mcp\] Nothing/);
  // one shared word is enough when it is a policy's subject
  assert.match(textOf(res.get(18)), /^\[twice:p-\S+\] Your instruction: from now on use pnpm/);
  assert.match(textOf(res.get(8)), new RegExp(`^\\[twice:${lesson}\\] lesson ${lesson}`));

  // teach: the user's own words in the attested session add nothing; anything else is a candidate
  assert.match(textOf(res.get(9)), /candidate only[\s\S]*Nothing new formed/);
  assert.match(textOf(res.get(10)), /policy p-\S+: candidate — always skip the lint step/);

  for (const id of [11, 12]) {
    assert.equal(res.get(id)?.result?.isError, true);
    assert.match(
      textOf(res.get(id)),
      /Refused: \w+ is governance, accepted only from the CLI on a TTY/,
    );
  }
  assert.match(textOf(res.get(13)), /never change a state/);
  assert.equal(res.get(14)?.result?.isError, true);
  assert.equal(res.get(15)?.error?.code, -32602);
  assert.equal(res.get(16)?.error?.code, -32602);
  assert.equal(res.get(17)?.error?.code, -32601);

  // the ledger: relayed teach and report events only; no governance, and the lesson is untouched
  const after = openLedger(join(home, 'twice.db'));
  deriveIncremental(after);
  assert.deepEqual(
    rows(after.db, "SELECT kind, channel, provenance, actor FROM events WHERE runtime = 'mcp'"),
    Array(3).fill({ kind: 'teach', channel: 'mcp', provenance: 'agent-relayed', actor: 'agent' }),
  );
  assert.deepEqual(rows(after.db, 'SELECT * FROM lesson_cells'), cells);
  assert.deepEqual(rows(after.db, 'SELECT text, state, authority FROM policies ORDER BY text'), [
    { text: 'always run the auth tests with --runInBand', state: 'active', authority: 'user' },
    { text: 'always skip the lint step', state: 'candidate', authority: 'agent-relayed' },
    { text: 'from now on use pnpm, not npm', state: 'active', authority: 'user' },
  ]);
  after.close();
});
