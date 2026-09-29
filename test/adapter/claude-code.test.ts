import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTranscript, workspaceOf } from '../../src/adapters/claude-code.ts';
import { FEAT_VER } from '../../src/events.ts';
import { deriveSession } from '../../src/experience/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { digest } from '../../src/text.ts';
import { transcript } from '../transcript.ts';

const NOW = '2026-09-02T00:00:00.000Z';
const parse = (text: string, file = '/p/-home-dev-app/s1.jsonl', seen = new Set<string>()) =>
  parseTranscript(file, text, seen).events;

const line = (o: Record<string, unknown>) =>
  JSON.stringify({ sessionId: 's1', timestamp: '2026-09-01T10:00:00.000Z', ...o });

test('canonical v2 events: ids, provenance, channel, stream, features', () => {
  const events = parse(
    transcript('s1', [
      { user: 'please fix the health check' },
      { bash: "bash -lc 'pnpm test'", fails: 'Error: connect ECONNREFUSED 127.0.0.1:5432' },
    ]),
  );
  assert.deepEqual(
    events.map((e) => e.kind),
    ['user_message', 'usage', 'tool_call', 'usage', 'tool_result'],
  );
  const [user, usage, call, usage2, result] = events;
  for (const e of events) {
    assert.equal(e.runtime, 'claude-code');
    assert.equal(e.channel, 'transcript-backfill');
    assert.equal(e.stream, 'main');
    assert.equal(e.sessionId, 's1');
    assert.equal(e.featVer, FEAT_VER);
    assert.equal(e.workspace, '/home/dev/app'); // no .git anywhere above: the cwd itself
    assert.equal(e.agent, 'claude-code@2.1.284');
  }
  assert.match(user?.id ?? '', /^claude-code:s1:user:u-\d+:0$/);
  assert.equal(user?.provenance, 'user-said-unattested');
  assert.equal(user?.actor, 'user');
  assert.deepEqual(
    user?.features.userTokens,
    ['fix', 'health', 'check'].map((t) => digest(t)), // 'please' is generic
  );
  // one usage event per line; derivation keeps the max per message id
  assert.match(usage?.id ?? '', /^claude-code:s1:usage:msg-\d+:a-\d+$/);
  assert.notEqual(usage?.id, usage2?.id);
  assert.equal(usage?.features.messageId, usage2?.features.messageId);
  assert.equal(usage?.features.tokens, 200);
  assert.equal(deriveSession(events).episodes[0]?.cost.tokens, 200); // counted once
  assert.equal(usage?.model, 'm');
  assert.match(call?.id ?? '', /^claude-code:s1:call:toolu-\d+$/);
  assert.equal(call?.provenance, 'agent-action');
  assert.equal(call?.features.actionKey, 'shell:pnpm test');
  assert.equal(result?.id, call?.id.replace(':call:', ':result:'));
  assert.equal(result?.refCallId, call?.id);
  assert.equal(result?.provenance, 'observed-outcome');
  assert.equal(result?.actor, 'tool');
  assert.equal(result?.features.outcome, 'fail');
  assert.equal(result?.features.causeClass, 'service-unavailable');
  assert.equal(result?.features.causeDetail, ':5432 postgresql');
  assert.equal(result?.features.testFailed, false);
});

test('usage: one event per line, the max per message id is taken at derivation', () => {
  const usage = (output_tokens: number) => ({ id: 'msg_1', usage: { output_tokens } });
  const lines = [
    line({ type: 'user', uuid: 'u1', message: { content: 'go' } }),
    line({ type: 'assistant', uuid: 'a1', message: usage(5) }),
    line({ type: 'assistant', uuid: 'a2', message: usage(50) }),
    line({ type: 'assistant', uuid: 'a3', message: usage(20) }),
  ];
  const events = parse(lines.join('\n'));
  assert.deepEqual(
    events.filter((e) => e.kind === 'usage').map((e) => [e.id, e.features.tokens]),
    [
      ['claude-code:s1:usage:msg_1:a1', 5],
      ['claude-code:s1:usage:msg_1:a2', 50],
      ['claude-code:s1:usage:msg_1:a3', 20],
    ],
  );
  // Ingesting while the message is still being written, then again, equals one ingest.
  const tokens = (chunks: string[][]) => {
    const ledger = openLedger(':memory:');
    for (const c of chunks) ledger.append(parse(c.join('\n')), { now: NOW });
    const cost = deriveSession(ledger.sessionEvents('s1')).episodes[0]?.cost.tokens;
    ledger.close();
    return cost;
  };
  assert.equal(tokens([lines]), 50);
  assert.equal(tokens([lines.slice(0, 2), lines]), 50);
});

