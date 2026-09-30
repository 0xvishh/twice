// `twice install` / `uninstall`: merges only Twice's entries into Claude Code's settings,
// idempotent, backed up, foreign hooks and settings untouched. And `twice report` on a synthetic
// ledger.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOOK_EVENTS } from '../../src/hook.ts';
import { commandFor, installCommand, isTwice, stableNode } from '../../src/install.ts';
import { LEARN_SCHEMA } from '../../src/learn/index.ts';
import { hermesPlugin, openclawPlugin } from '../../src/plugins.ts';
import { renderReport, report } from '../../src/report.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-install-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const HOOK = join(tmp, 'dist', 'hook.mjs');
mkdirSync(join(tmp, 'dist'));
const FOREIGN = {
  model: 'opus',
  permissions: { allow: ['Bash(pnpm test)'] },
  hooks: {
    PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/guard' }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: 'say done', timeout: 3 }] }],
    Notification: [{ hooks: [{ type: 'command', command: 'notify-send hi' }] }],
  },
};
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const backups = (dir: string) => readdirSync(dir).filter((f) => f.includes('.twice-backup-'));

test('install merges six hook entries, keeps everything else, and is idempotent; uninstall restores', () => {
  const dir = mkdtempSync(join(tmp, 's-'));
  const settings = join(dir, 'settings.json');
  writeFileSync(settings, JSON.stringify(FOREIGN, null, 2));

  assert.throws(
    () => installCommand('install', { settings, hook: HOOK }),
    /missing: run `pnpm build` first/,
  );
  writeFileSync(HOOK, '// built');

  const dry = installCommand('install', { settings, hook: HOOK, dryRun: true });
  assert.match(dry, /dry run: nothing written/);
  assert.deepEqual(read(settings), FOREIGN);
  assert.equal(backups(dir).length, 0);

  const out = installCommand('install', { settings, hook: HOOK, now: '2026-09-30T10:00:00.000Z' });
  for (const e of HOOK_EVENTS) assert.ok(out.includes(`+ hooks.${e}: ${commandFor(e, HOOK)}`));
  assert.match(
    out,
    /Backup of the previous file: .*settings\.json\.twice-backup-2026-09-30T10-00-00-000Z/,
  );
  assert.match(out, /Undo: `twice uninstall`/);
  const s = read(settings);
  assert.equal(s.model, 'opus');
  assert.deepEqual(s.permissions, FOREIGN.permissions);
  assert.deepEqual(s.hooks.Notification, FOREIGN.hooks.Notification);
  assert.deepEqual(s.hooks.PreToolUse[0], FOREIGN.hooks.PreToolUse[0]);
  assert.deepEqual(s.hooks.Stop[0], FOREIGN.hooks.Stop[0]);
  for (const e of HOOK_EVENTS) {
    const mine = s.hooks[e].flatMap((g: { hooks: unknown[] }) => g.hooks).filter(isTwice);
    assert.deepEqual(mine, [{ type: 'command', command: commandFor(e, HOOK), timeout: 5 }], e);
  }
  assert.equal(
    commandFor('Stop', HOOK),
    `${process.execPath} --disable-warning=ExperimentalWarning ${HOOK} hook Stop 2>/dev/null || true`,
  );
  // An install from before the fail-open tail is still Twice's (uninstall finds it).
  assert.ok(isTwice({ command: `node --disable-warning=ExperimentalWarning ${HOOK} hook Stop` }));
  assert.ok(!isTwice({ command: 'echo hook.mjs hook Foo' }));
  assert.deepEqual(
    JSON.parse(readFileSync(backups(dir)[0] ? join(dir, backups(dir)[0] as string) : '', 'utf8')),
    FOREIGN,
  );

  // Idempotent: nothing changes, no new backup.
  const before = readFileSync(settings, 'utf8');
  assert.match(installCommand('install', { settings, hook: HOOK }), /already installed/);
  assert.equal(readFileSync(settings, 'utf8'), before);
  assert.equal(backups(dir).length, 1);

  // A moved checkout: the old entries are replaced, not duplicated.
  const moved = join(tmp, 'other dir', 'hook.mjs');
  mkdirSync(join(tmp, 'other dir'));
  writeFileSync(moved, '// built');
  const out2 = installCommand('install', {
    settings,
    hook: moved,
    now: '2026-09-30T11:00:00.000Z',
  });
  assert.match(out2, /- hooks\.Stop: /);
  assert.ok(out2.includes(`"${moved}" hook Stop`), 'a path with a space is quoted');
  const s2 = read(settings);
  for (const e of HOOK_EVENTS) {
    assert.equal(
      s2.hooks[e].flatMap((g: { hooks: unknown[] }) => g.hooks).filter(isTwice).length,
      1,
    );
  }

  const un = installCommand('uninstall', { settings, now: '2026-09-30T12:00:00.000Z' });
  assert.match(un, /- hooks\.PreToolUse: /);
  assert.deepEqual(read(settings), FOREIGN);
  assert.match(installCommand('uninstall', { settings }), /No Twice hooks/);
});

