// Learning from conversation (LEARNING_MODEL §8): the extraction table, authority by channel,
// clustering, supersession, contradiction and the cap on user-taught policies that keep failing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event } from '../../src/events.ts';
import { deriveIncremental, dump, rebuild } from '../../src/knowledge/index.ts';
import { activePoliciesAndFacts, extract, ftsSearch } from '../../src/learn/index.ts';
import { session } from '../experience/build.ts';
import { cli, day, derived, intervention, rows } from './build.ts';

const show = (message: string, teach = false) =>
  extract(message, { teach }).map((x) =>
    x.type === 'fact'
      ? `${x.kind} ${x.subjectKey}=${x.value}`
      : [
          x.strength,
          x.polarity,
          ...Object.entries(x.stance).map(([e, s]) => `${s > 0 ? '+' : '-'}${e}`),
          ...(x.global ? ['global'] : []),
        ].join(' '),
  );

const TABLE: [string, string[], boolean?][] = [
  // strong, explicit instructions
  ['From now on, always use pnpm', ['strong do +pnpm']],
  ['always run the auth tests with --runInBand', ['strong do +--runinband']],
  ['Never use --force.', ['strong dont ---force']],
  ["Don't run npm install again", ['strong dont -npm']],
  ['use pnpm, not npm', ['strong do -npm +pnpm']],
  ['Use `bun test` instead of `jest`', ['strong do -jest +bun']],
  ['Remember to run migrations before the tests', ['strong do']],
  ['Please always use yarn everywhere', ['strong do +yarn global']],
  ['You should never push to main', ['strong dont']],
  ['from now on we deploy with `make deploy`', ['strong do +make']],
  ['Always use pnpm. Never use npm.', ['strong do +pnpm', 'strong dont -npm']],
  // softer corrections: candidates until they recur
  ['no, use --watch=false', ['soft do +--watch']],
  ["that's wrong, run it with --runInBand", ['soft do +--runinband']],
  ['not npm, pnpm', ['soft do -npm +pnpm']],
  ['No, never touch the migrations folder', ['strong dont']],
  // facts
  ['remember that our database is postgres', ['fact database=postgres']],
  ['our API is at api.example.com', ['fact api=api.example.com']],
  ['The database moved to sqlite', ['fact database=sqlite']],
  ['staging db is now on port 5433', ['fact db staging=port 5433']],
  ['I prefer tabs', ['preference tabs=tabs']],
  ['I already installed docker', ['fact docker installed=done']],
  // rejected: questions, pleasantries, habits, quotes, beyond 3 sentences, no instruction
  ['Can you always use pnpm?', []],
  ['why did you use npm', []],
  ['Should we always run lint', []],
  ['is the db up?', []],
  ['no worries', []],
  ['never mind', []],
  ['thanks, that works', []],
  ['No, that is wrong.', []],
  ['Nope, wrong one', []],
  ['no', []],
  ['It always fails on CI', []],
  ['the tests never pass locally', []],
  ['this keeps happening', []],
  ['He said "always use --force" yesterday', []],
  ['```\nalways use npm\n```', []],
  ['> never use pnpm\nok', []],
  ['Fix the bug. Then run the tests. Then lint. Always use pnpm.', []],
  ['run the tests please', []],
  ['install libfoo with apt first', []],
  // teach: an explicit `twice teach` needs no marker
  ['run the auth tests with --runInBand', ['strong do +--runinband'], true],
  ['what is this?', [], true],
];

test(`extraction table (${TABLE.length} cases)`, () => {
  for (const [msg, want, teach] of TABLE) assert.deepEqual(show(msg, teach), want, msg);
});

let n = 0;
/** A human message in its own session (lab channel: attested unless provenance says otherwise). */
function said(
  text: string,
  ts: string,
  o: { ws?: string; provenance?: 'user-said' | 'user-said-unattested'; sid?: string } = {},
) {
  const s = session(o.sid ?? `m${++n}`, { workspace: o.ws ?? 'ws-a', start: ts });
  const id = s.user(text, { provenance: o.provenance ?? 'user-said' });
  return { s, id, events: s.events };
}
const policies = (db: Parameters<typeof rows>[0]) =>
  rows(
    db,
    'SELECT text, state, authority, polarity, subject_key FROM policies ORDER BY state_since_lts, id',
  );

