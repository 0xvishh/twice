import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTranscript } from '../src/adapters/claude-code.ts';
import { detect } from '../src/detect.ts';
import { scan } from '../src/scan.ts';
import { transcript, writeProject } from './transcript.ts';

const DB_DOWN = 'Error: connect ECONNREFUSED 127.0.0.1:5432';
const needsDb = (session: string) =>
  transcript(session, [
    { user: 'add a health check endpoint' },
    { bash: 'pnpm test', fails: DB_DOWN },
    { tool: 'Read', input: { file_path: '/home/dev/app/package.json' } },
    { bash: 'docker compose up -d' },
    { bash: 'pnpm test', output: '12 passed' },
  ]);

test('parser: pairs results, usage per line (detect keeps one per message), skips injected lines', () => {
  const text = [
    transcript('s1', [{ bash: 'ls' }]),
    JSON.stringify({
      type: 'user',
      uuid: 'meta',
      isMeta: true,
      sessionId: 's1',
      message: { content: 'x' },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'tag',
      sessionId: 's1',
      message: { content: '<command-name>/clear</command-name>' },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'int',
      sessionId: 's1',
      message: { content: '[Request interrupted by user]' },
    }),
    '{"truncated": ',
  ].join('\n');
  const { events } = parseTranscript('f', text, new Set());
  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds, ['usage', 'tool_call', 'usage', 'tool_result', 'interrupt']);
  const usage = events[0];
  assert.equal(usage?.kind === 'usage' && usage.features.tokens, 200); // 10 + 90 + 10% of 1000
  assert.equal(detect({ file: 'f', events }).tokens, 200); // repeated on two lines, counted once
});

test('parser: lines already seen in another file are skipped', () => {
  const seen = new Set<string>();
  const text = transcript('s1', [{ bash: 'ls' }]);
  assert.ok(parseTranscript('a', text, seen).events.length > 0);
  assert.equal(parseTranscript('b', text, seen).events.length, 0);
});

test('detect: prerequisite recovery, not the unrelated Read', () => {
  const s = detect(parseTranscript('f', needsDb('s1'), new Set()));
  assert.equal(s.episodes.length, 1);
  assert.deepEqual(s.episodes[0]?.recovery, {
    kind: 'prerequisite',
    fix: 'run first: docker compose up -d',
  });
  assert.match(s.episodes[0]?.signature ?? '', /^Bash\(pnpm test\): Error: connect ECONNREFUSED/);
});

test('detect: variant recovery shows the changed flags', () => {
  const s = detect(
    parseTranscript(
      'f',
      transcript('s1', [
        { bash: 'git checkout main', fails: 'fatal: this operation must be run in a work tree' },
        { bash: 'git -C /home/dev/wt checkout main' },
      ]),
      new Set(),
    ),
  );
  assert.deepEqual(s.episodes[0]?.recovery, { kind: 'variant', fix: '+-C +<path>' });
});

test('detect: a code edit is not a reusable lesson; blind retries are counted', () => {
  const s = detect(
    parseTranscript(
      'f',
      transcript('s1', [
        { bash: 'pnpm test', fails: 'FAIL src/a.test.ts\n1 failed' },
        { bash: 'pnpm test', fails: 'FAIL src/a.test.ts\n1 failed' },
        {
          tool: 'Edit',
          input: { file_path: '/home/dev/app/src/a.ts', old_string: 'a', new_string: 'b' },
        },
        { bash: 'pnpm test' },
      ]),
      new Set(),
    ),
  );
  assert.equal(s.blindRetries, 1);
  assert.equal(s.episodes.length, 1); // the retry belongs to the first episode
  assert.equal(s.episodes[0]?.recovery?.kind, 'code-change');
  assert.equal(s.episodes[0]?.testRun, true);
});

test('detect: non-shell tool recovered by another tool', () => {
  const file = '/home/dev/app/src/a.ts';
  const s = detect(
    parseTranscript(
      'f',
      transcript('s1', [
        {
          tool: 'Edit',
          input: { file_path: file },
          fails: 'File has not been read yet. Read it first before writing to it.',
        },
        { tool: 'Read', input: { file_path: file } },
        { tool: 'Edit', input: { file_path: file } },
      ]),
      new Set(),
    ),
  );
  assert.deepEqual(s.episodes[0]?.recovery, { kind: 'other-tool', fix: 'Read first' });
});

test('scan: rediscovery needs the same fix in enough sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'twice-'));
  writeProject(root, {
    s1: needsDb('s1'),
    s2: needsDb('s2'),
    s3: needsDb('s3'),
    's3/subagents/agent-x': transcript(
      's3',
      [{ user: 'Always use pnpm, not npm, in this repo' }, { bash: 'ls' }],
      { sidechain: true },
    ),
    s4: transcript('s4', [{ user: 'always use pnpm here, not npm please' }]),
    s5: transcript('s5', [{ user: 'Always use pnpm, not npm!' }]),
  });

  const r = await scan({ root, minSessions: 3 });
  assert.equal(r.totals.sessions, 5);
  assert.equal(r.totals.subagentStreams, 1);
  assert.equal(r.rediscoveries.length, 1);
  assert.equal(r.rediscoveries[0]?.sessions, 3);
  assert.equal(r.saidTwice.length, 1);
  assert.equal(r.saidTwice[0]?.sessions, 2);
  assert.equal(r.saidTwice[0]?.occurrences, 2); // the subagent's prompt is not the user speaking

  const lesson = r.lessons.find((l) => l.provenance === 'observed-outcome');
  assert.equal(lesson?.status, 'proposed');
  assert.equal(lesson?.policy.preferredAction, 'run first: docker compose up -d');
  assert.deepEqual(lesson?.scope.projects, ['/home/dev/app']);
  assert.equal(lesson?.evidence.sessions, 3);
  assert.ok((lesson?.evidence.eventIds.length ?? 0) >= 3);

  assert.equal((await scan({ root, minSessions: 4 })).rediscoveries.length, 0);
});