test('the hook runs the node on PATH, not the versioned binary an upgrade deletes', () => {
  // Homebrew: PATH has bin/node -> Cellar/node/26.8.1/bin/node, and execPath is the Cellar one
  const cellar = join(tmp, 'Cellar', 'node', '26.8.1', 'bin');
  const bin = join(tmp, 'brew-bin');
  mkdirSync(cellar, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(cellar, 'node'), '');
  symlinkSync(join(cellar, 'node'), join(bin, 'node'));
  const path = [join(tmp, 'nowhere'), bin].join(':');
  assert.equal(stableNode(join(cellar, 'node'), path), join(bin, 'node'));
  // no node on PATH resolves to it (nvm, volta): the binary itself
  assert.equal(stableNode(join(cellar, 'node'), join(tmp, 'nowhere')), join(cellar, 'node'));
});

test('install creates a missing settings file and refuses one it cannot merge safely', () => {
  const dir = mkdtempSync(join(tmp, 'n-'));
  writeFileSync(HOOK, '// built');
  const settings = join(dir, 'settings.json');
  assert.match(installCommand('install', { settings, hook: HOOK }), /did not exist; created it/);
  assert.equal(Object.keys(read(settings).hooks).length, 6);
  installCommand('uninstall', { settings });
  assert.deepEqual(read(settings), {});

  for (const bad of ['{"hooks": ', '[]', '{"hooks": []}', '{"hooks": {"Stop": {}}}']) {
    writeFileSync(settings, bad);
    assert.throws(
      () => installCommand('install', { settings, hook: HOOK }),
      /nothing was changed|not an/,
    );
    assert.equal(readFileSync(settings, 'utf8'), bad);
  }
  assert.ok(!existsSync(`${settings}.twice-tmp`));
});

test('install through a symlinked settings file changes its target, keeps the link and the mode', () => {
  const dir = mkdtempSync(join(tmp, 'l-'));
  writeFileSync(HOOK, '// built');
  mkdirSync(join(dir, 'dotfiles'));
  const target = join(dir, 'dotfiles', 'settings.json');
  writeFileSync(target, JSON.stringify(FOREIGN, null, 2));
  chmodSync(target, 0o640);
  const link = join(dir, 'settings.json');
  symlinkSync(target, link);
  // A link planted where the temp file goes is replaced, never written through.
  const victim = join(dir, 'victim');
  writeFileSync(victim, 'keep');
  symlinkSync(victim, `${target}.twice-tmp`);

  installCommand('install', { settings: link, hook: HOOK, now: '2026-09-30T10:00:00.000Z' });
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(statSync(target).mode & 0o777, 0o640);
  assert.equal(read(target).hooks.Stop.length, 2);
  assert.equal(readFileSync(victim, 'utf8'), 'keep');
  installCommand('uninstall', { settings: link, now: '2026-09-30T11:00:00.000Z' });
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(read(target), FOREIGN);
  assert.equal(statSync(target).mode & 0o777, 0o640);
});