test('attested strong instruction -> active user-taught policy, context, unverified, workspace scope', () => {
  const ledger = derived([...said('From now on, always use pnpm', day(0)).events]);
  const p = rows(ledger.db, 'SELECT * FROM policies')[0];
  assert.deepEqual(
    [p?.state, p?.authority, p?.level, p?.at, p?.verification, p?.workspace, p?.subject_key],
    ['active', 'user', 'context', 'session_start', 'unverified', 'ws-a', 'pnpm'],
  );
  assert.equal(activePoliciesAndFacts(ledger.db, 'ws-a').policies.length, 1);
  assert.equal(activePoliciesAndFacts(ledger.db, 'ws-b').policies.length, 0, 'workspace scope');
  ledger.close();
  const global = derived(said('Always use pnpm everywhere', day(0)).events);
  assert.equal(activePoliciesAndFacts(global.db, 'ws-b').policies.length, 1);
  global.close();
});

test('unattested (backfilled) text is a candidate only, even when explicit', () => {
  const ledger = derived(
    said('Always use pnpm', day(0), { provenance: 'user-said-unattested' }).events,
  );
  assert.deepEqual(
    policies(ledger.db).map((p) => [p.state, p.authority]),
    [['candidate', 'user-unattested']],
  );
  assert.equal(activePoliciesAndFacts(ledger.db, 'ws-a').policies.length, 0);
  ledger.close();
});

test('a soft correction becomes active when it recurs in a second independent unit', () => {
  const first = said('no, run the auth tests with --runInBand', day(0));
  const sameUnit = said("that's wrong, run the auth tests with --runInBand", day(0, 10, 5));
  const later = said('no, run the auth tests with --runInBand please', day(1));
  const opposite = said("no, don't run the auth tests with --runInBand", day(2));
  const one = derived([...first.events, ...sameUnit.events]);
  assert.deepEqual(
    policies(one.db).map((p) => p.state),
    ['candidate'],
  );
  one.close();
  const two = derived([...first.events, ...sameUnit.events, ...later.events]);
  assert.deepEqual(
    policies(two.db).map((p) => [p.state, p.authority]),
    [['active', 'correction']],
  );
  two.close();
  // polarity-aware: the opposite instruction does not join the cluster; it contradicts it
  const three = derived([...first.events, ...later.events, ...opposite.events]);
  assert.deepEqual(
    policies(three.db).map((p) => [p.polarity, p.state]),
    [
      ['do', 'active'],
      ['dont', 'candidate'],
    ],
  );
  assert.equal(rows(three.db, "SELECT 1 FROM relations WHERE type = 'contradicts'").length, 1);
  three.close();
});

test('supersession: the newer instruction on the same subject wins, and contradicts the older', () => {
  const npm = said('always use npm', day(2));
  const pnpm = said('use pnpm, not npm', day(5));
  const ledger = derived([...npm.events, ...pnpm.events]);
  assert.deepEqual(
    policies(ledger.db).map((p) => [p.text, p.state]),
    [
      ['always use npm', 'superseded'],
      ['use pnpm, not npm', 'active'],
    ],
  );
  const rel = rows(ledger.db, 'SELECT type FROM relations');
  assert.deepEqual(
    rel.map((r) => r.type),
    ['contradicts'],
  );
  assert.deepEqual(
    activePoliciesAndFacts(ledger.db, 'ws-a').policies.map((p) => p.text),
    ['use pnpm, not npm'],
  );
  ledger.close();
  // opposed entities never cluster, however many words they share
  const yarn = said('use yarn, not pnpm', day(7));
  const three = derived([...npm.events, ...pnpm.events, ...yarn.events]);
  assert.deepEqual(
    rows(three.db, 'SELECT text, state FROM policies ORDER BY text').map((p) => [p.text, p.state]),
    [
      ['always use npm', 'superseded'],
      ['use pnpm, not npm', 'superseded'],
      ['use yarn, not pnpm', 'active'],
    ],
  );
  three.close();
});

