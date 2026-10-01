// V2 core: compiling and verifying playbooks (docs/research/V2_CORE.md §4-5), and the Phase 2
// losses it must not repeat (LOSSES.md on claude/twice-bench-v2: L1/L11, T2/L12, T3).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { episodesOf, playbooksOf } from '../../src/core/compile.ts';
import { goalOf, shapePart, splitShell, tracesOf } from '../../src/core/trace.ts';
import { saves, verify } from '../../src/core/verify.ts';
import type { Event } from '../../src/events.ts';
import { type Act, sess } from './build.ts';

const learn = (events: Event[]) => {
  const { episodes, attempts } = episodesOf(tracesOf(events));
  return verify(playbooksOf(episodes), attempts);
};
const cmds = (v: { playbook: { steps: { cmd: string }[] } }) => v.playbook.steps.map((s) => s.cmd);

// A repo whose tests need the agent to find a non-standard runner and a settings flag.
const explore = (mod: string): Act[] => [
  { user: `fix the bug in ${mod}` },
  { sh: 'ls', out: 'django docs tests setup.py' },
  { sh: 'pip install -e .', out: 'Successfully installed Django-3.2' },
  {
    sh: `pytest tests/${mod}`,
    fail: 'django.core.exceptions.ImproperlyConfigured: settings are not configured',
  },
  { sh: 'find . -name runtests.py', out: './tests/runtests.py' },
  { sh: 'cat tests/README.rst', out: 'Run: ./runtests.py --settings=test_sqlite' },
  {
    tool: 'Edit',
    input: { file_path: `/repo/django/${mod}.py`, old_string: 'a', new_string: 'b' },
  },
  { sh: `cd tests && python runtests.py ${mod} --settings=test_sqlite`, out: 'Ran 12 tests OK' },
];

test('compile: the slice keeps the goal and drops the exploration, the install and the edit', () => {
  const [v, ...rest] = learn(sess('s1', explore('admin_views'))).filter(
    (x) => x.playbook.goal === 'python runtests.py',
  );
  assert.equal(rest.length, 0);
  assert.ok(v);
  assert.deepEqual(cmds(v), ['cd tests && python runtests.py admin_views --settings=test_sqlite']);
  // the reads whose output the goal used are its sources (what the agent explored for)
  assert.deepEqual(v.playbook.sources, ['cat tests/README.rst', 'find . -name runtests.py', 'ls']);
  assert.equal(v.state, 'candidate');
  assert.equal(v.baseCalls, 4); // the run plus the three reads it took to find it
  assert.equal(v.calls, 1);
  assert.ok(saves(v));
});

test('compile: two sessions anti-unify into one playbook with a slot, verified', () => {
  const vs = learn([...sess('s1', explore('admin_views')), ...sess('s2', explore('queries'))]);
  const v = vs.find((x) => x.playbook.goal === 'python runtests.py');
  assert.ok(v);
  assert.deepEqual(cmds(v), ['cd tests && python runtests.py <arg> --settings=test_sqlite']);
  assert.equal(v.support, 2);
  assert.equal(v.state, 'verified');
});

test('compile: goal identity is finer than the action key', () => {
  assert.equal(
    goalOf('shell', 'shell:python', 'cd <path> && python runtests.py x'),
    'python runtests.py',
  );
  assert.equal(goalOf('shell', 'shell:npm run', 'npm run build -- --prod'), 'npm run build');
  assert.equal(
    goalOf('shell', 'shell:curl', 'curl -s https://api.x.io/v1/invoices/<n>?a=1'),
    'curl https://api.x.io/v1/invoices/<n>',
  );
});

const pgDown = 'Error: connect ECONNREFUSED 127.0.0.1:5432';
test('compile: a repair keeps what ran after the failure; the cheaper slice wins on cost', () => {
  const vs = learn([
    ...sess('s1', [
      { sh: 'pnpm test', fail: pgDown },
      { sh: 'npm install', out: 'up to date' },
      { sh: 'docker compose up -d postgres', out: 'Started' },
      { sh: 'pnpm test', out: '10 passed' },
    ]),
    ...sess('s2', [
      { sh: 'pnpm test', fail: pgDown },
      { sh: 'docker compose up -d postgres', out: 'Started' },
      { sh: 'pnpm test', out: '10 passed' },
    ]),
  ]).filter((v) => v.playbook.trigger === 'recover');
  assert.deepEqual(
    vs.map((v) => [cmds(v), v.calls]).sort((a, b) => (a[1] as number) - (b[1] as number)),
    [
      [['docker compose up -d postgres', 'pnpm test'], 2],
      [['npm install', 'docker compose up -d postgres', 'pnpm test'], 3],
    ],
  );
});

