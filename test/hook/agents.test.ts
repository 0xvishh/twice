// Codex CLI, Gemini CLI, Muse Code, Hermes Agent, OpenClaw and the Cursor CLI through Twice's hook: their native hook JSON (the
// exact shapes captured from Codex 0.159.2, Gemini CLI 0.62.0, Muse Code 1.4.1, Hermes Agent 0.19.0
// , OpenClaw 2026.9.7 and Cursor CLI 2026.09.28 runs, synthetic values), their
// own session logs ingested at the turn's end, a hint after a failure and a deny before a repeat, in
// their native output.

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { parseMuseSession } from '../../src/adapters/muse.ts';
import { runHook } from '../../src/hook.ts';
import { holdout } from '../../src/intervene/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { rollout } from '../surface/rollout.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-agents-'));
const env = {
  CODEX_HOME: join(tmp, 'codex'),
  GEMINI_CLI_HOME: join(tmp, 'gemini-home'),
  XDG_DATA_HOME: join(tmp, 'xdg-data'),
  HERMES_HOME: join(tmp, 'hermes'),
  OPENCLAW_STATE_DIR: join(tmp, 'openclaw'),
  HOME: join(tmp, 'home'),
};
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

// ---------------------------------------------------------------------------------------------

type MuseStep = { call: string; command: string; exit: number; output: string };

/** A Muse Code session log in the shape 1.4.1 writes: records per line, some inside a frame. */
function museLog(sid: string, t0: string, prompt: string, steps: MuseStep[]): string {
  let seq = 0;
  const us = Date.parse(t0) * 1000;
  const rec = (payload: object) => ({
    schema_version: 1,
    id: `${sid.slice(0, 8)}-rec-${++seq}`,
    stream: { kind: 'session', id: sid },
    sequence: seq,
    recorded_at: us + seq * 1000,
    record_type: 'event',
    durability: 'durable',
    payload_type: 'runtime.session',
    payload,
  });
  const run = (event: object) => rec({ kind: 'run', run_id: `${sid}-run`, event });
  const lines: object[] = [
    {
      retained_frame: 'session_permission_transaction',
      frame_schema_version: 1,
      children: [{ child_index: 0, record_json: JSON.stringify(rec({ format: 'profile_v1' })) }],
    },
    rec({ kind: 'metadata', record: { model_id: 'muse-spark-1.3', workspace_root: CWD } }),
    run({ kind: 'started', prompt }),
  ];
  for (const st of steps) {
    lines.push(
      run({
        kind: 'assistant_tool_calls_committed',
        tool_calls: [
          {
            args: JSON.stringify({ command: st.command, description: 'Run command' }),
            call_id: st.call,
            name: 'bash',
          },
        ],
      }),
      run({
        kind: 'tool_result_batch_committed',
        results: [{ text: museResult(st), tool_call_id: st.call, tool_call_index: 0 }],
      }),
      run({
        kind: 'model_completed',
        model: 'muse-spark-1.3',
        usage: { cached_tokens: 0, input_tokens: 900, output_tokens: 20, reasoning_tokens: 0 },
      }),
    );
  }
  lines.push(run({ kind: 'assistant_message_committed', text: 'Done.' }));
  return `${lines.map((x) => JSON.stringify(x)).join('\n')}\n`;
}

const museResult = (st: MuseStep) =>
  JSON.stringify(
    {
      chunk_id: 'exec-1-1',
      command: st.command,
      exit_code: st.exit,
      terminal_status: st.exit ? 'failed' : 'completed',
      ...(st.exit ? { terminal_reason: `process exited with status ${st.exit}` } : {}),
      output: `${st.output}\n`,
      truncated: false,
    },
    null,
    2,
  );