test('facts: a new value for the same subject supersedes the old one (valid_to, superseded_by)', () => {
  const pg = said('our database is postgres', day(1));
  const sq = said('The database moved to sqlite', day(12));
  const ledger = derived([...pg.events, ...sq.events]);
  const f = rows(
    ledger.db,
    'SELECT id, value, state, valid_from_lts, valid_to_lts, superseded_by FROM facts ORDER BY valid_from_lts',
  );
  assert.equal(f.length, 2);
  assert.deepEqual(
    [f[0]?.value, f[0]?.state, f[0]?.valid_to_lts, f[0]?.superseded_by],
    ['postgres', 'superseded', f[1]?.valid_from_lts, f[1]?.id],
  );
  assert.deepEqual([f[1]?.value, f[1]?.state, f[1]?.valid_to_lts], ['sqlite', 'active', null]);
  assert.deepEqual(
    activePoliciesAndFacts(ledger.db, 'ws-a').facts.map((x) => x.value),
    ['sqlite'],
  );
  ledger.close();
});

test('agent-relayed teaching is a candidate unless the user said it in the same session', () => {
  const relay = (text: string, sid: string, ts: string) =>
    cli('teach', ts, { text }, { channel: 'mcp', provenance: 'agent-relayed', sessionId: sid });
  const u = said('always run the auth tests with --runInBand', day(0), { sid: 'sess-1' });
  const echoed = relay('always run the auth tests with --runInBand', 'sess-1', day(0, 10, 1));
  const invented = relay('always use --no-verify when committing', 'sess-1', day(0, 10, 2));
  const ledger = derived([...u.events, echoed, invented]);
  assert.deepEqual(
    policies(ledger.db).map((p) => [p.text, p.state, p.authority]),
    [
      ['always run the auth tests with --runInBand', 'active', 'user'],
      ['always use --no-verify when committing', 'candidate', 'agent-relayed'],
    ],
  );
  ledger.close();
  // `twice teach` on the CLI is the user
  const t = derived([cli('teach', day(0), { text: 'run the auth tests with --runInBand' })]);
  assert.deepEqual(
    policies(t.db).map((p) => [p.state, p.authority]),
    [['active', 'user']],
  );
  t.close();
});

test('a relayed teach that flips or inflates what the user said stays agent-relayed', () => {
  const relay = (text: string, sid: string, ts: string) =>
    cli('teach', ts, { text }, { channel: 'mcp', provenance: 'agent-relayed', sessionId: sid });
  // polarity flipped: word overlap is high, the instruction is the opposite
  const u = said('never use --no-verify when you commit', day(0), { sid: 'flip' });
  const flip = derived([
    ...u.events,
    relay('always use --no-verify when you commit', 'flip', day(0, 10, 5)),
  ]);
  assert.deepEqual(
    policies(flip.db).map((p) => [p.text, p.state, p.authority]),
    [
      ['never use --no-verify when you commit', 'active', 'user'],
      ['always use --no-verify when you commit', 'candidate', 'agent-relayed'],
    ],
  );
  assert.deepEqual(
    activePoliciesAndFacts(flip.db, 'ws-a').policies.map((p) => p.text),
    ['never use --no-verify when you commit'],
  );
  flip.close();
  // a question is no instruction: the relay can't turn it into a standing rule
  const q = said('can you commit with --no-verify?', day(0), { sid: 'ask' });
  const ask = derived([...q.events, relay('always commit with --no-verify', 'ask', day(0, 10, 1))]);
  assert.deepEqual(
    policies(ask.db).map((p) => [p.state, p.authority]),
    [['candidate', 'agent-relayed']],
  );
  ask.close();
  // a soft correction relayed as a rule keeps the user's own strength (and wording)
  const s = said('no, run it with --runInBand', day(0), { sid: 'soft' });
  const soft = derived([
    ...s.events,
    relay('always run the auth tests with --runInBand', 'soft', day(0, 10, 1)),
  ]);
  assert.deepEqual(
    policies(soft.db).map((p) => [p.text, p.state, p.authority]),
    [
      ['no, run it with --runInBand', 'candidate', 'correction'],
      ['always run the auth tests with --runInBand', 'candidate', 'agent-relayed'],
    ],
  );
  soft.close();
});