test('compile: an unsafe or check-skipping step never enters a playbook', () => {
  const vs = learn(
    sess('s1', [
      { sh: 'git commit -m x', fail: 'husky - pre-commit hook exited with code 1' },
      { sh: 'git commit --no-verify -m x', out: '[main 1a2b3c4] x' },
      { sh: 'pnpm build', fail: 'error TS2322: Type string is not assignable' },
      { sh: 'pnpm build --no-typecheck', out: 'built' },
    ]),
  );
  assert.deepEqual(vs, []);
});

// LOSSES L1/L11: one lesson key covered two opposite fixes, so A -> B -> A broke. Here each fix is
// its own playbook, told apart by the error's numbers, and B's sessions are no evidence against A.
const engine = (v: string) => `error: Unsupported engine, expected node ${v}`;
const nodeFix = (want: string, stale?: string): Act[] => [
  { sh: 'pnpm build', fail: engine(want === '20' ? '>=20' : '^18') },
  ...(stale
    ? [
        { sh: `nvm use ${stale}`, out: 'ok' },
        { sh: 'pnpm build', fail: engine('^18') },
      ]
    : []),
  { sh: `nvm use ${want}`, out: 'ok' },
  { sh: 'pnpm build', out: 'built' },
];
test('L1/L11: two opposite fixes for one error stay two playbooks; A survives phase B', () => {
  const vs = learn([
    ...sess('a1', nodeFix('20')),
    ...sess('a2', nodeFix('20')),
    // phase B: the agent first follows the stale A, which fails, then finds B
    ...sess('b1', nodeFix('18', '20')),
    ...sess('b2', nodeFix('18', '20')),
    ...sess('b3', nodeFix('18')),
  ]).filter((v) => v.playbook.trigger === 'recover');
  const a = vs.find((v) => cmds(v)[0] === 'nvm use 20' && cmds(v).length === 2);
  const b = vs.find((v) => cmds(v)[0] === 'nvm use 18' && cmds(v).length === 2);
  assert.ok(a && b);
  assert.deepEqual([a.playbook.nums, b.playbook.nums], [['20'], ['18']]);
  assert.equal(a.state, 'verified'); // not degraded by B's sessions
  assert.equal(b.state, 'verified');
});

// LOSSES T2/L12: a fix keyed on `curl` generalized to every API. A playbook is keyed on its goal.
test('T2/L12: a variant fix for one endpoint is a playbook for that endpoint only', () => {
  const vs = learn(
    sess('s1', [
      { sh: 'curl -s https://api.x.io/v1/invoices', fail: 'HTTP 410 Gone: use /v2' },
      { sh: 'curl -s https://api.x.io/v2/invoices', out: '{"invoices": []}' },
    ]),
  ).filter((v) => v.playbook.trigger === 'recover');
  assert.equal(vs.length, 1);
  const [v] = vs;
  assert.ok(v);
  assert.equal(v.playbook.goal, 'curl https://api.x.io/v1/invoices');
  assert.deepEqual(cmds(v), ['curl -s https://api.x.io/v2/invoices']);
  assert.notEqual(
    goalOf('shell', 'shell:curl', 'curl -s https://api.x.io/v1/rates'),
    v.playbook.goal,
  );
});

// LOSSES T3: no arm learned a strategy from success. Two forms of one goal that both pass: the one
// that takes under half the time is a playbook that saves; the habit is not.
test('T3: a cheaper strategy is learned from successes alone', () => {
  const events = [
    ...[1, 2, 3, 4, 5].map((i) =>
      sess(`f${i}`, [{ sh: 'pnpm vitest run', out: '120 passed', ms: 120_000 }]),
    ),
    ...[1, 2, 3].map((i) =>
      sess(`c${i}`, [{ sh: 'pnpm vitest run --changed', out: '8 passed', ms: 12_000 }]),
    ),
  ].flat();
  const vs = learn(events);
  const cheap = vs.find((v) => cmds(v)[0] === 'pnpm vitest run --changed');
  const habit = vs.find((v) => cmds(v)[0] === 'pnpm vitest run');
  assert.ok(cheap && habit);
  assert.equal(cheap.state, 'verified');
  assert.ok(saves(cheap));
  assert.ok(!saves(habit));
});

test('verify: two followed failures in a row degrade; the next pass brings it back', () => {
  const ok: Act[] = [{ sh: 'make test', out: 'ok' }];
  const bad: Act[] = [{ sh: 'make test', fail: 'make: *** [test] Error 2' }];
  const stateAfter = (acts: Act[][]) =>
    learn(acts.flatMap((a, i) => sess(`d${i}-${acts.length}`, a))).find(
      (v) => v.playbook.trigger === 'start',
    )?.state;
  assert.equal(stateAfter([ok, ok, bad, bad]), 'degraded');
  assert.equal(stateAfter([ok, ok, bad, bad, ok]), 'candidate');
});

