import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  defaultGeminiRoot,
  findGeminiSessions,
  parseGeminiSession,
} from '../../src/adapters/gemini.ts';
import type { Event } from '../../src/events.ts';
import { openLedger } from '../../src/ledger/index.ts';

// Synthetic lines in the shape Gemini CLI 0.62 writes (see the header of src/adapters/gemini.ts).
const SID = '11111111-2222-4333-8444-555555555555';
const WS = '/home/dev/app';
const T0 = Date.parse('2026-09-01T10:00:00.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const ctx = (text: string) => `<hook_context>${text}</hook_context>`;

type Call = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  response: Record<string, unknown>;
  status?: string;
  displayName?: string;
};

const meta = () => ({
  sessionId: SID,
  projectHash: 'abc123',
  startTime: at(0),
  lastUpdated: at(0),
  kind: 'main',
});
const sessionContext = () => ({
  $set: {
    messages: [
      {
        id: 'ctx0',
        timestamp: at(0),
        type: 'user',
        content: [
          {
            text: `<session_context>\nThis is the Gemini CLI.\n- **Workspace Directories:**\n  - ${WS}\n- **Directory Structure:**\n</session_context>`,
          },
        ],
      },
    ],
    lastUpdated: at(0),
  },
});
const user = (id: string, s: number, text: string) => ({
  id,
  timestamp: at(s),
  type: 'user',
  content: [{ text: `${ctx('session ctx')}\n\n${text}` }, { text: ctx('prompt ctx') }],
  displayContent: [{ text: `${ctx('session ctx')}\n\n${text}` }],
});
const tokens = { input: 1000, output: 20, cached: 400, thoughts: 5, tool: 0, total: 1025 };
/** A gemini record as first written (no toolCalls) and again once its calls ran. */
const gemini = (id: string, s: number, calls: Call[]) => {
  const rec = {
    id,
    timestamp: at(s),
    type: 'gemini',
    content: '',
    tokens,
    model: 'gemini-2.5-pro',
  };
  return [
    rec,
    { $set: { lastUpdated: at(s) } },
    {
      ...rec,
      toolCalls: calls.map((c) => ({
        id: c.id,
        name: c.name,
        args: c.args,
        result: [{ functionResponse: { id: c.id, name: c.name, response: c.response } }],
        status: c.status ?? ('error' in c.response ? 'error' : 'success'),
        timestamp: at(s + 1),
        displayName: c.displayName ?? 'Shell',
      })),
    },
  ];
};
const shell = (id: string, command: string, output: string, exit = 0): Call => ({
  id,
  name: 'run_shell_command',
  args: { command },
  response: {
    output: `<untrusted_context>\nOutput: ${output}\n${exit ? `Exit Code: ${exit}\n` : ''}Process Group PGID: 4242\n</untrusted_context>`,
  },
});
const blocked = (id: string, reason: string): Call => ({
  id,
  name: 'run_shell_command',
  args: { command: 'rm -rf build' },
  response: { error: `Tool execution blocked: ${reason}` },
});
const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n');
const parse = (lines: unknown[], seen = new Set<string>()) =>
  parseGeminiSession('session-x.jsonl', jsonl([meta(), sessionContext(), ...lines]), seen).events;
const byId = (events: Event[], id: string) => {
  const e = events.find((x) => x.id === `gemini:${SID}:${id}`);
  assert.ok(e, `missing ${id}`);
  return e;
};

