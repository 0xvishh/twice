// Codex CLI and Gemini CLI through Twice's hook: their native hook JSON (the exact shapes captured
// from Codex 0.159.2 and Gemini CLI 0.62.0 runs, synthetic values), their own session logs ingested
// at the turn's end, a hint after a failure and a deny before a repeat, in their native output.

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runHook } from '../../src/hook.ts';
import { holdout } from '../../src/intervene/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { rollout } from '../surface/rollout.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-agents-'));
const env = { CODEX_HOME: join(tmp, 'codex'), GEMINI_CLI_HOME: join(tmp, 'gemini-home') };
const saved: Record<string, string | undefined> = {};
before(() => {
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const CWD = '/home/dev/app';
const FAIL = 'error: unknown option --fix';
const day = (n: number) => `2026-09-0${n}T10:00:00.000Z`;
const uuid = (n: number) => `01a0f17e-ebd3-70a2-a80a-8674${String(n).padStart(8, '0')}`;

/** The lint lesson's id, once learned (a variant: nothing a local probe could see). */
function lessonId(db: string): string {
  const l = openLedger(db);
  const r = l.db.prepare("SELECT id FROM lessons WHERE action_key = 'shell:pnpm lint'").get();
  l.close();
  return String(r?.id ?? '');
}

/** A session id this lesson's 10% holdout leaves alone (the deny is deterministic per id). */
const treatedSid = (lesson: string, from: number) => {
  for (let n = from; ; n++) if (!holdout(uuid(n), lesson)) return uuid(n);
};

test('codex: a failure read from the rollout gets the hint; a repeat is denied before it runs', async () => {
  const db = join(tmp, 'codex-twice.db');
  const run = (event: string, input: object, now: string) =>
    runHook(event, JSON.stringify(input), { now, ledgerPath: db, runtime: 'codex' });
  const fileOf = (sid: string, d: number) => {
    const dir = join(env.CODEX_HOME, 'sessions', '2026', '09', `0${d}`);
    mkdirSync(dir, { recursive: true });
    return join(dir, `rollout-2026-09-0${d}T10-00-00-${sid}.jsonl`);
  };
  const common = (sid: string, file: string) => ({
    session_id: sid,
    turn_id: `${sid.slice(0, 20)}-turn`,
    transcript_path: file,
    cwd: CWD,
    model: 'gpt-5.5',
    permission_mode: 'bypassPermissions',
  });
  const steps = [
    { user: 'lint the code' },
    { bash: 'pnpm lint --fix', fails: FAIL },
    { bash: 'pnpm lint --write' },
  ];

  // Session 1: the failure and its fix, learned from the rollout at Stop.
  const s1 = uuid(1);
  const f1 = fileOf(s1, 1);
  writeFileSync(f1, `${rollout(s1, steps, { cwd: CWD, start: day(1) })}\n`);
  assert.equal(
    await run(
      'Stop',
      { ...common(s1, f1), hook_event_name: 'Stop', stop_hook_active: false },
      day(1),
    ),
    '',
  );
  const lesson = lessonId(db);
  assert.ok(lesson, 'a lesson was learned from the rollout');

  // Session 2: PostToolUse fires for the non-zero exit with the output alone; the rollout's
  // item_completed (already written) says it failed.
  const s2 = uuid(2);
  const f2 = fileOf(s2, 2);
  const lines = rollout(s2, steps, { cwd: CWD, start: day(2) }).split('\n');
  const callId = String(
    JSON.parse(lines.find((l) => l.includes('"function_call"')) ?? '{}').payload.call_id,
  );
  const cut = lines.findIndex((l) => l.includes('"function_call_output"'));
  writeFileSync(f2, `${lines.slice(0, cut).join('\n')}\n`);
  const post = await run(
    'PostToolUse',
    {
      ...common(s2, f2),
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'pnpm lint --fix' },
      tool_response: `${FAIL}\n`,
      tool_use_id: callId,
    },
    day(2),
  );
  const hint = JSON.parse(post) as { hookSpecificOutput: Record<string, string> };
  assert.equal(hint.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(
    hint.hookSpecificOutput.additionalContext ?? '',
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `pnpm lint` fails with flag-or-syntax\. Resolved in 1 session by: `pnpm lint --write` instead\./,
  );
  appendFileSync(f2, `${lines.slice(cut).join('\n')}\n`);
  await run(
    'Stop',
    { ...common(s2, f2), hook_event_name: 'Stop', stop_hook_active: false },
    day(2),
  );

  // Session 3: it failed on the first try in both sessions here: denied in Claude Code's shape,
  // which Codex takes as is (its model sees "Command blocked by PreToolUse hook: <reason>").
  const s3 = treatedSid(lesson, 3);
  const pre = await run(
    'PreToolUse',
    {
      ...common(s3, fileOf(s3, 3)),
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'pnpm lint --fix' },
      tool_use_id: 'call_mock_1',
    },
    day(3),
  );
  const deny = JSON.parse(pre) as { hookSpecificOutput: Record<string, string> };
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    deny.hookSpecificOutput.permissionDecisionReason ?? '',
    /Not running `pnpm lint`: it failed with flag-or-syntax on the first try in each of the last 2 sessions/,
  );

  // A successful call's PostToolUse is just recorded; a forged transcript path is never read.
  assert.equal(
    await run(
      'PostToolUse',
      {
        ...common(s3, '/tmp/forged.jsonl'),
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm lint --write' },
        tool_response: 'ok',
        tool_use_id: 'call_mock_2',
      },
      day(3),
    ),
    '',
  );
  const l = openLedger(db);
  const runtimes = l.db
    .prepare('SELECT DISTINCT runtime FROM events')
    .all()
    .map((r) => r.runtime);
  l.close();
  assert.deepEqual(runtimes, ['codex']);
});

