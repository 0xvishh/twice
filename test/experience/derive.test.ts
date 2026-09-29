import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Event } from '../../src/events.ts';
import { deriveSession, type Episode, h } from '../../src/experience/index.ts';
import { session, shuffled } from './build.ts';

const refused = { errNorm: 'connect ECONNREFUSED', causeClass: 'service-unavailable' } as const;
const episodesOf = (events: Event[]): Episode[] => deriveSession(events).episodes;

test('segmentation: each human message opens an episode; only the last stays open', () => {
  const s = session();
  const u1 = s.user('fix the login bug');
  s.sh('pnpm test');
  const u2 = s.user('now add a test');
  s.sh('pnpm test');
  const eps = episodesOf(s.events);
  assert.equal(eps.length, 2);
  assert.equal(eps[0]?.id, h('ep-', 's1', u1));
  assert.equal(eps[1]?.id, h('ep-', 's1', u2));
  assert.deepEqual(
    eps.map((e) => e.closed),
    [true, false],
  );
  assert.equal(eps[0]?.intent, 'fix the login bug');
  assert.match(eps[0]?.id ?? '', /^ep-[0-9a-f]{16}$/);
});

test('segmentation: intent is the first 200 characters', () => {
  const s = session();
  s.user('x'.repeat(500));
  assert.equal(episodesOf(s.events)[0]?.intent.length, 200);
});

test('segmentation: unattested user text opens episodes; relayed, read or sidechain text does not', () => {
  const s = session();
  s.user('backfilled prompt', { provenance: 'user-said-unattested' });
  s.user('agent relayed', { provenance: 'agent-relayed' });
  s.user('read content', { provenance: 'read-content' });
  s.user('subagent prompt', { stream: 'agent-1' });
  s.sh('ls');
  const eps = episodesOf(s.events);
  assert.equal(eps.length, 1);
  assert.equal(eps[0]?.intent, 'backfilled prompt');
});

test('segmentation: events before the first human message get their own episode', () => {
  const s = session();
  const first = s.sh('git status');
  s.user('hello');
  const eps = episodesOf(s.events);
  assert.equal(eps.length, 2);
  assert.equal(eps[0]?.id, h('ep-', 's1', first));
  assert.equal(eps[0]?.intent, '');
  assert.equal(eps[0]?.closed, true);
});

test('segmentation: a subagent stream attaches to the episode open at its first event', () => {
  const s = session();
  s.user('research the api');
  const sub1 = s.sh('curl -I https://api', 'ok', { stream: 'agent-1' });
  s.user('meanwhile, fix the typo');
  const main2 = s.sh('pnpm lint');
  const sub2 = s.sh('grep -r token src', 'ok', { stream: 'agent-1' }); // still the first episode
  const sub3 = s.sh('ls', 'ok', { stream: 'agent-2' }); // started in the second
  const { episodes, actions } = deriveSession(s.events);
  const ep = (id: string) => actions.find((a) => a.eventId === id)?.episodeId;
  assert.equal(ep(sub1), episodes[0]?.id);
  assert.equal(ep(sub2), episodes[0]?.id);
  assert.equal(ep(main2), episodes[1]?.id);
  assert.equal(ep(sub3), episodes[1]?.id);
  // the first episode ends with its subagent's last result, after the second one started
  assert.equal(episodes[0]?.endedLts, s.events.find((e) => e.refCallId === sub2)?.lts);
  assert.ok((episodes[0]?.endedLts ?? '') > (episodes[1]?.startedLts ?? ''));
});

test('actions: one per call, joined to its result, ordered per session', () => {
  const s = session('s1', { workspace: 'git:acme/app' });
  s.user('go');
  const a = s.sh('pnpm test', 'fail', { ...refused, causeDetail: ':5432 postgresql' });
  const b = s.call('Read', 'read', '/app/a.ts', 'ok', { nativeRef: true });
  const c = s.sh('pnpm build', 'ok', { noResult: true });
  const { actions } = deriveSession(s.events);
  assert.deepEqual(
    actions.map((x) => [x.eventId, x.ord, x.outcome]),
    [
      [a, 0, 'fail'],
      [b, 1, 'ok'],
      [c, 2, null],
    ],
  );
  const first = actions[0];
  assert.equal(first?.toolClass, 'shell');
  assert.equal(first?.actionKey, 'shell:pnpm test');
  assert.equal(first?.cmdNorm, 'pnpm test');
  assert.equal(first?.causeClass, 'service-unavailable');
  assert.equal(first?.causeDetail, ':5432 postgresql');
  assert.equal(first?.errNorm, 'connect ECONNREFUSED');
  assert.equal(first?.workspace, 'git:acme/app');
  assert.equal(first?.censored, false);
});