test('uninstall from an agent (no TTY) is refused and changes nothing', () => {
  const dir = mkdtempSync(join(tmp, 'u-'));
  writeFileSync(HOOK, '// built');
  const settings = join(dir, 'settings.json');
  installCommand('install', { settings, hook: HOOK });
  const before = readFileSync(settings, 'utf8');
  const cli = fileURLToPath(new URL('../../src/cli.ts', import.meta.url));
  const r = spawnSync(process.execPath, [cli, 'uninstall', '--settings', settings], {
    input: '',
    encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /only from a TTY/);
  assert.equal(readFileSync(settings, 'utf8'), before);
});

test('report: compliance per level and timing, deny compliance against the lab, false denies', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(LEARN_SCHEMA);
  const ins = db.prepare(
    `INSERT INTO interventions (event_id, object_id, session_id, ref_call_id, level, at, mode, probe,
     compliance, outcome) VALUES (?, 'l-1', 's', NULL, ?, ?, ?, ?, ?, ?)`,
  );
  let n = 0;
  const add = (
    level: string,
    at: string,
    compliance: string | null,
    outcome: string | null,
    mode = 'live',
  ) =>
    ins.run(
      `e${n++}`,
      level,
      at,
      mode,
      level === 'validate' ? 'present' : null,
      compliance,
      outcome,
    );
  for (let i = 0; i < 8; i++) add('context', 'post_failure', 'followed', 'success');
  add('context', 'post_failure', 'followed', 'failure');
  add('context', 'post_failure', 'ignored', 'failure');
  add('context', 'post_failure', 'unobserved', null);
  add('steer', 'pre_action', 'followed', 'success');
  add('steer', 'pre_action', 'ignored', 'success'); // A worked without R: a false deny
  add('validate', 'pre_action', 'followed', 'success');
  add('validate', 'pre_action', 'pre_treated', null);
  add('context', 'prompt', 'unactionable', null);
  add('context', 'session_start', null, null);
  add('steer', 'pre_action', 'ignored', 'failure', 'holdout'); // not a delivery
  db.exec(`INSERT INTO lesson_cells (lesson_id, workspace, runtime, state) VALUES
    ('l-1', 'w', 'claude-code', 'verified'), ('l-2', 'w', 'claude-code', 'tentative'),
    ('l-3', 'w', 'codex', 'tentative')`);

  const r = report(db);
  const g = (name: string) => r.groups.find((x) => x.name === name);
  assert.equal(g('post-failure hint')?.deliveries, 11);
  assert.deepEqual(g('post-failure hint')?.compliance.k, 9);
  assert.deepEqual(g('post-failure hint')?.compliance.n, 10);
  assert.deepEqual(g('post-failure hint')?.afterFollowed, { success: 8, failure: 1, unknown: 0 });
  assert.equal(g('steer')?.deliveries, 2);
  assert.equal(g('validate deny')?.counts.pre_treated, 1);
  assert.equal(g('up-front context')?.deliveries, 2);
  assert.equal(g('up-front context')?.counts.pending, 1);
  assert.deepEqual([r.denyCompliance.k, r.denyCompliance.n], [2, 3]);
  assert.deepEqual([r.falseDeny.k, r.falseDeny.n], [1, 3]);
  assert.equal(r.assumedDenyCompliance, 0.95);
  assert.deepEqual(r.cellsByState, { tentative: 2, verified: 1 });
  const lo = r.denyCompliance.lo ?? 1;
  const hi = r.denyCompliance.hi ?? 0;
  assert.ok(lo < 2 / 3 && hi > 2 / 3);

  const text = renderReport(r);
  assert.match(text, /Deny compliance \(steer \+ validate\), measured: 67% of 3 .*an anecdote/);
  assert.match(text, /the Learning Lab assumes 95%/);
  assert.match(text, /compliance \(followed \/ followed\+ignored\): 90% of 10 .*\[n < 30: rough\]/);
  assert.match(text, /Lesson cells by state: tentative 2, verified 1/);

  const empty = new DatabaseSync(':memory:');
  assert.match(renderReport(report(empty)), /n\/a \(none decided yet\)[\s\S]*none yet/);
});