test('cli: scan --json and --share run end to end', () => {
  const root = mkdtempSync(join(tmpdir(), 'twice-'));
  writeProject(root, { s1: needsDb('s1'), s2: needsDb('s2'), s3: needsDb('s3') });
  const run = (...args: string[]) =>
    execFileSync(process.execPath, ['src/cli.ts', 'scan', '--path', root, ...args], {
      encoding: 'utf8',
    });

  assert.equal(JSON.parse(run('--json')).lessons.length, 1);
  const shared = run('--share');
  assert.match(shared, /REDISCOVERED FIXES/);
  assert.ok(!shared.includes('/home/dev'));
});

test('detect: a wrong path guess is recovered but is not a lesson; cost is one response', () => {
  const s = detect(
    parseTranscript(
      'f',
      transcript('s1', [
        {
          tool: 'Read',
          input: { file_path: '/home/dev/app/src/util.ts' },
          fails: 'File does not exist.',
        },
        { tool: 'Read', input: { file_path: '/home/dev/app/lib/util.ts' } },
        {
          tool: 'Read',
          input: { file_path: '/home/dev/app/nope.ts' },
          fails: 'File does not exist.',
        },
        { bash: 'ls' },
        { bash: 'ls' },
      ]),
      new Set(),
    ),
  );
  assert.equal(s.episodes[0]?.recovery?.kind, 'path-fix');
  assert.equal(s.episodes[1]?.recovery, undefined);
  assert.equal(s.episodes[1]?.tokens, 200); // only the response that reacted to the error
});

test('scan: fixes for one failure are grouped; read-only shell counts as Read', async () => {
  const file = '/home/dev/app/src/a.ts';
  const stale = (session: string, look: { bash: string } | { tool: string; input: object }) =>
    transcript(session, [
      { tool: 'Edit', input: { file_path: file }, fails: 'String to replace not found in file.' },
      'bash' in look ? look : { tool: look.tool, input: { file_path: file } },
      { tool: 'Edit', input: { file_path: file } },
    ]);
  const root = mkdtempSync(join(tmpdir(), 'twice-'));
  writeProject(root, {
    s1: stale('s1', { bash: `cat ${file}` }),
    s2: stale('s2', { tool: 'Read', input: {} }),
    s3: stale('s3', { bash: `sed -n 1,40p ${file}` }),
    s4: stale('s4', { tool: 'Grep', input: {} }),
  });
  const r = await scan({ root, minSessions: 3 });
  assert.equal(r.rediscoveries.length, 1);
  assert.equal(r.rediscoveries[0]?.fix, 'Read first');
  assert.deepEqual(r.rediscoveries[0]?.alternatives, []); // one-off fixes aren't listed
  assert.equal(r.rediscoveries[0]?.sessions, 4);
});

test('scan: a message copied into a forked session is said once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'twice-'));
  const said = 'never use em dashes in replies please';
  writeProject(root, {
    s1: transcript('s1', [{ user: said }]),
    s2: transcript('s2', [{ user: said }]), // same timestamp: a copy, not a repeat
  });
  assert.equal((await scan({ root, minSessions: 3 })).saidTwice.length, 0);
});

test('detect: getting past a permission denial is never a lesson; big rewrites are not fixes', () => {
  const s = detect(
    parseTranscript(
      'f',
      transcript('s1', [
        {
          bash: 'ssh prod systemctl restart api',
          fails: 'Permission for this action was denied by the Claude Code auto mode classifier.',
        },
        { bash: 'ssh prod "sudo systemctl restart api"' },
        { bash: 'grep -rn foo a b c d e', fails: 'grep: d: No such file or directory' },
        { bash: 'grep -rn foo a b c f g h' }, // related, but five tokens changed
      ]),
      new Set(),
    ),
  );
  assert.equal(s.episodes[0]?.recovery, undefined);
  assert.equal(s.episodes[1]?.recovery?.kind, 'rewrite');
});

test('detect: a shell helper is named by its program', () => {
  const s = detect(
    parseTranscript(
      'f',
      transcript('s1', [
        {
          tool: 'mcp__browser__navigate',
          input: { url: 'http://localhost:3000' },
          fails: 'navigation failed',
        },
        { bash: 'pnpm dev --port 3000' },
        { tool: 'mcp__browser__navigate', input: { url: 'http://localhost:3000' } },
      ]),
      new Set(),
    ),
  );
  assert.deepEqual(s.episodes[0]?.recovery, { kind: 'other-tool', fix: 'Bash(pnpm dev) first' });
});