test('actions: a result carrying the Twice marker is censored', () => {
  const s = session();
  s.user('go');
  s.sh('pnpm test', 'denied', {
    resultText: 'Blocked. [twice:l-1a2b] run docker compose up -d first',
  });
  s.sh('pnpm build', 'censored');
  const { actions } = deriveSession(s.events);
  assert.deepEqual(
    actions.map((a) => [a.outcome, a.censored]),
    [
      ['censored', true],
      ['censored', true],
    ],
  );
});

test('unit ids collapse parallel sessions of one workspace in a 30-minute window', () => {
  const unit = (sid: string, start: string, workspace = 'ws-a') => {
    const s = session(sid, { start, workspace });
    s.user('go');
    s.sh('pnpm test', 'fail', refused);
    s.sh('pnpm test');
    return deriveSession(s.events).incidents[0]?.unitId;
  };
  const a = unit('s1', '2026-09-01T10:01:00.000Z');
  assert.equal(unit('s2', '2026-09-01T10:20:00.000Z'), a);
  assert.notEqual(unit('s3', '2026-09-01T10:31:00.000Z'), a);
  assert.notEqual(unit('s4', '2026-09-01T10:02:00.000Z', 'ws-b'), a);
  assert.equal(
    a,
    h('unit-', 'ws-a', Math.floor(Date.parse('2026-09-01T10:01:02.000Z') / 1_800_000)),
  );
});

test('outcome: the last incident resolved is a success, unresolved a failure', () => {
  const s = session();
  s.user('go');
  s.sh('pnpm test', 'fail', refused);
  s.sh('docker compose up -d');
  s.sh('pnpm build');
  s.user('next thing, please write the docs page for the new settings screen');
  const ep = episodesOf(s.events)[0];
  assert.equal(ep?.outcome, 'failure'); // the build ran but `pnpm test` never passed
  const t = session('s2');
  t.user('go');
  t.sh('pnpm test', 'fail', refused);
  t.sh('docker compose up -d');
  t.sh('pnpm test');
  t.user('next thing, please write the docs page for the new settings screen');
  const ep2 = episodesOf(t.events)[0];
  assert.equal(ep2?.outcome, 'success');
  assert.ok(ep2?.outcomeSignals.includes('last-incident-resolved'));
});

test('outcome: tests passing after a test failure is a success', () => {
  const s = session();
  s.user('fix it');
  s.sh('pnpm test', 'ok', { testFailed: true });
  s.call('Edit', 'edit', '/app/a.ts', 'ok');
  s.sh('pnpm test');
  const ep = episodesOf(s.events)[0];
  assert.equal(ep?.outcome, 'success');
  assert.ok(ep?.outcomeSignals.includes('tests-pass-after-failure'));
});

test('outcome: a successful git commit is a success', () => {
  const s = session();
  s.user('commit it');
  s.sh('git add -A');
  s.sh('git commit -m "fix login"');
  const ep = episodesOf(s.events)[0];
  assert.deepEqual(ep?.outcomeSignals, ['git-commit']);
  assert.equal(ep?.outcome, 'success');
});

test('outcome: a short acknowledgement closes a success; hedged or long replies do not', () => {
  const ack = (reply: string) => {
    const s = session();
    s.user('rename the button');
    s.call('Edit', 'edit', '/app/b.tsx', 'ok');
    s.user(reply);
    return episodesOf(s.events)[0]?.outcome;
  };
  assert.equal(ack('thanks, looks great'), 'success');
  assert.equal(ack('perfect'), 'success');
  assert.equal(ack('thanks but the color is off'), 'unknown');
  assert.equal(ack('still broken'), 'failure'); // a correction
  assert.equal(ack('it is not right yet'), 'unknown');
  assert.equal(ack('does it work on mobile?'), 'unknown');
  assert.equal(ack('use the dark theme'), 'unknown'); // a short instruction, not an ack
  assert.equal(ack('great, now also update the footer links and the header menu'), 'unknown');
});

test('outcome: a correction is a failure even when the machine says success', () => {
  const s = session();
  s.user('commit it');
  s.sh('git commit -m x');
  s.user("no, that's the wrong branch");
  const ep = episodesOf(s.events)[0];
  assert.equal(ep?.outcome, 'failure');
  assert.ok(ep?.outcomeSignals.includes('correction'));
});

test('outcome: a failure fixed only after the next human message ends unresolved', () => {
  const s = session();
  s.user('run the tests');
  s.sh('pnpm test', 'fail', refused);
  s.user('start postgres with docker first');
  s.sh('docker compose up -d postgres');
  s.sh('pnpm test');
  const [first, second] = episodesOf(s.events);
  assert.deepEqual(first?.outcomeSignals, ['ends-unresolved']);
  assert.equal(first?.outcome, 'failure');
  assert.equal(second?.outcome, 'unknown'); // open, and nothing failed in it
});

