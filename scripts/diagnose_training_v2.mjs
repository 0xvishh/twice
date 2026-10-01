#!/usr/bin/env node
import { createHash } from 'node:crypto';
// Read only one COMPLETED training artifact. No ledger, model, panel or SQL store access.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (key) => process.argv[process.argv.indexOf(key) + 1];
if (!process.argv.includes('--twice') || !process.argv.includes('--training')) {
  throw new Error('--twice pinned source and --training completed native JSON required');
}
const root = resolve(arg('--twice'));
const file = resolve(arg('--training'));
if (!/-learn-k\d+-i[^/]+\.json$/.test(file)) throw new Error('only learn artifacts accepted');
const raw = readFileSync(file);
const x = JSON.parse(raw);
if (x.status !== 'completed' || !x.interactions?.length) throw new Error('completed training only');
const imp = (name) => import(pathToFileURL(join(root, name)));
const { callFeatures, resultFeatures, messageFeatures } = await imp('src/features.ts');
const { tracesOf } = await imp('src/core/trace.ts');
const { episodesOf, playbooksOf, isVerifier } = await imp('src/core/compile.ts');
const { FEAT_VER } = await imp('src/events.ts');
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const events = [];
const sqlForms = [],
  sqlFeatures = [];
for (const [i, turn] of x.interactions.entries()) {
  const action = turn.response.action;
  const tool = `mcp__clbench__${String(action.action ?? 'action')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')}`;
  const f = callFeatures(tool, action);
  const observation = turn.observation.content;
  const failed =
    /(?:SQL (?:error|execution error)|^ERROR:|INCORRECT\.|TIMED OUT|budget exceeded)/im.test(
      observation,
    );
  const base = {
    sessionId: 'training-only-replay',
    ts: new Date(Date.UTC(2026, 0, 1) + i * 3000).toISOString(),
    stream: 'main',
    runtime: 'sdk',
    channel: 'sdk',
    workspace: 'read-only-diagnostic',
    actor: 'agent',
    provenance: 'agent-action',
    sidechain: false,
    featVer: FEAT_VER,
  };
  events.push({
    ...base,
    id: `${i}:prompt`,
    kind: 'user_message',
    actor: 'user',
    provenance: 'user-said-unattested',
    features: messageFeatures(turn.query.prompt),
    payload: { text: turn.query.prompt },
  });
  events.push({
    ...base,
    ts: new Date(Date.UTC(2026, 0, 1) + i * 3000 + 1000).toISOString(),
    id: `${i}:call`,
    kind: 'tool_call',
    features: f,
    payload: { input: action },
  });
  events.push({
    ...base,
    ts: new Date(Date.UTC(2026, 0, 1) + i * 3000 + 2000).toISOString(),
    id: `${i}:result`,
    kind: 'tool_result',
    actor: 'tool',
    provenance: 'observed-outcome',
    refCallId: `${i}:call`,
    features: resultFeatures(f, observation, failed),
    payload: { text: observation },
  });
  if (action.action === 'QUERY') {
    sqlForms.push(hash(action.content));
    sqlFeatures.push(f);
  }
}
const traces = tracesOf(events),
  steps = traces.flatMap((t) => t.steps);
const { episodes, attempts } = episodesOf(traces);
const failedGoals = new Set(steps.filter((s) => s.outcome === 'fail').map((s) => s.goal));
const counts = (values) =>
  Object.fromEntries([...new Set(values)].map((v) => [v, values.filter((q) => q === v).length]));
const report = {
  kind: 'read-only actual training replay through frozen v2 pure compiler',
  training_artifact_sha256: createHash('sha256').update(raw).digest('hex'),
  actions: steps.length,
  reconstructed_events: events.length,
  traces: traces.length,
  outcomes: counts(steps.map((s) => s.outcome)),
  goal_counts: counts(steps.map((s) => s.goal)),
  eligible_verifier_steps: steps.filter((s) => isVerifier(s.goal)).length,
  failed_goal_identities: failedGoals.size,
  attempts: attempts.length,
  episodes: episodes.length,
  compiled_playbooks: playbooksOf(episodes).length,
  attested_intent_word_count: traces.reduce((n, t) => n + t.words.length, 0),
  sql_actions: sqlForms.length,
  distinct_raw_sql_hashes: new Set(sqlForms).size,
  distinct_sql_feature_command_forms: new Set(sqlFeatures.map((f) => f.cmdNorm)).size,
  sql_actions_with_input_tokens: sqlFeatures.filter((f) => f.inputTokens?.length).length,
  sql_actions_with_input_flow: sqlFeatures.filter((f) => f.flowIn?.length).length,
  scope:
    'ordinary completed training prompt/action/observation only; no hidden metadata, frozen panels, actual store mutations or provider requests',
};
if (process.argv.includes('--output'))
  writeFileSync(resolve(arg('--output')), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report));