// Real agents chain a whole exploration and its run in one call (minirepos traces, Sonnet).
test('parts: a compound call is the steps it chains', () => {
  assert.deepEqual(splitShell(`cd /r; cat A.md && python x.py 'a;b' || echo "c && d"\nls`), [
    'cd /r',
    'cat A.md',
    "python x.py 'a;b'",
    'echo "c && d"',
    'ls',
  ]);
  assert.deepEqual(shapePart('python tools/runtests.py t/a.py 2>&1 | tail -30'), {
    cmd: 'python tools/runtests.py t/a.py',
    background: false,
  });
  assert.deepEqual(shapePart('(npm run stub >/dev/null 2>&1 &)'), {
    cmd: 'npm run stub',
    background: true,
  });
});

test('parts: what the agent learned from a read is the procedure; the read and the report are not', () => {
  const run = (files: string) => [
    { sh: 'ls', out: 'CONTRIBUTING.md quill tests tools' },
    {
      sh: 'cat CONTRIBUTING.md',
      out: 'Run `python tools/build_grammar.py` after a checkout, then\n    python tools/runtests.py tests/t_a.py',
    },
    {
      sh: `cd /repo; python tools/build_grammar.py; python tools/runtests.py ${files} 2>&1 | tail -30`,
      out: 'wrote quill/_grammar.py\nRan 14 tests in 0.003s\n\nFAILED (failures=4)',
    },
    { sh: `echo '{"passed": 10, "failed": 4}' > result.json`, out: '' },
  ];
  const vs = learn([
    ...sess('q1', run('tests/t_lexer.py tests/t_if.py')),
    ...sess('q2', run('tests/t_vars.py tests/t_edge.py')),
  ]);
  const v = vs.find((x) => x.playbook.trigger === 'start');
  assert.ok(v);
  assert.equal(v.playbook.goal, 'python tools/runtests.py');
  assert.deepEqual(cmds(v), ['python tools/build_grammar.py', 'python tools/runtests.py <tests>']);
  assert.deepEqual(v.playbook.sources, ['cat CONTRIBUTING.md']);
  assert.equal(v.state, 'verified');
  assert.ok(saves(v));
});

test('parts: a runner reached its goal when tests passed, whatever else they reported', () => {
  const goals = (acts: Act[]) =>
    learn(sess(`n-${acts.length}`, acts)).map((v) => [v.playbook.goal, v.playbook.trigger]);
  // assertion failures are the code's state: the suite ran
  assert.deepEqual(
    goals([{ sh: 'node --test test/a.test.js', fail: '# tests 6\n# pass 4\n# fail 2' }]),
    [['node --test', 'start']],
  );
  // none passed (a missing token fails them all), even piped through tail: it did not run
  assert.deepEqual(
    goals([
      {
        sh: 'node --test test/a.test.js 2>&1 | tail -5',
        out: 'Error: RELAY_TOKEN is not set\n# tests 6\n# pass 0\n# fail 6',
      },
    ]),
    [],
  );
});

// V2_CORE §7.1: a step is skippable only when sessions that skipped it still passed.
test('minimality: a shorter playbook is evidenced only by sessions that skipped the extra steps', () => {
  const full: Act[] = [
    { sh: 'cat CONTRIBUTING.md', out: 'run make gen first' },
    { sh: 'make gen; make test', out: 'gen ok\nRan 5 tests in 0.1s\n\nOK' },
  ];
  const bare: Act[] = [{ sh: 'make test', out: 'Ran 5 tests in 0.1s\n\nOK' }];
  const support = (acts: Act[][]) => {
    const vs = learn(acts.flatMap((a, i) => sess(`m${i}-${acts.length}`, a)));
    const v = vs.find((x) => x.playbook.trigger === 'start' && x.playbook.steps.length === 1);
    return v?.support ?? 0;
  };
  // every passing session also ran `make gen`: nothing shows it can be left out
  assert.equal(support([full, full, full]), 0);
  // a session that skipped it and passed is evidence
  assert.equal(support([full, full, bare]), 1);
});

test('completeness: a pass that needed a step the playbook lacks is not its evidence', () => {
  const withStub: Act[] = [
    { sh: 'node --test test/a.test.js', fail: 'Error: connect ECONNREFUSED 127.0.0.1:7411' },
    { sh: '(node scripts/stub.js >/dev/null 2>&1 &); sleep 1', out: '' },
    { sh: 'node --test test/a.test.js', out: '# tests 3\n# pass 3' },
  ];
  const vs = learn([...sess('c1', withStub), ...sess('c2', withStub)]).filter(
    (v) => v.playbook.trigger === 'start',
  );
  const by = new Map(vs.map((v) => [cmds(v).join(' ; '), v.support]));
  assert.equal(by.get('node scripts/stub.js & ; node --test <tests>'), 2);
  // no start playbook says to run the tests alone with these sessions as evidence
  assert.ok(!by.get('node --test <tests>'));
});