test('shell: a non-zero Exit Code fails with its cause even though status is success', () => {
  const events = parse([
    user('u1', 1, 'run the tests'),
    ...gemini('g1', 2, [
      shell('c1', 'pnpm test', 'Error: connect ECONNREFUSED 127.0.0.1:5432', 1),
      shell('c2', 'docker compose up -d', 'Started'),
    ]),
  ]);
  const r1 = byId(events, 'result:c1');
  assert.equal(r1.refCallId, `gemini:${SID}:call:c1`);
  assert.equal(r1.payload.text, 'Exit code 1\nError: connect ECONNREFUSED 127.0.0.1:5432');
  assert.equal(r1.features.outcome, 'fail');
  assert.equal(r1.features.exitCode, 1);
  assert.equal(r1.features.causeClass, 'service-unavailable');
  assert.equal(r1.features.causeDetail, ':5432 postgresql');
  assert.equal(r1.ts, at(3));
  const c1 = byId(events, 'call:c1');
  assert.equal(c1.features.actionKey, 'shell:pnpm test');
  assert.deepEqual(c1.payload, { input: { command: 'pnpm test' }, tool: 'run_shell_command' });
  assert.equal(c1.model, 'gemini-2.5-pro');
  assert.equal(c1.ts, at(2));
  const r2 = byId(events, 'result:c2');
  assert.equal(r2.features.outcome, 'ok');
  assert.equal(r2.payload.text, 'Started');
  for (const e of events) {
    assert.equal(e.runtime, 'gemini');
    assert.equal(e.channel, 'transcript-backfill');
    assert.equal(e.workspace, WS);
    assert.equal(e.stream, 'main');
    assert.equal(e.sidechain, false);
    assert.equal(e.agent, undefined);
  }
  // Record order, each result right after its call.
  assert.deepEqual(
    events.map((e) => e.id.split(':').slice(2).join(':')),
    ['user:u1', 'call:c1', 'result:c1', 'call:c2', 'result:c2', 'usage:g1'],
  );
});

test('a gemini record written twice yields each event once; seen dedupes across files', () => {
  const lines = [user('u1', 1, 'go'), ...gemini('g1', 2, [shell('c1', 'ls', 'a.txt')])];
  const seen = new Set<string>();
  const events = parse(lines, seen);
  const ids = events.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(events.filter((e) => e.kind === 'usage').length, 1);
  assert.equal(events.filter((e) => e.kind === 'tool_call').length, 1);
  assert.deepEqual(parse(lines, seen), []);
});

test('user text: hook context stripped, session context and Twice text skipped', () => {
  const events = parse([
    user('u1', 1, 'please fix the build'),
    { id: 'u2', timestamp: at(2), type: 'user', content: [{ text: ctx('only twice') }] },
    { id: 'u3', timestamp: at(3), type: 'user', content: [{ text: '[twice:lesson] db first' }] },
    {
      id: 'u4',
      timestamp: at(4),
      type: 'user',
      content: [{ functionResponse: { id: 'c1', name: 'x', response: { output: 'y' } } }],
    },
  ]);
  assert.deepEqual(
    events.map((e) => [e.kind, e.payload.text]),
    [['user_message', 'please fix the build']],
  );
  const u = byId(events, 'user:u1');
  assert.equal(u.provenance, 'user-said-unattested');
  assert.equal(u.actor, 'user');
  assert.ok(u.features.userTokens?.length);
});

test('hook blocks: a Twice deny is censored, any other hook block is denied', () => {
  const events = parse([
    ...gemini('g1', 1, [
      blocked('c1', '[twice:policy:p1] run the migration first'),
      blocked('c2', 'company policy forbids this'),
    ]),
  ]);
  const twice = byId(events, 'result:c1');
  assert.equal(twice.features.outcome, 'censored');
  const other = byId(events, 'result:c2');
  assert.equal(other.features.outcome, 'denied');
  assert.match(String(other.payload.text), /^PreToolUse:Bash hook error: Tool execution blocked:/);
});

test('MCP: name mapped via displayName, error text extracted', () => {
  const inner = [
    {
      functionResponse: {
        name: 'refund',
        response: {
          content: [{ type: 'text', text: 'refund failed: order locked' }],
          isError: true,
        },
      },
    },
  ];
  const events = parse([
    ...gemini('g1', 1, [
      {
        id: 'c1',
        name: 'mcp_crm_tools_refund',
        displayName: 'refund (crm_tools MCP Server)',
        args: { order: '42' },
        response: {
          error: `MCP tool 'refund' reported tool error for function call: {"name":"refund"} with response: ${JSON.stringify(inner)}`,
        },
      },
      {
        id: 'c2',
        name: 'mcp_crm_lookup',
        displayName: 'weird',
        args: {},
        response: { output: '<untrusted_context>\nfound\n</untrusted_context>' },
      },
    ]),
  ]);
  const call = byId(events, 'call:c1');
  assert.equal(call.features.tool, 'mcp__crm_tools__refund');
  assert.equal(call.features.actionKey, 'mcp:crm_tools/refund');
  const res = byId(events, 'result:c1');
  assert.equal(res.payload.text, 'refund failed: order locked');
  assert.equal(res.features.outcome, 'fail');
  assert.equal(byId(events, 'call:c2').features.actionKey, 'mcp:crm/lookup');
  assert.equal(byId(events, 'result:c2').payload.text, 'found');
});