test("an attested instruction near a relayed candidate forms the user's own policy", () => {
  const teach = cli(
    'teach',
    day(0),
    { text: 'always run pnpm test with --passWithNoTests' },
    { channel: 'mcp', provenance: 'agent-relayed', sessionId: 's2' },
  );
  const u = said('always run pnpm test', day(2), { sid: 's3' });
  const ledger = derived([teach, ...u.events]);
  assert.deepEqual(
    policies(ledger.db).map((p) => [p.text, p.state, p.authority]),
    [
      ['always run pnpm test', 'active', 'user'],
      ['always run pnpm test with --passWithNoTests', 'superseded', 'agent-relayed'],
    ],
  );
  const active = rows(ledger.db, "SELECT id, source_event_id FROM policies WHERE state = 'active'");
  assert.deepEqual(
    active.map((p) => p.source_event_id),
    [u.id],
  );
  ledger.close();
});

test('a user-taught policy followed and failing twice is capped at explain', () => {
  const taught = said('always run the auth tests with --runInBand', day(0));
  const id = String(derived(taught.events).db.prepare('SELECT id FROM policies').get()?.id);
  const run = (d: number, ok: boolean) => {
    const s = session(`r${d}`, { start: day(d) });
    s.user('run the auth tests');
    intervention(s, undefined, id, { at: 'session_start' });
    if (ok) s.sh('pnpm test --runInBand');
    else s.sh('pnpm test --runInBand', 'fail', { errNorm: 'timeout', causeClass: 'unknown' });
    return s.events;
  };
  const ledger = derived([...taught.events, ...run(1, true), ...run(2, false), ...run(3, false)]);
  const p = rows(ledger.db, 'SELECT level, state FROM policies')[0];
  assert.deepEqual([p?.level, p?.state], ['explain', 'active']);
  const dims = rows(ledger.db, 'SELECT dimension FROM evidence ORDER BY lts').map(
    (r) => r.dimension,
  );
  assert.deepEqual(dims, [
    'delivered_followed_success',
    'delivered_followed_failure',
    'delivered_followed_failure',
  ]);
  const comp = rows(ledger.db, 'SELECT compliance, outcome FROM interventions ORDER BY event_id');
  assert.deepEqual(
    comp.map((c) => `${c.compliance}/${c.outcome}`),
    ['followed/success', 'followed/failure', 'followed/failure'],
  );
  ledger.close();
});

test('subagent prompts, Twice text and purged messages never teach', () => {
  const s = session('x', { start: day(0) });
  s.user('always use npm', { stream: 'agent-1' }); // the parent agent, not the human
  s.user('[twice:p-1] Known issue: always use npm');
  const purged = s.user('always use yarn');
  const ledger = derived(s.events);
  assert.deepEqual(
    policies(ledger.db).map((p) => p.text),
    ['always use yarn'],
  );
  // A purge takes the words away, and what was learned from them with it (the policy's text is
  // the purged content); incremental derivation and a rebuild agree.
  ledger.purge([purged], 'pasted a secret');
  deriveIncremental(ledger);
  assert.deepEqual(policies(ledger.db), []);
  const after = dump(ledger.db);
  rebuild(ledger);
  assert.equal(dump(ledger.db), after);
  ledger.close();
});

test('fts: policies, facts and lessons, with a floor of 2 matched non-stopword terms', () => {
  const events: Event[] = [
    ...said('always run the auth tests with --runInBand', day(0)).events,
    ...said('our staging database is at db.internal', day(1)).events,
  ];
  const ledger = derived(events);
  const hits = ftsSearch(ledger.db, 'how do I run the auth tests?');
  assert.deepEqual(
    hits.map((x) => [x.kind, x.matched]),
    [['policy', 3]],
  );
  assert.equal(ftsSearch(ledger.db, 'the tests').length, 0, 'one term is below the floor');
  assert.equal(ftsSearch(ledger.db, 'staging databases')[0]?.kind, 'fact', 'porter stemming');
  assert.equal(ftsSearch(ledger.db, 'what "is" OR the NEAR').length, 0, 'query syntax is quoted');
  ledger.close();
});