test('outcome: an interrupt is a failure', () => {
  const s = session();
  s.user('refactor everything');
  s.sh('pnpm build');
  s.interrupt();
  const ep = episodesOf(s.events)[0];
  assert.equal(ep?.outcome, 'failure');
  assert.equal(ep?.cost.interventions, 1);
});

test('outcome: a revert is a failure', () => {
  const s = session();
  s.user('try the new parser');
  s.call('Edit', 'edit', '/app/p.ts', 'ok');
  s.sh('git checkout -- src/p.ts');
  const ep = episodesOf(s.events)[0];
  assert.ok(ep?.outcomeSignals.includes('revert'));
  assert.equal(ep?.outcome, 'failure');
});

test('outcome: a closed episode ending unresolved is a failure; an open one is not judged', () => {
  const s = session();
  s.user('run tests');
  s.sh('pnpm test', 'fail', refused);
  assert.equal(episodesOf(s.events)[0]?.outcome, 'unknown');
  s.user('let us do something else entirely today okay mate');
  const ep = episodesOf(s.events)[0];
  assert.ok(ep?.outcomeSignals.includes('ends-unresolved'));
  assert.equal(ep?.outcome, 'failure');
});

test('outcome: the user moving on after a denied action is abandoned', () => {
  const s = session();
  s.user('deploy');
  s.sh('kubectl apply -f prod.yaml', 'denied');
  s.user('let us do something else entirely today okay mate');
  assert.equal(episodesOf(s.events)[0]?.outcome, 'abandoned');
});

test('cost: tokens max per message id, calls, retries, wall time, interventions, diff size', () => {
  const s = session();
  s.user('go');
  s.usage('m1', 100);
  s.usage('m1', 400); // the same message repeated on another content line
  s.usage('m1', 250);
  s.usage('m2', 50.4);
  s.sh('pnpm test', 'fail', refused);
  s.sh('pnpm test');
  s.call('Edit', 'edit', '/app/a.ts', 'ok', {
    input: { file_path: '/app/a.ts', old_string: 'abc', new_string: 'abcdef' },
  });
  s.call('Write', 'write', '/app/b.ts', 'ok', {
    input: { file_path: '/app/b.ts', content: '12345' },
  });
  s.call('Edit', 'edit', '/app/c.ts', 'fail', {
    input: { file_path: '/app/c.ts', old_string: 'zzzz', new_string: 'y' },
  });
  s.sh('rm -rf dist', 'rejected');
  const cost = episodesOf(s.events)[0]?.cost;
  assert.deepEqual(cost, {
    tokens: 450,
    toolCalls: 6,
    retries: 1,
    wallMs: 16000,
    interventions: 1,
    diffChars: 14,
  });
});

test('determinism: shuffled input and duplicates give identical output', () => {
  const a = session('s1');
  a.user('run the tests');
  a.sh('pnpm test', 'fail', { ...refused, suggested: ['docker compose up -d'] });
  a.usage('m1', 10);
  a.sh('docker compose up -d');
  a.sh('ls', 'ok', { stream: 'agent-1' });
  a.sh('pnpm test');
  a.sh('pnpm test --watch', 'fail');
  a.user('use --runInBand');
  a.sh('pnpm test --runInBand');
  const b = session('s2', { start: '2026-09-01T10:00:03.000Z' });
  b.user('go');
  b.sh('pnpm test', 'fail', refused);
  const events = [...a.events, ...b.events];
  const expected = JSON.stringify(deriveSession(events));
  for (let seed = 1; seed <= 20; seed++) {
    const input = shuffled([...events, ...events.slice(0, seed)], seed);
    assert.equal(JSON.stringify(deriveSession(input)), expected, `seed ${seed}`);
  }
  const out = deriveSession(events);
  assert.equal(out.episodes.length, 3);
  assert.deepEqual(
    out.incidents.map((x) => x.resolutionKind),
    ['prerequisite', 'human-instructed', 'unresolved'],
  );
});

test('fail open: malformed features and payloads never throw', () => {
  const s = session();
  s.user('go');
  s.sh('pnpm test', 'fail', refused);
  s.sh('pnpm test');
  const broken = s.events.map((e, i) =>
    i % 2
      ? ({
          ...e,
          features: { outcome: 42, tokens: 'x', toolClass: 'bogus', userTokens: 'no' },
          payload: null,
        } as unknown as Event)
      : e,
  );
  broken.push({ nonsense: true } as unknown as Event);
  const out = deriveSession(broken);
  assert.ok(out.episodes.length >= 1);
  assert.ok(out.actions.every((a) => a.outcome === null || typeof a.outcome === 'string'));
});

test('empty input derives nothing', () => {
  assert.deepEqual(deriveSession([]), { episodes: [], actions: [], incidents: [] });
});
