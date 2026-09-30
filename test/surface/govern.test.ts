// CLI governance: user authority only from a real TTY, governance anchored to immutable event ids
// and derived by src/learn; `lessons` and `status` read the result.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  govern,
  type Io,
  lessons,
  Refused,
  status,
  targetOf,
  teach,
} from '../../src/commands/govern.ts';
import { h } from '../../src/experience/index.ts';
import { unresolvedGovernance } from '../../src/learn/index.ts';
import { session } from '../experience/build.ts';
import {
  cell,
  day,
  derived,
  intervention,
  NOW,
  onlyLesson,
  REFUSED,
  rows,
  verifiedCorpus,
} from '../learn/build.ts';

const WS = '/home/dev/app';
const tty: Io = { tty: true, yes: false, cwd: WS, now: day(20) };
const piped: Io = { ...tty, tty: false };

test('teach: attested on a TTY (active, workspace or --global); without one, a candidate or refused', () => {
  const ledger = derived([]);
  assert.match(teach(ledger, 'always use pnpm, not npm', false, tty), /noted .*\(policy, active/);
  assert.match(teach(ledger, 'never push to main', true, tty), /active, everywhere/);
  assert.throws(() => teach(ledger, 'never use --force', false, piped), Refused);
  assert.match(
    teach(ledger, 'never use --force', false, { ...piped, yes: true }),
    /candidate.*no TTY/,
  );
  assert.deepEqual(
    rows(ledger.db, 'SELECT text, workspace, state, authority FROM policies ORDER BY text'),
    [
      { text: 'always use pnpm, not npm', workspace: WS, state: 'active', authority: 'user' },
      { text: 'never push to main', workspace: '*', state: 'active', authority: 'user' },
      { text: 'never use --force', workspace: WS, state: 'candidate', authority: 'agent-relayed' },
    ],
  );
  assert.deepEqual(
    rows(ledger.db, "SELECT channel, provenance FROM events WHERE kind = 'teach' ORDER BY seq"),
    [
      { channel: 'cli-tty', provenance: 'user-said' },
      { channel: 'cli-tty', provenance: 'user-said' },
      { channel: 'sdk', provenance: 'agent-relayed' },
    ],
  );
  ledger.close();
});

test('governance needs a TTY, --yes or not', () => {
  const ledger = derived(verifiedCorpus(3, WS));
  const id = onlyLesson(ledger.db);
  const before = ledger.count();
  for (const kind of ['approve', 'off', 'forget', 'correct'] as const) {
    assert.throws(() => govern(ledger, kind, id, { ...piped, yes: true }, 'x'), /on a TTY/);
  }
  assert.throws(() => govern(ledger, 'approve', 'l-nothing', tty), /no lesson, policy or fact/);
  assert.equal(ledger.count(), before);
  ledger.close();
});

test('approve, forget, then off: anchored to events, the key once evidence is forgotten', () => {
  const ledger = derived(verifiedCorpus(3, WS));
  const id = onlyLesson(ledger.db);
  const t = targetOf(ledger.db, id, NOW);
  assert.equal(h('l-', ...(t?.key ?? [])), id, 'the key re-derives the lesson id');
  govern(ledger, 'approve', id, { ...tty, now: day(8) });
  assert.equal(cell(ledger.db, WS)?.approved, 1);
  govern(ledger, 'forget', id, { ...tty, now: day(9) });
  assert.deepEqual([cell(ledger.db, WS)?.state, cell(ledger.db, WS)?.a], ['retired', 0]);
  assert.match(String(targetOf(ledger.db, id, NOW)?.anchorEventId), /^l-/, 'no incident left');
  govern(ledger, 'off', id, { ...tty, now: day(10) });
  assert.deepEqual(unresolvedGovernance(ledger.db), []);
  assert.equal(
    rows(ledger.db, "SELECT count(*) AS n FROM events WHERE channel = 'cli-tty'")[0]?.n,
    3,
  );
  ledger.close();
});

test('correct degrades the lesson and your words become an active instruction; off a policy', () => {
  const ledger = derived(verifiedCorpus(3, WS));
  const id = onlyLesson(ledger.db);
  assert.match(
    govern(
      ledger,
      'correct',
      id,
      { ...tty, now: day(8) },
      'never run docker compose here, use `make db`',
    ),
    /corrected/,
  );
  assert.equal(cell(ledger.db, WS)?.state, 'degraded');
  const p = rows(ledger.db, 'SELECT id, state FROM policies')[0];
  assert.equal(p?.state, 'active');
  govern(ledger, 'off', String(p?.id), { ...tty, now: day(9) });
  assert.notEqual(rows(ledger.db, 'SELECT state FROM policies')[0]?.state, 'active');
  ledger.close();
});

test('lessons and status: the table, filters, and the real compliance numbers', () => {
  const base = verifiedCorpus(3, WS);
  const id = onlyLesson(derived(base).db);
  const s = session('told', { workspace: WS, start: day(9) });
  s.user('run the tests');
  const fail = s.sh('pnpm test', 'fail', REFUSED);
  intervention(s, fail, id);
  s.sh('docker compose up -d');
  s.sh('pnpm test');
  const ledger = derived([...base, ...s.events]);
  teach(ledger, 'always use pnpm, not npm', false, tty);

  const table = lessons(ledger, { all: false }, tty);
  const [head, ...lines] = table.split('\n');
  assert.match(head ?? '', /^id\s+state\s+level@timing\s+sessions\s+deliv\/foll\s+belief\s+title$/);
  const row = lines.find((l) => l.startsWith(id)) ?? '';
  assert.match(row, /active\s+context@session_start\s+6\s+1\/1\s+0\.\d\d\s+lab: `pnpm test` fails/);
  assert.ok(lines.some((l) => /^p-\S+\s+active\s+context@session_start/.test(l)));
  assert.doesNotMatch(lessons(ledger, { state: 'candidate', all: false }, tty), new RegExp(id));
  assert.match(lessons(ledger, { all: false }, { ...tty, cwd: '/elsewhere' }), /nothing here yet/);
  assert.match(lessons(ledger, { all: true }, { ...tty, cwd: '/elsewhere' }), new RegExp(id));

  const dir = mkdtempSync(join(tmpdir(), 'twice-status-'));
  const out = status(ledger, join(dir, 'twice.db'), tty);
  assert.match(out, /lesson cells: active 1/);
  assert.match(out, /policies: active 1/);
  assert.match(out, /compliance: context followed 1\/1 \(100%\)/);
  assert.match(out, /hooks: /);
  ledger.close();
});

test('cli: governance from a pipe is refused; nothing is written', () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-cli-'));
  const cli = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      input: '',
      env: { ...process.env, TWICE_HOME: home },
      timeout: 15_000,
    });
  const r = run('approve', 'l-x', '--yes');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /accepted only from the CLI on a TTY/);
  const t = run('teach', 'always use pnpm, not npm');
  assert.equal(t.status, 1);
  assert.match(t.stderr, /not a TTY/);
  assert.match(run('status').stdout, /policies: none/);
});