// ---------------------------------------------------------------------------------------------

type GemCall = { id: string; command: string; exit?: number; output: string };

/** A Gemini CLI session log in the shape 0.62 writes (meta, $set patches, records by id). */
function geminiLog(sid: string, t0: string, prompt: string, calls: GemCall[]): string {
  const at = (s: number) => new Date(Date.parse(t0) + s * 1000).toISOString();
  const out: object[] = [
    { sessionId: sid, projectHash: 'p', startTime: at(0), lastUpdated: at(0), kind: 'main' },
    {
      $set: {
        messages: [
          {
            id: 'ctx0',
            timestamp: at(0),
            type: 'user',
            content: [
              {
                text: `<session_context>\n- **Workspace Directories:**\n  - ${CWD}\n</session_context>`,
              },
            ],
          },
        ],
      },
    },
    { id: `u-${sid.slice(0, 8)}`, timestamp: at(1), type: 'user', content: [{ text: prompt }] },
  ];
  calls.forEach((c, i) => {
    const rec = {
      id: `g${i}-${sid.slice(0, 8)}`,
      timestamp: at(2 + i),
      type: 'gemini',
      content: '',
      model: 'gemini-2.5-pro',
      tokens: { input: 1000, output: 20, cached: 100, thoughts: 0, tool: 0, total: 1020 },
    };
    const body = `<untrusted_context>\nOutput: ${c.output}\n${c.exit ? `Exit Code: ${c.exit}\n` : ''}Process Group PGID: 42\n</untrusted_context>`;
    out.push(rec, {
      ...rec,
      toolCalls: [
        {
          id: c.id,
          name: 'run_shell_command',
          args: { command: c.command },
          result: [
            {
              functionResponse: { id: c.id, name: 'run_shell_command', response: { output: body } },
            },
          ],
          status: 'success',
          timestamp: at(2 + i),
          displayName: 'Shell',
        },
      ],
    });
  });
  return `${out.map((x) => JSON.stringify(x)).join('\n')}\n`;
}

