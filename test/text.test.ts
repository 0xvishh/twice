import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commandKey,
  errorLine,
  maskNames,
  normalize,
  redactSecrets,
  tokenDiff,
} from '../src/text.ts';

test('normalize collapses paths, hashes and numbers', () => {
  assert.equal(
    normalize("fatal: cannot open '/home/dev/app/.git/index' at 3f9a2b1c line 42"),
    "fatal: cannot open '<path>' at <hex> line <n>",
  );
});

test('secrets are always redacted', () => {
  const s = redactSecrets(
    'curl -H "Authorization: Bearer abcd1234efgh5678" sk-ant-api03-aaaaaaaaaaaaaaaaaaaa',
  );
  assert.ok(!s.includes('abcd1234efgh5678'));
  assert.ok(!s.includes('sk-ant-api03'));
});

test('errorLine skips the exit code and prefers the error', () => {
  assert.equal(errorLine('Exit code 1\nWARNING: noisy\nError: boom\nmore'), 'Error: boom');
  assert.equal(errorLine('Exit code 2\nsomething odd'), 'something odd');
});

test('commandKey ignores cd, env vars and sudo', () => {
  assert.equal(commandKey('cd /x && NODE_ENV=test pnpm test --run'), 'pnpm test');
  assert.equal(commandKey('sudo /usr/bin/git -C /repo status'), 'git');
  assert.equal(commandKey('(apt-get install -y foo || true)'), 'apt-get install');
});

test('tokenDiff shows what the fix changed', () => {
  assert.equal(tokenDiff('git checkout main', 'git -C /wt checkout main'), '+-C +<path>');
});

test('errorLine drops tool_use_error tags', () => {
  assert.equal(
    errorLine('<tool_use_error>String to replace not found in file.</tool_use_error>'),
    'String to replace not found in file.',
  );
});

test('maskNames hides names and quotes but leaves placeholders alone', () => {
  assert.equal(
    maskNames("Read: cannot open src/app.ts in 'my-repo' at <path>"),
    'Read: cannot open <name> in <q> at <path>',
  );
});