test('install --agent codex / gemini: their own files and shapes; idempotent; uninstall leaves the rest', () => {
  writeFileSync(HOOK, '');
  const codex = join(tmp, 'agents', 'codex-hooks.json');
  const gemini = join(tmp, 'agents', 'gemini-settings.json');
  mkdirSync(join(tmp, 'agents'), { recursive: true });
  writeFileSync(
    codex,
    JSON.stringify({
      description: 'mine',
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] },
    }),
  );
  writeFileSync(gemini, JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }));
  const now = '2026-09-30T00:00:00.000Z';

  const c = installCommand('install', { settings: codex, hook: HOOK, now, agent: 'codex' });
  assert.match(c, /open \/hooks to review and trust/);
  const cj = JSON.parse(readFileSync(codex, 'utf8'));
  assert.deepEqual(Object.keys(cj.hooks).sort(), [
    'PostToolUse',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ]);
  assert.equal(cj.description, 'mine');
  assert.equal(cj.hooks.Stop.length, 2, 'the foreign Stop hook stays');
  const cmd = cj.hooks.PreToolUse[0].hooks[0];
  assert.equal(cmd.timeout, 5);
  assert.match(cmd.command, /hook\.mjs hook PreToolUse codex 2>\/dev\/null \|\| true$/);
  assert.ok(isTwice(cmd));

  installCommand('install', { settings: gemini, hook: HOOK, now, agent: 'gemini' });
  const gj = JSON.parse(readFileSync(gemini, 'utf8'));
  assert.deepEqual(Object.keys(gj.hooks).sort(), [
    'AfterAgent',
    'AfterTool',
    'BeforeAgent',
    'BeforeTool',
    'SessionEnd',
    'SessionStart',
  ]);
  assert.deepEqual(gj.security, { auth: { selectedType: 'gemini-api-key' } });
  const g = gj.hooks.BeforeTool[0];
  assert.equal(g.matcher, '*');
  assert.deepEqual([g.hooks[0].name, g.hooks[0].timeout], ['twice-BeforeTool', 5000]);
  assert.match(g.hooks[0].command, /hook BeforeTool gemini 2>\/dev\/null \|\| true$/);

  assert.match(
    installCommand('install', { settings: gemini, hook: HOOK, now, agent: 'gemini' }),
    /already installed/,
  );
  installCommand('uninstall', { settings: codex, hook: HOOK, now, agent: 'codex' });
  assert.deepEqual(JSON.parse(readFileSync(codex, 'utf8')), {
    description: 'mine',
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo bye' }] }] },
  });
  installCommand('uninstall', { settings: gemini, hook: HOOK, now, agent: 'gemini' });
  assert.deepEqual(JSON.parse(readFileSync(gemini, 'utf8')), {
    security: { auth: { selectedType: 'gemini-api-key' } },
  });
});

test('install --agent muse: Claude Code shape with the schema_version Muse Code requires', () => {
  writeFileSync(HOOK, '');
  const muse = join(tmp, 'agents', 'muse-settings.json');
  mkdirSync(join(tmp, 'agents'), { recursive: true });
  const now = '2026-09-30T00:00:00.000Z';
  installCommand('install', { settings: muse, hook: HOOK, now, agent: 'muse' });
  const mj = JSON.parse(readFileSync(muse, 'utf8'));
  assert.equal(mj.schema_version, 1);
  assert.deepEqual(Object.keys(mj.hooks).sort(), [
    'PostToolUse',
    'PostToolUseFailure',
    'PreToolUse',
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ]);
  const cmd = mj.hooks.PostToolUseFailure[0].hooks[0];
  assert.deepEqual([cmd.type, cmd.timeout], ['command', 5]);
  assert.match(cmd.command, /hook\.mjs hook PostToolUseFailure muse 2>\/dev\/null \|\| true$/);
  assert.ok(isTwice(cmd));
  assert.match(
    installCommand('install', { settings: muse, hook: HOOK, now, agent: 'muse' }),
    /already installed/,
  );
  installCommand('uninstall', { settings: muse, hook: HOOK, now, agent: 'muse' });
  assert.deepEqual(JSON.parse(readFileSync(muse, 'utf8')), { schema_version: 1 });
});

