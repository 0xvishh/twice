import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTranscript } from '../src/claude-code.ts';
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

test('parser: pairs results, dedupes usage per message, skips injected lines', () => {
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
  assert.deepEqual(kinds, ['usage', 'tool_call', 'tool_result', 'interrupt']);
  const usage = events[0];
  assert.equal(usage?.kind === 'usage' && usage.tokens, 200); // 10 + 90 + 10% of 1000, counted once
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