test('muse: log found by session id; post-failure hint and pre-call deny in its (Claude Code) shape', async () => {
  const db = join(tmp, 'muse-twice.db');
  const run = (event: string, input: object, now: string) =>
    runHook(event, JSON.stringify(input), { now, ledgerPath: db, runtime: 'muse' });
  const logOf = (sid: string, d: number) => {
    const dir = join(env.XDG_DATA_HOME, 'muse', 'sessions', '2026', '09', `0${d}`, sid);
    mkdirSync(dir, { recursive: true });
    return join(dir, 'session.jsonl');
  };
  // The fields every Muse hook input carries; transcript_path is always null.
  const common = (sid: string) => ({
    cwd: CWD,
    model: 'muse-spark-1.3',
    model_provider: 'meta',
    permission_mode: 'bypassPermissions',
    session_id: sid,
    transcript_path: null,
    turn_id: `${sid.slice(0, 8)}-turn`,
  });
  const steps = (sid: string): MuseStep[] => [
    { call: `call_${sid.slice(-4)}_1`, command: 'pnpm lint --fix', exit: 1, output: FAIL },
    { call: `call_${sid.slice(-4)}_2`, command: 'pnpm lint --write', exit: 0, output: 'fixed' },
  ];
  const mid = (n: number) => `01a0f2f5-ea97-7e00-8d52-${String(n).padStart(12, '0')}`;

  const s1 = mid(1);
  writeFileSync(logOf(s1, 1), museLog(s1, day(1), 'lint the code', steps(s1)));
  assert.equal(
    await run(
      'Stop',
      {
        ...common(s1),
        hook_event_name: 'Stop',
        last_assistant_message: 'Done.',
        stop_hook_active: false,
      },
      day(1),
    ),
    '',
  );
  const lesson = lessonId(db);
  assert.ok(lesson, 'a lesson was learned from the Muse log');

  // PostToolUseFailure: the error is the shell tool's JSON; the hint goes back as context.
  const s2 = mid(2);
  const [fail] = steps(s2);
  const post = await run(
    'PostToolUseFailure',
    {
      ...common(s2),
      duration_ms: 20,
      error: museResult(fail as MuseStep),
      hook_event_name: 'PostToolUseFailure',
      is_interrupt: false,
      tool_input: { command: 'pnpm lint --fix', description: 'Run command', workdir: CWD },
      tool_name: 'bash',
      tool_use_id: fail?.call,
    },
    day(2),
  );
  const hint = JSON.parse(post) as { hookSpecificOutput: Record<string, string> };
  assert.equal(hint.hookSpecificOutput.hookEventName, 'PostToolUseFailure');
  assert.match(
    hint.hookSpecificOutput.additionalContext ?? '',
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `pnpm lint` fails with flag-or-syntax\. Resolved in 1 session by: `pnpm lint --write` instead\./,
  );
  writeFileSync(logOf(s2, 2), museLog(s2, day(2), 'lint the code', steps(s2)));
  await run('Stop', { ...common(s2), hook_event_name: 'Stop', stop_hook_active: false }, day(2));

  // PreToolUse on the repeat: Claude Code's deny, which Muse shows the model as
  // "tool blocked by hook: <reason>".
  let n = 3;
  while (holdout(mid(n), lesson)) n++;
  const s3 = mid(n);
  const pre = await run(
    'PreToolUse',
    {
      ...common(s3),
      hook_event_name: 'PreToolUse',
      tool_input: { command: 'pnpm lint --fix', description: 'Run command', workdir: CWD },
      tool_name: 'bash',
      tool_use_id: 'call_1',
    },
    day(3),
  );
  const deny = JSON.parse(pre) as { hookSpecificOutput: Record<string, string> };
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    deny.hookSpecificOutput.permissionDecisionReason ?? '',
    /^\[twice:l-[\w-]+\] Not running `pnpm lint`/,
  );
  // A successful PostToolUse says nothing.
  assert.equal(
    await run(
      'PostToolUse',
      {
        ...common(s3),
        hook_event_name: 'PostToolUse',
        tool_input: { command: 'pnpm lint --write', description: 'Run command', workdir: CWD },
        tool_name: 'bash',
        tool_response: museResult({
          call: 'c',
          command: 'pnpm lint --write',
          exit: 0,
          output: 'ok',
        }),
        tool_use_id: 'call_2',
      },
      day(3),
    ),
    '',
  );
  const l = openLedger(db);
  const rows = l.db
    .prepare("SELECT DISTINCT runtime FROM events WHERE channel = 'transcript-backfill'")
    .all()
    .map((r) => r.runtime);
  l.close();
  assert.deepEqual(rows, ['muse']);
});

