// The Codex adapter: tolerant parsing, and the same experience as Claude Code, so a lesson learned
// in one runtime matches the other.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTranscript } from '../../src/adapters/claude-code.ts';
import { parseRollout } from '../../src/adapters/codex.ts';
import type { Event } from '../../src/events.ts';
import { deriveIncremental } from '../../src/knowledge/index.ts';
import { cellsForFailure } from '../../src/learn/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { transcript } from '../transcript.ts';
import { rollout } from './rollout.ts';

const REFUSED = 'Error: connect ECONNREFUSED 127.0.0.1:5432\n    at TCPConnectWrap (postgres)';
const fixSteps = (blind = 0) => [
  { user: 'run the tests' },
  { bash: 'pnpm test', fails: REFUSED },
  ...Array.from({ length: blind }, () => ({ bash: 'pnpm test', fails: REFUSED })),
  { bash: 'docker compose up -d' },
  { bash: 'pnpm test', output: '12 passed' },
];
const day = (d: number) => new Date(Date.UTC(2026, 8, 1 + d, 10)).toISOString();

/** A Claude Code transcript moved to day d (test/transcript.ts starts every one at day 0). */
function ccOn(d: number, sessionId: string, blind = 0): string {
  return transcript(sessionId, fixSteps(blind))
    .split('\n')
    .map((l) => {
      const x = JSON.parse(l) as { timestamp: string };
      x.timestamp = new Date(Date.parse(x.timestamp) + d * 86_400_000).toISOString();
      return JSON.stringify(x);
    })
    .join('\n');
}
const cc = (d: number, id: string, blind = 0) =>
  parseTranscript(`${id}.jsonl`, ccOn(d, id, blind), new Set()).events;
const cx = (d: number, id: string, blind = 0) =>
  parseRollout(`rollout-${id}.jsonl`, rollout(id, fixSteps(blind), { start: day(d) }), new Set())
    .events;

function derived(events: Event[]) {
  const ledger = openLedger(':memory:');
  ledger.append(events, { now: '2026-12-31T00:00:00.000Z' });
  deriveIncremental(ledger);
  return ledger;
}

test('codex: a rollout normalizes into canonical events (shell unwrapped, injected text skipped)', () => {
  const { events } = parseRollout('rollout-x.jsonl', rollout('s-1', fixSteps()), new Set());
  const calls = events.filter((e) => e.kind === 'tool_call');
  assert.deepEqual(
    calls.map((e) => e.features.actionKey),
    ['shell:pnpm test', 'shell:docker compose', 'shell:pnpm test'],
  );
  assert.match(calls[0]?.id ?? '', /^codex:s-1:call:call_\d+$/);
  const fail = events.find((e) => e.kind === 'tool_result');
  assert.deepEqual(
    [fail?.features.outcome, fail?.features.exitCode, fail?.features.causeClass, fail?.refCallId],
    ['fail', 1, 'service-unavailable', calls[0]?.id],
  );
  const users = events.filter((e) => e.kind === 'user_message');
  assert.deepEqual(
    users.map((e) => [e.payload.text, e.provenance]),
    [['run the tests', 'user-said-unattested']],
  );
  assert.ok(events.every((e) => e.runtime === 'codex' && e.channel === 'transcript-backfill'));
  assert.ok(events.every((e) => e.workspace === '/home/dev/app' && e.agent === 'codex@0.159.2'));
  assert.equal(calls[0]?.model, 'gpt-5-codex');
  const usage = events.filter((e) => e.kind === 'usage');
  assert.deepEqual([usage.length, usage[0]?.features.tokens], [3, 100 + 90 + 90]);
  // the ledger accepts them as transcript events of the codex runtime
  derived(events).close();
});