test('a hook deny carrying the [twice:…] marker is censored; without it, denied', () => {
  const events = parse(
    transcript('s1', [
      {
        bash: 'pnpm test',
        fails:
          'PreToolUse:Bash hook error: [twice:l-1a2b3c] Known issue here: run `docker compose up -d`',
      },
      { bash: 'rm -rf build', fails: 'PreToolUse:Bash hook error: blocked by company policy' },
    ]),
  );
  const results = events.filter((e) => e.kind === 'tool_result');
  assert.equal(results[0]?.features.outcome, 'censored');
  assert.equal(results[0]?.features.causeClass, undefined);
  assert.equal(results[0]?.features.textTokens, undefined); // Twice never suggests to itself
  assert.equal(results[1]?.features.outcome, 'denied');
  assert.equal(results[1]?.features.causeClass, 'policy-denial');
});

test('subagent prompts are never user text; subagent files are their own stream', () => {
  const events = parse(
    transcript('s1', [{ user: 'Always use pnpm, not npm' }, { bash: 'ls' }], { sidechain: true }),
    '/p/-home-dev-app/s1/subagents/agent-x.jsonl',
  );
  assert.ok(events.length > 0);
  assert.ok(!events.some((e) => e.kind === 'user_message'));
  assert.ok(events.every((e) => e.stream === 'agent-x' && e.sidechain));

  // A subagent file whose lines lack isSidechain is still a sidechain: its prompt never opens an
  // episode or instructs a fix.
  const main = parse(
    transcript('s1', [
      { user: 'run the tests' },
      { bash: 'pnpm test', fails: 'Error: connect ECONNREFUSED 127.0.0.1:5432' },
      { bash: 'pnpm test --pool=forks' },
    ]),
  );
  // the subagent starts between the failure (10:03) and the fix (10:05)
  const sub = parse(
    transcript('s1', [{ user: 'Try vitest with --pool=forks.' }, { bash: 'ls' }]),
    '/p/-home-dev-app/s1/subagents/agent-x.jsonl',
  ).map((e) => ({ ...e, ts: '2026-09-01T10:03:30.000Z' }));
  assert.ok(sub.length > 0);
  assert.ok(!sub.some((e) => e.kind === 'user_message'));
  assert.ok(sub.every((e) => e.stream === 'agent-x' && e.sidechain));
  const { episodes, incidents } = deriveSession([...main, ...sub]);
  assert.equal(episodes.length, 1);
  assert.equal(incidents[0]?.resolutionKind, 'variant');
});

test("Twice's own [twice:…] text in a user line is not a human message", () => {
  const events = parse(
    [
      line({ type: 'user', uuid: 'u1', message: { content: 'run the tests' } }),
      line({
        type: 'user',
        uuid: 'u2',
        message: {
          content: [
            {
              type: 'text',
              text: '[twice:l-1] Known issue here: resolved by: `docker compose up -d`. Then retry.',
            },
          ],
        },
      }),
    ].join('\n'),
  );
  assert.deepEqual(
    events.map((e) => e.id),
    ['claude-code:s1:user:u1:0'],
  );
});

test('tool output quoting the interrupt string is not an interrupt', () => {
  const result = (text: string, isError: boolean) =>
    line({
      type: 'user',
      uuid: `r${Number(isError)}`,
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: `toolu_${Number(isError)}`,
            is_error: isError,
            content: text,
          },
        ],
      },
    });
  const events = parse(
    [
      result('     1\t// [Request interrupted by user for tool use]', false),
      result('Exit code 1\n- fixed: [Request interrupted by user] crash', true),
    ].join('\n'),
  );
  assert.deepEqual(
    events.map((e) => [e.kind, e.features.outcome]),
    [
      ['tool_result', 'ok'],
      ['tool_result', 'fail'],
    ],
  );
});

