import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commandKey,
  errorLine,
  maskFix,
  maskNames,
  maskSignature,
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

test('common credential shapes are redacted, and nothing else in the line', () => {
  const npm = `npm_${'a1B2'.repeat(9)}`;
  const table: [string, string, string][] = [
    ['DB_PASSWORD=Hunter2Hunter2 pnpm migrate', 'Hunter2Hunter2', 'pnpm migrate'],
    ['PGPASSWORD=Hunter2Hunter2 psql', 'Hunter2Hunter2', 'psql'],
    ['export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENG', 'wJalrXUtnFEMIK7MDENG', 'export'],
    ['psql postgres://app:Hunter2Hunter2@db.internal/app', 'Hunter2Hunter2', 'db.internal/app'],
    [`NPM_TOKEN=${npm} npm publish`, npm, 'npm publish'],
    [`//registry.npmjs.org/:_authToken ${npm}`, npm, 'registry'],
    ['{"password":"Hunter3Hunter3","user":"app"}', 'Hunter3Hunter3', '"user":"app"'],
    ['{"api_key": "k3y-v4lue-here"}', 'k3y-v4lue-here', 'api_key'],
    [
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nnext',
      'MIIEowIBAAKCAQEA',
      'next',
    ],
    ["GITHUB_TOKEN='ghx-abc123' gh pr list", 'ghx-abc123', 'gh pr list'],
  ];
  for (const [text, secret, kept] of table) {
    const out = redactSecrets(text);
    assert.ok(!out.includes(secret), out);
    assert.ok(out.includes('<secret>'), out);
    assert.ok(out.includes(kept), out);
  }
  // ordinary text and commands are untouched
  for (const text of [
    'NODE_ENV=test pnpm test',
    'git push origin main',
    'http://localhost:3000/a',
  ]) {
    assert.equal(redactSecrets(text), text);
  }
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

test('normalize keeps a URL as an endpoint: only its ids are volatile', () => {
  assert.equal(
    normalize('curl -sS https://api.x.dev/v1/orders/48213?page=2', 500),
    'curl -sS https://api.x.dev/v1/orders/<n>?page=2',
  );
  assert.equal(
    normalize('see /home/dev/x.ts:12 and http://localhost:3000/a', 500),
    'see <path>:<n> and http://localhost:<n>/a',
  );
  assert.equal(
    tokenDiff('curl https://api.x.dev/v1/orders', 'curl https://api.x.dev/v2/orders'),
    '+https://api.x.dev/v2/orders -https://api.x.dev/v1/orders',
  );
  assert.equal(tokenDiff('curl https://x.dev/orders/4821', 'curl https://x.dev/orders/4822'), '');
});

test('tokenDiff shows what the fix changed', () => {
  assert.equal(tokenDiff('git checkout main', 'git -C /wt checkout main'), '+-C +<path>');
  // an added env assignment or sudo is a change only when asked for (variant detection)
  const env = 'NODE_OPTIONS=--max-old-space-size=4096 pnpm build';
  assert.equal(tokenDiff('pnpm build', env), '');
  assert.equal(tokenDiff('pnpm build', env, true), '+NODE_OPTIONS=--max-old-space-size=<n>');
  assert.equal(tokenDiff('apt-get install x', 'sudo apt-get install x', true), '+sudo');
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

test('share masking never shows service, database or client names', () => {
  const leaks = ['tenpo', 'qa_demo', 'ada_ceramics', 'webhook_registrations'];
  const shown = [
    maskSignature('Bash(ssh): Unit tenpo-rt@qa_demo_realistic.service failed for ada_ceramics'),
    maskFix('variant', '+<q>systemctl -stop -tenpo-gw@qa_demo_aurora +webhook_registrations'),
    maskFix('prerequisite', 'run first: ./scripts/tenpo_seed.sh qa_demo_full'),
  ].join('\n');
  for (const leak of leaks) assert.ok(!shown.includes(leak), `${leak} leaked: ${shown}`);
  assert.equal(
    maskSignature('mcp__Claude_Browser__computer: No site is open in this tab.'),
    'mcp__Claude_Browser__computer: No site is open in this tab.',
  );
  assert.equal(maskFix('variant', '+-C +<path>'), '+-C +<path>');
  assert.equal(maskFix('other-tool', 'Bash(tenpo_seed) first'), 'Bash(<name>) first');
});
