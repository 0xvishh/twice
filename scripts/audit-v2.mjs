#!/usr/bin/env node
// Source-level diagnostics, not benchmark results. No model, network, or persistent state.
// node scripts/audit-v2.mjs --twice /absolute/path/to/caaf91f-checkout
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const index = process.argv.indexOf('--twice');
if (index < 0 || !process.argv[index + 1]) {
  throw new Error('Usage: node scripts/audit-v2.mjs --twice /path/to/v2-checkout');
}
const root = resolve(process.argv[index + 1]);
const { keyOf, playbooksOf } = await import(pathToFileURL(`${root}/src/core/compile.ts`));
const { goalOf } = await import(pathToFileURL(`${root}/src/core/trace.ts`));
const { verify } = await import(pathToFileURL(`${root}/src/core/verify.ts`));
const step = (cmd) => {
  const goal = goalOf('shell', 'shell:python', cmd);
  return { cmd, cmdNorm: cmd, key: keyOf({ goal, cmdNorm: cmd }) };
};
const correct = [
  step('python tools/setup.py alpha --mode=good'),
  step('python tools/runtests.py tests/test_a.py'),
];
const changed = [
  step('python tools/setup.py beta --mode=wrong'),
  step('python tools/runtests.py tests/test_b.py'),
];
const goal = goalOf('shell', 'shell:python', correct[1].cmd);
const episode = (session, lts, delivered = []) => ({
  session,
  workspace: 'diagnostic-repo',
  lts,
  goal,
  label: goal,
  trigger: 'start',
  sig: null,
  nums: [],
  steps: correct,
  sources: [],
  calls: 8,
  waste: 6,
  ms: 100,
  words: [],
  delivered,
  heldOut: [],
});
const episodes = [
  episode('formation-1', '2026-10-01T00:00:00Z'),
  episode('formation-2', '2026-10-01T00:00:30Z'),
];
const [playbook] = playbooksOf(episodes);
const attempt = (session, executed, lts, delivered = []) => ({
  session,
  workspace: playbook.workspace,
  lts,
  goal,
  ok: true,
  ran: new Set(executed.map((s) => s.key)),
  sig: null,
  nums: [],
  slice: executed.map((s) => s.key),
  delivered,
  heldOut: [],
});
const inspect = (attempts, p = playbook) => verify([p], attempts)[0];
const original = inspect(episodes.map((e) => attempt(e.session, correct, e.lts)));
const reversed = inspect(episodes.map((e) => attempt(e.session, [...correct].reverse(), e.lts)));
const wrongArguments = inspect(episodes.map((e) => attempt(e.session, changed, e.lts)));
const onlyTreated = {
  ...playbook,
  episodes: episodes.map((e) => ({ ...e, delivered: [playbook.id] })),
};
const treated = inspect(
  episodes.map((e) => attempt(e.session, correct, e.lts, [playbook.id])),
  onlyTreated,
);
const result = {
  source: root,
  diagnosticOnly: true,
  sourceSessionsCountAsVerification: original.state === 'verified',
  verificationSupport: original.support,
  sourceSessionSeparationSeconds: 30,
  reversedExecutionCredited: reversed.state === 'verified',
  changedPositionalAndFlagArgumentsHaveSameKeys: correct.every((s, i) => s.key === changed[i].key),
  changedArgumentsCredited: wrongArguments.state === 'verified',
  baselineWhenEveryEpisodeWasTreated: treated.baseCalls,
  actualUntreatedEpisodes: onlyTreated.episodes.filter((e) => !e.delivered.length).length,
};
assert.equal(result.sourceSessionsCountAsVerification, true);
assert.equal(result.reversedExecutionCredited, true);
assert.equal(result.changedArgumentsCredited, true);
assert.equal(result.actualUntreatedEpisodes, 0);
assert.equal(result.baselineWhenEveryEpisodeWasTreated, 8);
console.log(JSON.stringify(result, null, 2));