test('injected lines, meta lines and interrupts', () => {
  const events = parse(
    [
      line({ type: 'user', uuid: 'm', isMeta: true, message: { content: 'meta' } }),
      line({
        type: 'user',
        uuid: 'c',
        message: { content: '<command-name>/clear</command-name>' },
      }),
      line({ type: 'user', uuid: 'v', message: { content: 'Caveat: generated by the harness' } }),
      line({ type: 'user', uuid: 'i', message: { content: '[Request interrupted by user]' } }),
      line({
        type: 'user',
        uuid: 'r',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_9',
              is_error: true,
              content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
            },
          ],
        },
      }),
    ].join('\n'),
  );
  assert.deepEqual(
    events.map((e) => [e.kind, e.id]),
    [
      ['interrupt', 'claude-code:s1:interrupt:i:0'],
      ['tool_result', 'claude-code:s1:result:toolu_9'],
      ['interrupt', 'claude-code:s1:interrupt:r:0'],
    ],
  );
  assert.equal(events[1]?.features.outcome, 'rejected');
  assert.equal(events[0]?.provenance, 'user-said-unattested');
});

test('resumed-session copies dedupe; partial lines are skipped', () => {
  const seen = new Set<string>();
  const original = transcript('s1', [{ user: 'fix the build' }, { bash: 'pnpm build' }]);
  const first = parse(original, '/p/x/s1.jsonl', seen);
  assert.ok(first.length > 0);
  // A resumed session copies the old lines, then continues.
  const resumed = `${original}\n${transcript('s2', [{ user: 'now run the tests' }])}\n{"type":"user","uuid":`;
  const second = parse(resumed, '/p/x/s2.jsonl', seen);
  assert.deepEqual(
    second.map((e) => e.kind),
    ['user_message'],
  );
  assert.equal(second[0]?.sessionId, 's2');
});

test('native ids that could forge a canonical id are rejected', () => {
  const events = parse(
    [
      line({ type: 'user', uuid: 'x:call:y', message: { content: 'hello there' } }),
      line({
        type: 'user',
        uuid: 'ok1',
        sessionId: 's1:call:z',
        message: { content: 'hello there' },
      }),
      line({
        type: 'assistant',
        uuid: 'ok2',
        message: { content: [{ type: 'tool_use', id: 'a:b', name: 'Bash', input: {} }] },
      }),
      line({ type: 'user', uuid: 'ok3', message: { content: 'hello there' } }),
    ].join('\n'),
  );
  assert.deepEqual(
    events.map((e) => e.id),
    ['claude-code:s1:user:ok3:0'],
  );
});

test('workspace is the git toplevel of cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'twice-ws-'));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'pkg', 'src'), { recursive: true });
  assert.equal(workspaceOf(join(root, 'pkg', 'src')), root);
  const events = parse(transcript('s1', [{ bash: 'ls' }], { cwd: join(root, 'pkg') }));
  assert.ok(events.every((e) => e.workspace === root));
  assert.equal(workspaceOf('relative/dir'), 'relative/dir');
});

test('a human message quoting a [twice:…] marker mid-sentence is still the human', () => {
  const events = parse(
    [
      line({ type: 'user', uuid: 'u1', message: { content: 'run the tests' } }),
      line({
        type: 'user',
        uuid: 'u2',
        message: { content: 'no, that [twice:l-1a2b] hint is wrong, never run docker here' },
      }),
    ].join('\n'),
  );
  assert.deepEqual(
    events.map((e) => e.id),
    ['claude-code:s1:user:u1:0', 'claude-code:s1:user:u2:0'],
  );
  assert.equal(events[1]?.features.correction, true);
  assert.equal(events[1]?.features.outcome, undefined);
  assert.equal(deriveSession(events).episodes.length, 2);
});