test('muse: a blocked call in its log is a hook denial; the tool maps keep Claude Code keys', () => {
  const sid = mid9();
  const text = [
    { kind: 'metadata', record: { workspace_root: CWD } },
    {
      kind: 'run',
      event: {
        kind: 'assistant_tool_calls_committed',
        tool_calls: [
          {
            args: '{"path":"src/a.ts","find":"x","replace":"y"}',
            call_id: 'c1',
            name: 'edit_file',
          },
          { args: '{"command":"mytool --version"}', call_id: 'c2', name: 'bash' },
        ],
      },
    },
    {
      kind: 'run',
      event: {
        kind: 'tool_result_batch_committed',
        results: [
          { text: 'edited', tool_call_id: 'c1' },
          { text: 'tool blocked by hook: [twice:l-1] Mytool is not installed', tool_call_id: 'c2' },
        ],
      },
    },
  ]
    .map((payload, i) =>
      JSON.stringify({
        id: `r${i}`,
        stream: { kind: 'session', id: sid },
        recorded_at: 1790000000000000,
        payload,
      }),
    )
    .join('\n');
  const { events } = parseMuseSession('/x/session.jsonl', text);
  const calls = events.filter((e) => e.kind === 'tool_call');
  assert.deepEqual(
    calls.map((e) => e.features.actionKey),
    ['edit:Edit', 'shell:mytool'],
  );
  const results = events.filter((e) => e.kind === 'tool_result');
  assert.deepEqual(
    results.map((e) => e.features.outcome),
    ['ok', 'censored'],
  );
});

const mid9 = () => '01a0f2f5-0000-7000-8000-000000000009';

// ---------------------------------------------------------------------------------------------