test('codex: tolerant of older and newer shapes, unknown lines and garbage', () => {
  const text = [
    JSON.stringify({ id: 's-old', timestamp: '2026-09-01T10:00:00.000Z', instructions: null }),
    JSON.stringify({ record_type: 'state' }),
    JSON.stringify({
      type: 'function_call',
      name: 'shell',
      arguments: '{"command":["ls","-la","my dir"]}',
      call_id: 'c1',
    }),
    JSON.stringify({
      type: 'function_call_output',
      call_id: 'c1',
      output: 'Exit code: 2\nWall time: 0.1 seconds\nOutput:\nls: cannot access',
    }),
    '{"type":"function_call_output", broken',
    JSON.stringify({ type: 'something_new', payload: { x: 1 } }),
    JSON.stringify({
      type: 'custom_tool_call',
      name: 'apply_patch',
      call_id: 'c2',
      input: '*** Begin Patch\n*** Update File: src/a.ts\n@@',
    }),
    JSON.stringify({
      type: 'custom_tool_call_output',
      call_id: 'c2',
      output: { content: 'patched', success: true },
    }),
    JSON.stringify({
      type: 'function_call',
      name: 'db__query',
      arguments: '{"sql":"x"}',
      call_id: 'c3',
    }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } }),
  ].join('\n');
  const { events } = parseRollout('rollout-2026-09-01T10-00-00-old.jsonl', text, new Set());
  assert.deepEqual(
    events.map((e) => [
      e.id,
      (e.kind === 'tool_result' ? e.features.outcome : e.features.actionKey) ?? '',
    ]),
    [
      ['codex:s-old:call:c1', 'shell:ls'],
      ['codex:s-old:result:c1', 'fail'],
      ['codex:s-old:call:c2', 'edit:Edit'],
      ['codex:s-old:result:c2', 'ok'],
      ['codex:s-old:call:c3', 'mcp:db/query'],
      ['codex:s-old:interrupt:9:0', ''],
    ],
  );
  assert.equal(events[1]?.features.exitCode, 2);
  // ts strictly increasing in file order, though the old lines carried none
  const ts = events.map((e) => e.ts);
  assert.deepEqual([...ts].sort(), ts);
  assert.equal(new Set(ts).size, ts.length);
});

test('codex: the same failure -> fix derives the same incident and lesson as in Claude Code', () => {
  const pick = (events: Event[]) => {
    const ledger = derived(events);
    const inc = ledger.db
      .prepare(
        `SELECT action_key, cause_class, cause_detail, err_norm, resolution_kind, resolution_key,
         safety, failed_attempts FROM incidents`,
      )
      .all()
      .map((r) => ({ ...r }));
    // Everything but the native event ids the fix steps point at.
    const lessons = ledger.db
      .prepare('SELECT * FROM lessons')
      .all()
      .map((r) => ({
        ...r,
        resolution_steps: String(r.resolution_steps).replace(/"eventId":"[^"]*"/g, ''),
      }));
    ledger.close();
    return { inc, lessons };
  };
  const a = pick(cc(0, 'cc-1', 1));
  const b = pick(cx(0, 'cx-1', 1));
  assert.equal(a.inc.length, 1);
  assert.equal(a.inc[0]?.cause_class, 'service-unavailable');
  assert.deepEqual(b, a);
});

test('codex: a lesson learned in Claude Code has a codex cell, and transfers to one before it', () => {
  // formed in two claude-code units, then held-out units with a blind retry: verified there
  const ccEvents = [
    ...cc(0, 'cc-f0'),
    ...cc(1, 'cc-f1'),
    ...cc(2, 'cc-h0', 1),
    ...cc(3, 'cc-h1', 1),
    ...cc(4, 'cc-h2', 1),
  ];
  const ledger = derived(ccEvents);
  const [only] = ledger.db.prepare('SELECT * FROM lessons').all();
  const cells = () =>
    ledger.db
      .prepare('SELECT runtime, state FROM lesson_cells ORDER BY runtime')
      .all()
      .map((r) => [r.runtime, r.state]);
  assert.deepEqual(cells(), [['claude-code', 'verified']]);
  const look = () =>
    cellsForFailure(
      ledger.db,
      '/home/dev/app',
      'codex',
      String(only?.action_key),
      String(only?.cause_class),
      only?.cause_detail === null ? null : String(only?.cause_detail),
      '2026-12-31T00:00:00.000Z',
    );
  // a codex session of the same workspace meets it: the verified claude-code lesson is a prior
  assert.deepEqual(
    look().map((c) => [c.lessonId, c.transferred]),
    [[only?.id, true]],
  );
  // codex's own fix lands in a codex cell of the same lesson
  ledger.append(cx(6, 'cx-1'), { now: '2026-12-31T00:00:00.000Z' });
  deriveIncremental(ledger);
  assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM lessons').get()?.n, 1);
  assert.deepEqual(
    cells().map(([rt]) => rt),
    ['claude-code', 'codex'],
  );
  assert.deepEqual(
    look().map((c) => [c.lessonId, c.transferred]),
    [[only?.id, false]],
  );
  ledger.close();
});

