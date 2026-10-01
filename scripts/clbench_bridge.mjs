#!/usr/bin/env node
// Native CL-Bench actions -> existing Twice events. No shell execution or hidden scorer access.
// One JSON request on stdin. Retrieval is pure and can run on a frozen event snapshot.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pos = process.argv.indexOf('--twice');
if (pos < 0 || !process.argv[pos + 1]) throw new Error('--twice source checkout required');
const root = resolve(process.argv[pos + 1]);
const imp = (path) => import(pathToFileURL(join(root, path)));
const { cardsOf, indexCards, heldOut, cardLine } = await imp('src/core/deliver.ts');
const { openLedger } = await imp('src/ledger/index.ts');
const { deriveIncremental } = await imp('src/knowledge/index.ts');
const { callFeatures, resultFeatures, messageFeatures } = await imp('src/features.ts');
const { FEAT_VER } = await imp('src/events.ts');
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const req = JSON.parse(readFileSync(0, 'utf8'));
if (typeof req.store_path !== 'string' || typeof req.environment_lineage !== 'string') {
  throw new Error('store_path and observable environment_lineage required');
}
// The actor owns a directory; SQLite owns one file within it.
const path = join(resolve(req.store_path), 'twice.db');
if (req.observation && typeof req.observation === 'object') {
  const { content, instance_complete } = req.observation;
  req.observation = content;
  req.instance_complete = instance_complete;
}
if (req.op === 'reset') {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(path + suffix)) unlinkSync(path + suffix);
  }
  console.log(JSON.stringify({ audit: { reset: true }, usage_events: [] }));
  process.exit(0);
}
if (!['retrieve', 'observe', 'audit'].includes(req.op)) throw new Error('unsupported operation');
if (req.frozen && req.op === 'observe')
  throw new Error('learning prohibited under frozen evaluation');
// Opening an absent store for retrieval would mutate state; empty memory needs no database.
let ledger;
if (existsSync(path) || req.op === 'observe') ledger = openLedger(path);
const events = ledger?.allSessions().flatMap((sid) => ledger.sessionEvents(sid)) ?? [];
const cards = cardsOf(events).filter((c) => c.workspace === req.environment_lineage);
const sid = `clb-${hash([req.environment_lineage, req.instance_id ?? '', req.run_id ?? '']).slice(0, 32)}`;
const audit = {
  events: events.length,
  playbooks: cards.length,
  supported: cards.filter((c) => c.support > 0).length,
  state_sha256: hash(events),
  task_success_learning: false,
  coverage: 'native tool outcomes only; terminal completion is not treated as success',
};
if (req.op === 'retrieve') {
  const { shown } = indexCards(cards.filter((c) => !heldOut(sid, c.id)));
  ledger?.close();
  console.log(
    JSON.stringify({
      context: shown.map(cardLine).join('\n'),
      audit: { ...audit, delivered: shown.length },
      usage_events: [],
    }),
  );
} else if (req.op === 'audit') {
  ledger?.close();
  console.log(JSON.stringify({ audit, usage_events: [] }));
} else {
  if (!req.action || typeof req.observation !== 'string' || typeof req.prompt !== 'string') {
    throw new Error('action, ordinary observation and current prompt required');
  }
  // SQL is a native MCP-like action, not a fabricated shell invocation. Future task data and
  // evaluator metadata are deliberately absent from this bridge contract.
  const action = req.action;
  const name = String(action.action ?? 'action')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_');
  const tool = `mcp__clbench__${name}`;
  const f = callFeatures(tool, action);
  const count = ledger.count();
  const at = new Date(Date.UTC(2026, 0, 1) + count * 1000).toISOString();
  const base = {
    ts: at,
    sessionId: sid,
    stream: 'main',
    runtime: 'sdk',
    channel: 'sdk',
    workspace: req.environment_lineage,
    actor: 'agent',
    provenance: 'agent-action',
    sidechain: false,
    featVer: FEAT_VER,
  };
  const callId = `clb:${sid}:${count}:call`;
  // Only observable, domain-native textual failure markers; never infer success from completion.
  const failed =
    /(?:SQL (?:error|execution error)|^ERROR:|INCORRECT\.|TIMED OUT|budget exceeded)/im.test(
      req.observation,
    );
  const result = resultFeatures(f, req.observation, failed);
  ledger.append(
    [
      {
        ...base,
        id: `clb:${sid}:${count}:prompt`,
        actor: 'user',
        kind: 'user_message',
        provenance: 'user-said-unattested',
        features: messageFeatures(req.prompt),
        payload: { text: req.prompt },
      },
      { ...base, id: callId, kind: 'tool_call', features: f, payload: { input: action } },
      {
        ...base,
        id: `clb:${sid}:${count}:result`,
        actor: 'tool',
        provenance: 'observed-outcome',
        kind: 'tool_result',
        refCallId: callId,
        features: result,
        payload: { text: req.observation },
      },
    ],
    { now: at },
  );
  if (req.instance_complete) deriveIncremental(ledger);
  const updated = ledger.allSessions().flatMap((s) => ledger.sessionEvents(s));
  const next = cardsOf(updated).filter((c) => c.workspace === req.environment_lineage);
  ledger.close();
  console.log(
    JSON.stringify({
      audit: {
        ...audit,
        events: updated.length,
        playbooks: next.length,
        state_sha256: hash(updated),
      },
      usage_events: [],
    }),
  );
}