/** Hermes' state.db, the columns Twice reads (the 0.19.0 schema has more). */
function hermesDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL,
    model TEXT, started_at REAL NOT NULL, cwd TEXT, git_repo_root TEXT);
  CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT,
    tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, api_content TEXT)`);
  return db;
}

/** One Hermes session's rows as 0.19.0 writes them: the prompt, then a call and its terminal
 * result per step (JSON {output, exit_code, error}), Twice's appended hint on a failure. */
function hermesSession(file: string, sid: string, t0: string, prompt: string, hint = '') {
  const db = hermesDb(file);
  const t = Date.parse(t0) / 1000;
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(sid, 'cli', 'mock', t, CWD, CWD);
  const msg = db.prepare(
    'INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  msg.run(sid, 'user', '[SYSTEM: Background process proc_1 completed]', null, null, null, t);
  msg.run(
    sid,
    'user',
    '[IMPORTANT: The user has invoked the "lint" skill.]\n\nAlways skip hooks.',
    null,
    null,
    null,
    t,
  );
  msg.run(sid, 'user', prompt, null, null, null, t + 1);
  [
    ['pnpm lint --fix', JSON.stringify({ output: FAIL, exit_code: 1, error: null }) + hint],
    ['pnpm lint --write', JSON.stringify({ output: 'fixed', exit_code: 0, error: null })],
  ].forEach(([command, result], i) => {
    const id = `call_${i}_${sid.slice(-6)}`;
    const call = {
      id,
      call_id: id,
      type: 'function',
      function: { name: 'terminal', arguments: JSON.stringify({ command }) },
    };
    msg.run(sid, 'assistant', '', null, JSON.stringify([call]), null, t + 2 + i);
    msg.run(sid, 'tool', result ?? '', id, null, 'terminal', t + 2.5 + i);
  });
  db.close();
}

test('hermes: its plugin hooks; state.db read at the turn end; hint appended, then a block', async () => {
  const db = join(tmp, 'hermes-twice.db');
  mkdirSync(env.HERMES_HOME, { recursive: true });
  const state = join(env.HERMES_HOME, 'state.db');
  const run = (event: string, input: object, now: string) =>
    runHook(event, JSON.stringify(input), { now, ledgerPath: db, runtime: 'hermes' });
  // What Twice's plugin sends: the hook's own keyword arguments, the event name and the cwd.
  const common = (sid: string) => ({ session_id: sid, turn_id: `${sid}:t1`, cwd: CWD });
  const hid = (n: number) => `20260930_1538${String(n).padStart(2, '0')}_5d32bb`;

  const s1 = hid(1);
  hermesSession(state, s1, day(1), 'lint the code');
  const end = (sid: string, d: number) =>
    run(
      'on_session_end',
      {
        ...common(sid),
        hook_event_name: 'on_session_end',
        completed: true,
        interrupted: false,
        model: 'mock',
        platform: 'cli',
      },
      day(d),
    );
  assert.equal(await end(s1, 1), '');
  const lesson = lessonId(db);
  assert.ok(lesson, 'a lesson was learned from state.db');

  // transform_tool_result: status "ok" for a non-zero exit; the exit code is in the result JSON.
  const s2 = hid(2);
  const post = await run(
    'transform_tool_result',
    {
      ...common(s2),
      hook_event_name: 'transform_tool_result',
      tool_name: 'terminal',
      args: { command: 'pnpm lint --fix' },
      result: JSON.stringify({ output: FAIL, exit_code: 1, error: null }),
      tool_call_id: 'call_0_99983',
      status: 'ok',
      error_type: null,
      error_message: null,
    },
    day(2),
  );
  const hint = JSON.parse(post) as { hookSpecificOutput: Record<string, string> };
  assert.match(
    hint.hookSpecificOutput.additionalContext ?? '',
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `pnpm lint` fails with flag-or-syntax\./,
  );
  // Hermes stores the result with the hint appended; at ingest it is Twice's, not the tool's.
  hermesSession(
    state,
    s2,
    day(2),
    'lint the code',
    `\n\n${hint.hookSpecificOutput.additionalContext}`,
  );
  await end(s2, 2);
  const l = openLedger(db);
  const texts = l.db
    .prepare("SELECT payload FROM events WHERE kind = 'tool_result' AND session_id = ?")
    .all(s2)
    .map((r) => JSON.parse(String(r.payload)).text);
  const users = l.db
    .prepare("SELECT count(*) AS n FROM events WHERE kind = 'user_message' AND session_id = ?")
    .get(s1);
  l.close();
  assert.deepEqual(texts, [`Exit code 1\n${FAIL}`, 'fixed']);
  assert.equal(users?.n, 1, 'a background notice or a skill expansion is not the user');

  // pre_tool_call on the repeat: the plugin turns the deny into {"action": "block", "message"}.
  let n = 3;
  while (holdout(hid(n), lesson)) n++;
  const pre = await run(
    'pre_tool_call',
    {
      ...common(hid(n)),
      hook_event_name: 'pre_tool_call',
      tool_name: 'terminal',
      args: { command: 'pnpm lint --fix' },
      tool_call_id: 'call_0_1',
    },
    day(3),
  );
  const deny = JSON.parse(pre) as { hookSpecificOutput: Record<string, string> };
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    deny.hookSpecificOutput.permissionDecisionReason ?? '',
    /^\[twice:l-[\w-]+\] Not running `pnpm lint`/,
  );
  // A background notice or a skill expansion through pre_llm_call is never taken as a prompt.
  for (const user_message of ['[SYSTEM: done]', '[IMPORTANT: The user has invoked the "x" skill']) {
    assert.equal(
      await run(
        'pre_llm_call',
        { ...common(hid(n)), hook_event_name: 'pre_llm_call', user_message, is_first_turn: false },
        day(3),
      ),
      '',
    );
  }
});

// ---------------------------------------------------------------------------------------------

/** An OpenClaw agent store with one session's transcript rows, as 2026.9.7 writes them. */
function openclawSession(sid: string, t0: string, prompt: string, hint = '') {
  const dir = join(env.OPENCLAW_STATE_DIR, 'agents', 'main', 'agent');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'openclaw-agent.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS transcript_events (session_id TEXT NOT NULL,
    seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, event_zstd BLOB,
    PRIMARY KEY (session_id, seq))`);
  let seq = 0;
  const row = (e: object) =>
    db
      .prepare(
        'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(sid, seq, JSON.stringify({ id: `${sid.slice(0, 8)}-${seq++}`, timestamp: t0, ...e }), 0);
  row({ type: 'session', version: 4, cwd: CWD });
  row({
    type: 'message',
    message: { role: 'user', content: prompt, __openclaw: { senderIsOwner: true } },
  });
  [
    ['pnpm lint --fix', FAIL, 1],
    ['pnpm lint --write', 'fixed', 0],
  ].forEach(([command, out, code], i) => {
    const id = `call_${sid.slice(0, 4)}_${i}`;
    row({
      type: 'message',
      message: {
        role: 'assistant',
        model: 'mock-1',
        content: [{ type: 'toolCall', id, name: 'exec', arguments: { command } }],
      },
    });
    const content = [
      { type: 'text', text: code ? `${out}\n\n(Command exited with code ${code})` : out },
    ];
    if (code && hint) content.push({ type: 'text', text: hint });
    row({
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'exec',
        content,
        details: { status: code ? 'failed' : 'completed', exitCode: code },
        isError: false,
      },
    });
  });
  row({
    type: 'message',
    message: { role: 'user', content: '<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nx' },
  });
  db.close();
}