test('install --agent hermes: its plugin directory with the hook command baked in; a foreign one is left alone', () => {
  writeFileSync(HOOK, '');
  const dir = join(tmp, 'hermes-home', 'plugins', 'twice');
  const out = installCommand('install', { settings: dir, hook: HOOK, agent: 'hermes' });
  assert.match(out, /hermes plugins enable twice/);
  const py = readFileSync(join(dir, '__init__.py'), 'utf8');
  assert.match(
    py,
    /^COMMAND = \[".*node","--disable-warning=ExperimentalWarning",".*hook\.mjs"\]$/m,
  );
  for (const hook of ['pre_llm_call', 'pre_tool_call', 'transform_tool_result', 'on_session_end']) {
    assert.match(py, new RegExp(`ctx\\.register_hook\\("${hook}", ${hook}\\)`));
  }
  assert.match(readFileSync(join(dir, 'plugin.yaml'), 'utf8'), /^name: twice$/m);
  assert.match(
    installCommand('install', { settings: dir, hook: HOOK, agent: 'hermes' }),
    /already installed/,
  );
  assert.match(
    installCommand('uninstall', { settings: dir, hook: HOOK, agent: 'hermes' }),
    /Removed/,
  );
  assert.equal(existsSync(dir), false);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '__init__.py'), '# someone else\n');
  assert.throws(
    () => installCommand('install', { settings: dir, hook: HOOK, agent: 'hermes' }),
    /not Twice's/,
  );
  assert.throws(
    () => installCommand('uninstall', { settings: dir, hook: HOOK, agent: 'hermes' }),
    /not Twice's/,
  );
});

test('hermes plugin: Claude Code-shaped answers become Hermes return values; any failure is None', (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('no python3');
  const dir = join(tmp, 'hermes-py');
  mkdirSync(dir, { recursive: true });
  // The hook command stands in for Twice: it answers whatever $ANSWER holds.
  const files = hermesPlugin(['sh', '-c', 'cat >/dev/null; printf %s "$ANSWER"', 'sh']);
  writeFileSync(join(dir, 'twice_plugin.py'), files['__init__.py'] ?? '');
  const py = (answer: string, call: string) =>
    spawnSync('python3', ['-c', `import json, twice_plugin as p; print(json.dumps(${call}))`], {
      cwd: dir,
      env: { ...process.env, ANSWER: answer },
      encoding: 'utf8',
    }).stdout.trim();
  const deny = JSON.stringify({
    hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '[twice:l-1] no' },
  });
  const ctx = JSON.stringify({ hookSpecificOutput: { additionalContext: '[twice:l-1] hint' } });
  assert.equal(
    py(deny, "p.pre_tool_call(tool_name='terminal', args={'command': 'x'})"),
    '{"action": "block", "message": "[twice:l-1] no"}',
  );
  assert.equal(py(ctx, "p.transform_tool_result(result='out')"), '"out\\n\\n[twice:l-1] hint"');
  assert.equal(
    py(ctx, "p.pre_llm_call(user_message='hi', is_first_turn=True)"),
    '{"context": "[twice:l-1] hint\\n\\n[twice:l-1] hint"}',
  );
  assert.equal(py('not json', "p.pre_tool_call(tool_name='terminal')"), 'null');
  assert.equal(py('', "p.pre_llm_call(user_message='hi')"), 'null');
});

test('install --agent openclaw: a plugin directory whose manifest declares the middleware contract', () => {
  writeFileSync(HOOK, '');
  const dir = join(tmp, 'openclaw-state', 'extensions', 'twice');
  const out = installCommand('install', { settings: dir, hook: HOOK, agent: 'openclaw' });
  assert.match(out, /plugins\.entries\.twice .*"enabled":true.*"allowConversationAccess":true/);
  const manifest = JSON.parse(readFileSync(join(dir, 'openclaw.plugin.json'), 'utf8'));
  assert.equal(manifest.id, 'twice');
  assert.deepEqual(manifest.contracts, { agentToolResultMiddleware: ['openclaw'] });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).openclaw, {
    extensions: ['./index.js'],
  });
  const js = readFileSync(join(dir, 'index.js'), 'utf8');
  for (const hook of ['before_prompt_build', 'before_tool_call', 'agent_end']) {
    assert.ok(js.includes(`api.on('${hook}'`), hook);
  }
  assert.ok(js.includes('registerAgentToolResultMiddleware'));
  assert.match(
    installCommand('uninstall', { settings: dir, hook: HOOK, agent: 'openclaw' }),
    /Removed/,
  );
  assert.equal(existsSync(dir), false);
});

