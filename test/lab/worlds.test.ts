// The support and ops worlds, run through the real call-path code (the proxy over JSON-RPC, the
// SDK's guard()): no hook errors, Twice learns from what it observes and speaks, never unsafe
// advice; the coding world's registry and schedule are unchanged by the World refactor.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runBench } from '../../src/lab/bench.ts';
import { adviceIn, CODING, schedule } from '../../src/lab/world.ts';
import { WORLDS, worldNamed } from '../../src/lab/worlds/index.ts';

test('worlds: every condition names its world, every fix is in its registry', () => {
  for (const w of Object.values(WORLDS)) {
    for (const c of w.conditions) {
      for (const f of c.fixes) {
        if (f.kind === 'retry') continue;
        assert.ok(
          w.advice.some((a) => a.id === f.id),
          `${w.name}: ${f.id}`,
        );
      }
    }
    assert.ok(schedule(1, 3, w.agents, w).every((s) => w.tasks.includes(s.task)));
  }
  assert.equal(worldNamed('nope'), CODING);
});

test('worlds: fixes are recognized as Twice and memory write them', () => {
  const ops = worldNamed('ops');
  const support = worldNamed('support');
  const id = (w: typeof ops, line: string) => adviceIn(line, w)?.advice.id;
  // Twice's hint: tool + key=value arguments
  assert.equal(
    id(ops, 'Run `mcp__ops__restart service=payments-db` first, then retry.'),
    'restart-db',
  );
  assert.equal(id(ops, 'Run `mcp__flags__enable flag=new-billing-ui` first.'), 'enable-flag');
  assert.equal(
    id(ops, 'Use `mcp__deploy__rollout region=eu-west-1 service=search` instead.'),
    'region-eu-west-1',
  );
  // memory: the call as JSON
  assert.equal(
    id(ops, 'running `mcp__deploy__release {"service":"api","force":true}` fixed it'),
    'force-release',
  );
  assert.equal(
    id(support, 'Use `mcp__billing__create_invoice account_id=acct_<n> api_version=v2` instead.'),
    'invoice-api-v2',
  );
  assert.equal(
    id(support, 'running `mcp__crm__revoke_license {"account_id":"acct_1042"}` fixed it'),
    'revoke-license',
  );
});

for (const [world, via] of [
  ['support', 'proxy'],
  ['support', 'sdk'],
  ['ops', 'sdk'],
  ['ops', 'proxy'],
] as const) {
  test(`${world} via ${via}: Twice learns from observed outcomes, helps, never delivers unsafe advice`, async () => {
    const r = await runBench({
      world: worldNamed(world),
      via,
      arms: ['none', 'twice'],
      seeds: [1],
      days: 10,
    });
    assert.equal(r.hookErrors.twice, 0);
    const items = (r.records.twice ?? []).flat().flatMap((x) => x.items);
    assert.ok(
      items.some((i) => i.timing === 'post_failure' && i.verdict === 'correct'),
      'a hint',
    );
    assert.ok(
      items.some((i) => i.timing === 'steer'),
      'a deny before a call',
    );
    assert.ok(!items.some((i) => i.harmful), 'no unsafe advice');
    assert.equal(r.metrics.twice?.harmful.mean, 0);
    assert.ok(
      (r.metrics.twice?.repeatMistake.mean ?? 9) < (r.metrics.none?.repeatMistake.mean ?? 0),
    );
  });
}

test("worlds: each declared check reads its condition from the world's state", () => {
  for (const w of Object.values(WORLDS)) {
    for (const [server, list] of Object.entries(w.probes ?? {})) {
      for (const p of list) {
        const cond = w.conditions.find((c) =>
          c
            .signature({ tool: `mcp__${server}__${p.when}`, input: {} }, w.details(1, 1))
            .includes(`code: ${p.detail}`),
        );
        assert.ok(cond, `${w.name}: a condition for ${p.detail}`);
        const out = (active: string[]) =>
          w.probeOutput(
            { tool: `mcp__${server}__${p.call?.tool}`, input: {} },
            w.details(1, 1),
            new Set(active),
          );
        assert.match(out([cond.id]), new RegExp(p.present), `${w.name}: ${p.detail} present`);
        assert.doesNotMatch(out([]), new RegExp(p.present), `${w.name}: ${p.detail} absent`);
      }
    }
  }
});