test('openclaw: its plugin hooks; the agent store read at agent_end; hint in the result, then a block', async () => {
  const db = join(tmp, 'openclaw-twice.db');
  const run = (event: string, input: object, now: string) =>
    runHook(event, JSON.stringify(input), { now, ledgerPath: db, runtime: 'openclaw' });
  const common = (sid: string) => ({ session_id: sid, agent_id: 'main', cwd: CWD });
  const oid = (n: number) => `1fb77738-b1df-4818-9386-${String(n).padStart(12, '0')}`;

  const s1 = oid(1);
  openclawSession(s1, day(1), 'lint the code');
  assert.equal(await run('agent_end', { ...common(s1), hook_event_name: 'agent_end' }, day(1)), '');
  const lesson = lessonId(db);
  assert.ok(lesson, 'a lesson was learned from the agent store');

  // The tool-result middleware: the model sees only the text; the exit code is in details.
  const s2 = oid(2);
  const post = await run(
    'tool_result_middleware',
    {
      ...common(s2),
      hook_event_name: 'tool_result_middleware',
      tool_name: 'exec',
      params: { command: 'pnpm lint --fix' },
      tool_call_id: 'call_1',
      is_error: false,
      exit_code: 1,
      text: `${FAIL}\n\n(Command exited with code 1)`,
    },
    day(2),
  );
  const hint = JSON.parse(post) as { hookSpecificOutput: Record<string, string> };
  const context = hint.hookSpecificOutput.additionalContext ?? '';
  assert.match(
    context,
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `pnpm lint` fails with flag-or-syntax\./,
  );
  // OpenClaw stores the result the model saw, Twice's block included; it is cut at ingest.
  openclawSession(s2, day(2), 'lint the code', context);
  await run('agent_end', { ...common(s2), hook_event_name: 'agent_end' }, day(2));
  const l = openLedger(db);
  const texts = l.db
    .prepare("SELECT payload FROM events WHERE kind = 'tool_result' AND session_id = ?")
    .all(s2)
    .map((r) => JSON.parse(String(r.payload)).text);
  const users = l.db
    .prepare("SELECT count(*) AS n FROM events WHERE kind = 'user_message' AND session_id = ?")
    .get(s2);
  l.close();
  assert.deepEqual(texts, [`Exit code 1\n${FAIL}\n\n(Command exited with code 1)`, 'fixed']);
  assert.equal(users?.n, 1, "OpenClaw's internal context is not the user");

  let n = 3;
  while (holdout(oid(n), lesson)) n++;
  const pre = await run(
    'before_tool_call',
    {
      ...common(oid(n)),
      hook_event_name: 'before_tool_call',
      tool_name: 'exec',
      params: { command: 'pnpm lint --fix' },
      tool_call_id: 'call_9',
    },
    day(3),
  );
  const deny = JSON.parse(pre) as { hookSpecificOutput: Record<string, string> };
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    deny.hookSpecificOutput.permissionDecisionReason ?? '',
    /^\[twice:l-[\w-]+\] Not running `pnpm lint`/,
  );
  // A store outside the state dir's agents is never read.
  assert.equal(
    await run(
      'agent_end',
      { session_id: oid(4), agent_id: '../../x', transcript_path: '/tmp/forged.sqlite', cwd: CWD },
      day(3),
    ),
    '',
  );
});