test('openclaw plugin: answers become a prompt prefix, a block and an appended block; failures change nothing', async () => {
  const dir = join(tmp, 'openclaw-js');
  mkdirSync(dir, { recursive: true });
  const files = openclawPlugin(['sh', '-c', 'cat >/dev/null; printf %s "$ANSWER"', 'sh']);
  writeFileSync(join(dir, 'index.mjs'), files['index.js'] ?? '');
  const plugin = (await import(join(dir, 'index.mjs'))).default;
  const hooks: Record<string, (e: unknown, c: unknown) => Promise<unknown>> = {};
  let middleware: ((e: unknown, c: unknown) => Promise<unknown>) | undefined;
  plugin.register({
    on: (name: string, fn: (e: unknown, c: unknown) => Promise<unknown>) => {
      hooks[name] = fn;
    },
    registerAgentToolResultMiddleware: (fn: (e: unknown, c: unknown) => Promise<unknown>) => {
      middleware = fn;
    },
  });
  const ctx = { sessionId: 's1', agentId: 'main', workspaceDir: '/w', trigger: 'user' };
  const answer = (v: string) => {
    process.env.ANSWER = v;
  };
  answer(
    JSON.stringify({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: '[twice:l-1] no',
      },
    }),
  );
  assert.deepEqual(await hooks.before_tool_call?.({ toolName: 'exec', params: {} }, ctx), {
    block: true,
    blockReason: '[twice:l-1] no',
  });
  answer(JSON.stringify({ hookSpecificOutput: { additionalContext: '[twice:l-1] hint' } }));
  assert.deepEqual(await hooks.before_prompt_build?.({ prompt: 'hi' }, ctx), {
    prependContext: '[twice:l-1] hint\n\n[twice:l-1] hint',
  });
  assert.equal(
    await hooks.before_prompt_build?.({ prompt: 'hi' }, { ...ctx, trigger: 'heartbeat' }),
    undefined,
  );
  const r = { content: [{ type: 'text', text: 'out' }], details: { exitCode: 1 } };
  assert.deepEqual(await middleware?.({ toolName: 'exec', result: r }, ctx), {
    result: { ...r, content: [...r.content, { type: 'text', text: '[twice:l-1] hint' }] },
  });
  answer('not json');
  assert.equal(await hooks.before_tool_call?.({ toolName: 'exec', params: {} }, ctx), undefined);
  assert.equal(await middleware?.({ toolName: 'exec', result: r }, ctx), undefined);
  delete process.env.ANSWER;
});

test('install --agent cursor: flat entries in a versioned ~/.cursor/hooks.json; the rest stays', () => {
  writeFileSync(HOOK, '');
  const file = join(tmp, 'cursor-home', '.cursor', 'hooks.json');
  installCommand('install', { settings: file, hook: HOOK, agent: 'cursor' });
  const j = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(j.version, 1);
  assert.deepEqual(Object.keys(j.hooks).sort(), [
    'beforeSubmitPrompt',
    'postToolUse',
    'postToolUseFailure',
    'preToolUse',
    'sessionEnd',
    'sessionStart',
    'stop',
  ]);
  const entry = j.hooks.preToolUse[0];
  assert.equal(entry.timeout, 5);
  assert.match(entry.command, /hook\.mjs hook preToolUse cursor 2>\/dev\/null \|\| true$/);
  j.hooks.stop.push({ command: 'echo mine' });
  writeFileSync(file, JSON.stringify(j));
  installCommand('uninstall', { settings: file, hook: HOOK, agent: 'cursor' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    version: 1,
    hooks: { stop: [{ command: 'echo mine' }] },
  });
});