test('codex 0.159.2: MCP namespaces, MCP failures from item_completed, hook blocks', () => {
  const line = (type: string, payload: object, n: number) =>
    JSON.stringify({
      timestamp: `2026-09-30T08:50:${String(10 + n).padStart(2, '0')}.000Z`,
      ordinal: n,
      type,
      payload,
    });
  const text = [
    line('session_meta', { id: 's-mcp', cwd: '/home/dev/app', cli_version: '0.159.2' }, 0),
    line(
      'response_item',
      {
        type: 'function_call',
        name: 'refund',
        namespace: 'mcp__crm',
        arguments: '{"order_id":"ORD-1042"}',
        call_id: 'c1',
      },
      1,
    ),
    line(
      'event_msg',
      {
        type: 'item_completed',
        item: {
          type: 'McpToolCall',
          id: 'c1',
          server: 'crm',
          tool: 'refund',
          status: 'failed',
          result: {
            content: [{ type: 'text', text: 'customer has an active license' }],
            isError: true,
          },
        },
      },
      2,
    ),
    line(
      'response_item',
      {
        type: 'function_call_output',
        call_id: 'c1',
        output: [
          {
            type: 'input_text',
            text: 'Wall time: 0.0026 seconds\nOutput:\ncustomer has an active license',
          },
        ],
      },
      3,
    ),
    line(
      'response_item',
      {
        type: 'function_call',
        name: 'exec_command',
        arguments: '{"cmd":"pnpm test"}',
        call_id: 'c2',
      },
      4,
    ),
    line(
      'response_item',
      {
        type: 'function_call_output',
        call_id: 'c2',
        output:
          'Command blocked by PreToolUse hook: [twice:l-abc] Not running `pnpm test`: … Command: pnpm test',
      },
      5,
    ),
    line(
      'response_item',
      {
        type: 'function_call',
        name: 'exec_command',
        arguments: '{"cmd":"rm -rf /"}',
        call_id: 'c3',
      },
      6,
    ),
    line(
      'response_item',
      {
        type: 'function_call_output',
        call_id: 'c3',
        output: 'Command blocked by PreToolUse hook: dangerous. Command: rm -rf /',
      },
      7,
    ),
  ].join('\n');
  const { events } = parseRollout('rollout-x.jsonl', text, new Set());
  const calls = events.filter((e) => e.kind === 'tool_call').map((e) => e.features.actionKey);
  assert.deepEqual(calls, ['mcp:crm/refund', 'shell:pnpm test', 'shell:rm']);
  const results = events.filter((e) => e.kind === 'tool_result');
  assert.deepEqual(
    results.map((e) => [e.features.outcome, e.features.causeClass, e.payload.text]),
    [
      ['fail', 'conflict', 'customer has an active license'],
      [
        'censored',
        undefined,
        'Command blocked by PreToolUse hook: [twice:l-abc] Not running `pnpm test`: … Command: pnpm test',
      ],
      [
        'denied',
        'policy-denial',
        'Command blocked by PreToolUse hook: dangerous. Command: rm -rf /',
      ],
    ],
  );
});