test('file tools map to Claude Code tools', () => {
  const events = parse([
    ...gemini('g1', 1, [
      {
        id: 'c1',
        name: 'read_file',
        args: { absolute_path: '/home/dev/app/a.ts' },
        response: { output: 'x' },
      },
      {
        id: 'c2',
        name: 'write_file',
        args: { file_path: 'b.ts', content: 'hi' },
        response: { output: 'ok' },
      },
      {
        id: 'c3',
        name: 'replace',
        args: { file_path: 'b.ts', old_string: 'hi', new_string: 'yo' },
        response: { output: 'ok' },
      },
      { id: 'c:4', name: 'read_file', args: {}, response: { output: 'ok' } },
    ]),
  ]);
  assert.equal(byId(events, 'call:c1').features.actionKey, 'read:Read');
  assert.equal(byId(events, 'call:c2').features.actionKey, 'write:Write');
  assert.equal(byId(events, 'call:c3').features.actionKey, 'edit:Edit');
  assert.equal(byId(events, 'call:c3').features.diffChars, 4);
  assert.equal(events.filter((e) => e.kind === 'tool_call').length, 3);
});

test('usage: one event per record, cached input at 10%', () => {
  const events = parse([...gemini('g1', 1, [])]);
  const u = byId(events, 'usage:g1');
  assert.equal(u.features.messageId, 'g1');
  assert.equal(u.features.tokens, 1000 - 400 + 40 + 20 + 5);
  assert.equal(u.model, 'gemini-2.5-pro');
});

test('no valid session id: nothing', () => {
  const text = jsonl([{ ...meta(), sessionId: 'a:b' }, user('u1', 1, 'hi')]);
  assert.deepEqual(parseGeminiSession('f', text).events, []);
});

test('finds chats/session-*.jsonl under the root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'twice-gemini-'));
  mkdirSync(join(root, 'proj', 'chats'), { recursive: true });
  writeFileSync(join(root, 'proj', 'chats', 'session-2026-09-01T10-00-bbbb.jsonl'), '');
  writeFileSync(join(root, 'proj', 'chats', 'session-2026-09-01T09-00-aaaa.jsonl'), '');
  writeFileSync(join(root, 'proj', 'chats', 'notes.jsonl'), '');
  writeFileSync(join(root, 'proj', 'session-x.jsonl'), '');
  assert.deepEqual(await findGeminiSessions(root), [
    join(root, 'proj', 'chats', 'session-2026-09-01T09-00-aaaa.jsonl'),
    join(root, 'proj', 'chats', 'session-2026-09-01T10-00-bbbb.jsonl'),
  ]);
  const saved = process.env.GEMINI_CLI_HOME;
  process.env.GEMINI_CLI_HOME = '/x';
  try {
    assert.equal(defaultGeminiRoot(), '/x/.gemini/tmp');
  } finally {
    if (saved === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = saved;
  }
});

test('parsed events append to the ledger', () => {
  // 'codex' until the ledger accepts runtime 'gemini'.
  const text = jsonl([
    meta(),
    sessionContext(),
    user('u1', 1, 'run the tests'),
    ...gemini('g1', 2, [shell('c1', 'pnpm test', 'Error: connect ECONNREFUSED 127.0.0.1:5432', 1)]),
  ]);
  const { events } = parseGeminiSession('f', text, new Set(), 'codex');
  assert.ok(events.every((e) => e.runtime === 'codex' && e.id.startsWith(`codex:${SID}:`)));
  const ledger = openLedger(join(mkdtempSync(join(tmpdir(), 'twice-gemini-')), 'twice.db'));
  const now = '2026-09-01T12:00:00.000Z';
  assert.equal(ledger.append(events, { now }), events.length);
  assert.equal(ledger.append(events, { now }), 0);
  assert.deepEqual(ledger.allSessions(), [SID]);
  ledger.close();
});
