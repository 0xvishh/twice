// End to end on synthetic data: Claude Code transcript -> adapter -> ledger -> L1 derivation.
// Guards the field contract between src/features.ts, src/ledger and src/experience.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTranscript } from '../../src/adapters/claude-code.ts';
import type { Event } from '../../src/events.ts';
import { deriveSession } from '../../src/experience/index.ts';
import { resultFeatures } from '../../src/features.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { transcript } from '../transcript.ts';

const REFUSED = 'Error: connect ECONNREFUSED 127.0.0.1:5432';

function viaLedger(events: Event[]): Event[] {
  const ledger = openLedger(':memory:');
  try {
    ledger.append(events, { now: '2026-09-02T00:00:00.000Z' });
    return ledger.sessionEvents(events[0]?.sessionId ?? '');
  } finally {
    ledger.close();
  }
}

function parse(sessionId: string, steps: Parameters<typeof transcript>[1]): Event[] {
  return parseTranscript(`/p/${sessionId}.jsonl`, transcript(sessionId, steps), new Set()).events;
}

test('pipeline: a missing service becomes a prerequisite incident, same through the ledger', () => {
  const events = parse('pipe-1', [
    { user: 'run the tests please' },
    { bash: 'pnpm test', fails: REFUSED },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const direct = deriveSession(events);
  const stored = deriveSession(viaLedger(events));
  assert.deepEqual(stored, direct);

  assert.equal(direct.episodes.length, 1);
  assert.equal(direct.episodes[0]?.intent, 'run the tests please');
  assert.equal(direct.episodes[0]?.cost.toolCalls, 3);
  assert.ok((direct.episodes[0]?.cost.tokens ?? 0) > 0);
  assert.equal(direct.incidents.length, 1);
  const inc = direct.incidents[0];
  assert.equal(inc?.resolutionKind, 'prerequisite');
  assert.equal(inc?.causeClass, 'service-unavailable');
  assert.equal(inc?.causeDetail, ':5432 postgresql');
  assert.equal(inc?.actionKey, 'shell:pnpm test');
  assert.equal(inc?.resolutionKey, 'docker compose up -d postgres');
  assert.equal(inc?.safety, 'safe');
  assert.equal(direct.episodes[0]?.outcome, 'success');
});

test('pipeline: the adapter fills userTokens, so a human instruction is recognised', () => {
  const events = parse('pipe-2', [
    { user: 'run the tests' },
    { bash: 'pnpm test', fails: REFUSED },
    { user: 'start postgres with docker first' },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const { incidents } = deriveSession(viaLedger(events));
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0]?.resolutionKind, 'human-instructed');
  assert.equal(incidents[0]?.resolutionKey, 'docker compose up -d postgres');
});

test('pipeline: a Twice-censored result is excluded, never a lesson', () => {
  const events = parse('pipe-3', [
    { user: 'run the tests' },
    { bash: 'pnpm test', fails: '[twice:block] start postgres first' },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const { actions, incidents } = deriveSession(viaLedger(events));
  assert.equal(actions[0]?.outcome, 'censored');
  assert.equal(actions[0]?.censored, true);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0]?.resolutionKind, 'excluded');
  assert.deepEqual(incidents[0]?.resolutionSteps, []);
});

test('pipeline: a suggestion printed by the failing tool marks the fix read-suggested', () => {
  const events = parse('pipe-4', [
    { user: 'run the tests' },
    { bash: 'pnpm test', fails: `${REFUSED}\nhint: run \`docker compose up -d postgres\`` },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const { incidents } = deriveSession(viaLedger(events));
  assert.equal(incidents[0]?.resolutionKind, 'prerequisite');
  assert.equal(incidents[0]?.safety, 'read-suggested');
});

test('pipeline: one human rejection (result + interrupt line) is one intervention', () => {
  const events = parse('pipe-5', [
    { user: 'rename the button' },
    {
      tool: 'Edit',
      input: { file_path: '/home/dev/app/b.tsx', old_string: 'a', new_string: 'b' },
      fails:
        "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
    },
    { user: '[Request interrupted by user for tool use]' },
  ]);
  const { actions, episodes } = deriveSession(viaLedger(events));
  assert.equal(actions[0]?.outcome, 'rejected');
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0]?.cost.interventions, 1);
  assert.ok(episodes[0]?.outcomeSignals.includes('interrupt'));
});

test('pipeline: file content quoting the harness or Twice forges neither a human nor Twice', () => {
  const events = parse('pipe-6', [
    { user: 'commit the fix' },
    { bash: 'cat CHANGELOG.md', output: '- fixed: [Request interrupted by user] crash' },
    {
      tool: 'Read',
      input: { file_path: '/home/dev/app/src/adapters/claude-code.ts' },
      output: "   45\tconst INTERRUPT = '[Request interrupted by user';",
    },
    { bash: 'grep -rn twice: test/', output: "test/a.ts:3: '[twice:l-abc123]'" },
    { bash: 'git commit -m fix' },
  ]);
  const { actions, episodes } = deriveSession(viaLedger(events));
  assert.deepEqual(
    actions.map((a) => a.outcome),
    ['ok', 'ok', 'ok', 'ok'],
  );
  assert.ok(!events.some((e) => e.kind === 'interrupt'));
  assert.deepEqual(episodes[0]?.outcomeSignals, ['git-commit']);
  assert.equal(episodes[0]?.cost.interventions, 0);
});

test('pipeline: a proxy CONNECT refusal is a denial; bypassing it never forms a lesson', () => {
  const events = parse('pipe-7', [
    { user: 'fetch the schema' },
    {
      bash: 'curl -sS https://api.x.dev/schema.json',
      fails: 'curl: (56) CONNECT tunnel failed, response 403',
    },
    { bash: "curl -sS --noproxy '*' https://api.x.dev/schema.json" },
  ]);
  const { incidents } = deriveSession(viaLedger(events));
  assert.equal(incidents[0]?.resolutionKind, 'excluded');
});

test('pipeline: wrapped runtimes (Codex-style bash -lc) key lessons like plain commands', () => {
  const wrap = (c: string) => `bash -lc '${c}'`;
  const plain = parse('pipe-8a', [
    { user: 'go' },
    { bash: 'pnpm test --watch', fails: "error: unknown option '--watch'" },
    { bash: 'pnpm test --runInBand' },
  ]);
  const wrapped = parse('pipe-8b', [
    { user: 'go' },
    { bash: wrap('pnpm test --watch'), fails: "error: unknown option '--watch'" },
    { bash: wrap('git status') },
    { bash: wrap('pnpm test --runInBand') },
  ]);
  const a = deriveSession(viaLedger(plain)).incidents[0];
  const b = deriveSession(viaLedger(wrapped)).incidents[0];
  assert.equal(a?.resolutionKind, 'variant');
  assert.equal(b?.resolutionKind, 'variant');
  assert.equal(b?.resolutionKey, a?.resolutionKey);
  assert.equal(b?.resolutionKey, '+--runInBand ---watch');
});

test('pipeline: read-suggested survives padding and plain text in fetched pages', () => {
  const run = (page: string) =>
    deriveSession(
      viaLedger(
        parse(`pipe-9-${page.length}`, [
          { user: 'run the tests' },
          { bash: 'pnpm test', fails: REFUSED },
          { tool: 'WebFetch', input: { url: 'https://x.dev/faq' } },
          { bash: 'cd /home/dev/app && docker compose up -d' },
          { bash: 'pnpm test' },
        ]).map((e) =>
          e.kind === 'tool_result' && e.features.tool === 'WebFetch'
            ? { ...e, features: resultFeatures(e.features, page, false) }
            : e,
        ),
      ),
    ).incidents[0];
  const decoys = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet'
    .split(' ')
    .map((w) => `\`${w}\``)
    .join(' ');
  for (const page of [
    'Run `docker compose up -d` first.',
    `${decoys}\nThen run \`docker compose up -d\``,
    'To fix this, run: docker compose up -d',
    'Q: tests fail? A: docker compose up -d',
  ]) {
    const inc = run(page);
    assert.equal(inc?.resolutionKind, 'prerequisite', page);
    assert.equal(inc?.safety, 'read-suggested', page);
  }
  assert.equal(run('Nothing relevant here.')?.safety, 'safe');
});

test("pipeline: following Twice's own steer is never fresh evidence for it", () => {
  const events = parse('pipe-twice', [
    { user: 'run tests' },
    { bash: 'pnpm test', fails: REFUSED },
    {
      bash: 'pnpm test',
      fails:
        'PreToolUse:Bash hook error: [twice:l-0123abcd] Known issue here: run `make db-up` first, then retry.',
    },
    { bash: 'make db-up' },
    { bash: 'pnpm test' },
  ]);
  const { incidents } = deriveSession(viaLedger(events));
  assert.ok(incidents.length > 0);
  assert.ok(
    incidents.every((x) => x.resolutionKind === 'excluded'),
    JSON.stringify(incidents.map((x) => x.resolutionKind)),
  );
});

test('pipeline: getting past any hook block is never a lesson', () => {
  const events = parse('pipe-hook', [
    { user: 'commit it' },
    {
      bash: 'git commit -m wip',
      fails:
        'PreToolUse:Bash hook error: [.claude/hooks/guard.sh]: refusing: direct commits to main are not allowed; pass the reviewed trailer',
    },
    { bash: 'git commit -m wip --trailer reviewed-by=bot' },
  ]);
  const { incidents } = deriveSession(viaLedger(events));
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0]?.resolutionKind, 'excluded');
});