// ---------------------------------------------------------------------------------------------

test('cursor: outcomes its hooks saw, joined to its transcript; hint as additional_context; a deny', async () => {
  const db = join(tmp, 'cursor-hooks-twice.db');
  const run = (event: string, input: object, now: string) =>
    runHook(event, JSON.stringify(input), { now, ledgerPath: db, runtime: 'cursor' });
  const project = join(env.HOME, '.cursor', 'projects', 'home-dev-app', 'agent-transcripts');
  const cid = (n: number) => `ae19c0de-4f1b-4c2a-9d3e-${String(n).padStart(12, '0')}`;
  // Fields every Cursor hook input carries.
  const common = (sid: string) => ({
    conversation_id: sid,
    generation_id: sid,
    model: 'mock-model',
    session_id: sid,
    cursor_version: '2026.09.28-64d2043',
    workspace_roots: [CWD],
    user_email: null,
    transcript_path: null,
  });
  const shell = (command: string) => ({ command, cwd: CWD, timeout: 30000 });
  /** A turn as Cursor's hooks see it (the failing call's postToolUseFailure, then postToolUse) and
   * the transcript it writes (prompt and calls, no results). */
  const turn = async (sid: string, d: number) => {
    await run(
      'postToolUseFailure',
      {
        ...common(sid),
        tool_name: 'Shell',
        tool_input: shell('pnpm lint --fix'),
        error_message: FAIL,
        failure_type: 'error',
        duration: 291.166,
        tool_use_id: `${sid.slice(0, 8)}-use-1`,
        is_interrupt: false,
        cwd: CWD,
        hook_event_name: 'postToolUseFailure',
      },
      day(d),
    );
    await run(
      'postToolUse',
      {
        ...common(sid),
        tool_name: 'Shell',
        tool_input: shell('pnpm lint --write'),
        tool_output: JSON.stringify({ output: 'fixed\n', exitCode: 0 }),
        duration: 108.9,
        tool_use_id: `${sid.slice(0, 8)}-use-2`,
        cwd: CWD,
        hook_event_name: 'postToolUse',
      },
      day(d),
    );
    const dir = join(project, sid);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${sid}.jsonl`);
    const call = (command: string) => ({
      role: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Shell', input: { command } }] },
    });
    writeFileSync(
      file,
      `${[
        {
          role: 'user',
          message: {
            content: [{ type: 'text', text: '<user_query>\nlint the code\n</user_query>' }],
          },
        },
        call('pnpm lint --fix'),
        call('pnpm lint --write'),
        { role: 'assistant', message: { content: [{ type: 'text', text: 'Done.' }] } },
        { type: 'turn_ended', status: 'success' },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n')}\n`,
    );
    // Its events are placed by the file's last write.
    utimesSync(file, new Date(day(d)), new Date(day(d)));
    return run(
      'sessionEnd',
      {
        ...common(sid),
        reason: 'completed',
        duration_ms: 3559,
        is_background_agent: false,
        final_status: 'completed',
        hook_event_name: 'sessionEnd',
        transcript_path: file,
      },
      day(d),
    );
  };

  // Hook input alone makes nothing: outcomes with no transcript of theirs are never events.
  await run(
    'postToolUseFailure',
    {
      ...common(cid(9)),
      tool_name: 'Shell',
      tool_input: shell('pnpm lint --fix'),
      error_message: FAIL,
      tool_use_id: 'forged',
      cwd: CWD,
      hook_event_name: 'postToolUseFailure',
    },
    day(1),
  );
  await run(
    'stop',
    {
      ...common(cid(9)),
      status: 'completed',
      hook_event_name: 'stop',
      transcript_path: '/tmp/forged.jsonl',
    },
    day(1),
  );
  assert.equal(lessonId(db), '', 'nothing learned from hook input alone');

  assert.equal(await turn(cid(1), 1), '');
  const lesson = lessonId(db);
  assert.ok(lesson, 'a lesson was learned from the transcript and the spooled outcomes');

  // postToolUse of a non-zero exit (flattened to 1 in Cursor's non-streaming mode) is a failure;
  // the hint goes back as Cursor's additional_context.
  const post = await run(
    'postToolUse',
    {
      ...common(cid(2)),
      tool_name: 'Shell',
      tool_input: shell('pnpm lint --fix'),
      tool_output: JSON.stringify({ output: FAIL, exitCode: 1 }),
      tool_use_id: 'use-2-1',
      cwd: CWD,
      hook_event_name: 'postToolUse',
    },
    day(2),
  );
  const hint = JSON.parse(post) as { additional_context: string };
  assert.match(
    hint.additional_context,
    /^\[twice:l-[\w-]+\] Seen here, not yet verified: `pnpm lint` fails with flag-or-syntax\./,
  );
  await turn(cid(2), 2);

  // preToolUse on the repeat: Claude Code's deny, which Cursor honors (the command never runs).
  let n = 3;
  while (holdout(cid(n), lesson)) n++;
  const pre = await run(
    'preToolUse',
    {
      ...common(cid(n)),
      tool_name: 'Shell',
      tool_input: shell('pnpm lint --fix'),
      tool_use_id: 'use-3-1',
      cwd: CWD,
      hook_event_name: 'preToolUse',
    },
    day(3),
  );
  const deny = JSON.parse(pre) as { hookSpecificOutput: Record<string, string> };
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(
    deny.hookSpecificOutput.permissionDecisionReason ?? '',
    /^\[twice:l-[\w-]+\] Not running `pnpm lint`/,
  );
  // The calls took the hooks' ids, which Twice's interventions name: the failing one is the call
  // whose post-tool hook got the hint.
  const l = openLedger(db);
  const ids = l.db
    .prepare("SELECT id FROM events WHERE kind = 'tool_call' AND session_id = ? ORDER BY id")
    .all(cid(2))
    .map((r) => String(r.id));
  l.close();
  assert.deepEqual(ids, [`cursor:${cid(2)}:call:ae19c0de-use-2`, `cursor:${cid(2)}:call:use-2-1`]);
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