test('gemini: BeforeTool / AfterTool / AfterAgent: hint after a failure, deny before a repeat', async () => {
  const db = join(tmp, 'gemini-twice.db');
  const run = (event: string, input: object, now: string) =>
    runHook(event, JSON.stringify(input), { now, ledgerPath: db, runtime: 'gemini' });
  const chats = join(env.GEMINI_CLI_HOME, '.gemini', 'tmp', 'app', 'chats');
  mkdirSync(chats, { recursive: true });
  const fileOf = (sid: string, d: number) =>
    join(chats, `session-2026-09-0${d}T10-00-${sid.slice(0, 8)}.jsonl`);
  const common = (sid: string, file: string, ts: string) => ({
    session_id: sid,
    transcript_path: file,
    cwd: CWD,
    timestamp: ts,
  });
  const calls = (sid: string): GemCall[] => [
    {
      id: `run_shell_command_${sid.slice(0, 4)}_0`,
      command: 'pnpm lint --fix',
      exit: 1,
      output: FAIL,
    },
    { id: `run_shell_command_${sid.slice(0, 4)}_1`, command: 'pnpm lint --write', output: 'fixed' },
  ];
  const gid = (n: number) => `646f739f-f415-4216-b78e-${String(n).padStart(12, '0')}`;

  const s1 = gid(1);
  writeFileSync(fileOf(s1, 1), geminiLog(s1, day(1), 'lint the code', calls(s1)));
  assert.equal(
    await run(
      'AfterAgent',
      {
        ...common(s1, fileOf(s1, 1), day(1)),
        hook_event_name: 'AfterAgent',
        prompt: 'lint the code',
        prompt_response: 'Done.',
        stop_hook_active: false,
      },
      day(1),
    ),
    '',
  );
  const lesson = lessonId(db);
  assert.ok(lesson, 'a lesson was learned from the Gemini session log');

  // AfterTool: status "success" even for a non-zero exit; the exit code is in llmContent.
  const s2 = gid(2);
  const after2 = await run(
    'AfterTool',
    {
      ...common(s2, fileOf(s2, 2), day(2)),
      hook_event_name: 'AfterTool',
      tool_name: 'run_shell_command',
      tool_input: { command: 'pnpm lint --fix' },
      tool_response: {
        llmContent: `<untrusted_context>\nOutput: ${FAIL}\nExit Code: 1\nProcess Group PGID: 7\n</untrusted_context>`,
        returnDisplay: FAIL,
      },
    },
    day(2),
  );
  const hint = JSON.parse(after2) as { hookSpecificOutput: Record<string, string> };
  assert.equal(hint.hookSpecificOutput.hookEventName, 'AfterTool');
  assert.match(
    hint.hookSpecificOutput.additionalContext ?? '',
    /`pnpm lint` fails with flag-or-syntax\. Resolved in 1 session by: `pnpm lint --write` instead\./,
  );
  writeFileSync(fileOf(s2, 2), geminiLog(s2, day(2), 'lint the code', calls(s2)));
  await run(
    'SessionEnd',
    { ...common(s2, fileOf(s2, 2), day(2)), hook_event_name: 'SessionEnd', reason: 'exit' },
    day(2),
  );

  // BeforeTool on the repeat: Gemini's own deny shape.
  let n = 3;
  while (holdout(gid(n), lesson)) n++;
  const s3 = gid(n);
  const pre = await run(
    'BeforeTool',
    {
      ...common(s3, fileOf(s3, 3), day(3)),
      hook_event_name: 'BeforeTool',
      tool_name: 'run_shell_command',
      tool_input: { command: 'pnpm lint --fix' },
    },
    day(3),
  );
  const deny = JSON.parse(pre) as { decision: string; reason: string };
  assert.equal(deny.decision, 'deny');
  assert.match(deny.reason, /^\[twice:l-[\w-]+\] Not running `pnpm lint`/);
  // A successful AfterTool says nothing.
  assert.equal(
    await run(
      'AfterTool',
      {
        ...common(s3, fileOf(s3, 3), day(3)),
        hook_event_name: 'AfterTool',
        tool_name: 'run_shell_command',
        tool_input: { command: 'pnpm lint --write' },
        tool_response: {
          llmContent:
            '<untrusted_context>\nOutput: fixed\nProcess Group PGID: 8\n</untrusted_context>',
          returnDisplay: 'fixed',
        },
      },
      day(3),
    ),
    '',
  );
});

test("cursor: its camelCase events through Claude Code's hooks (Cursor loads that file) do nothing", async () => {
  const db = join(tmp, 'cursor-twice.db');
  openLedger(db).close();
  for (const [event, input] of [
    [
      'PreToolUse',
      {
        hook_event_name: 'preToolUse',
        conversation_id: 'c1',
        tool_name: 'Shell',
        tool_input: { command: 'pnpm lint --fix' },
      },
    ],
    ['Stop', { hook_event_name: 'stop', conversation_id: 'c1', status: 'completed' }],
  ] as const) {
    assert.equal(await runHook(event, JSON.stringify(input), { now: day(4), ledgerPath: db }), '');
  }
});
