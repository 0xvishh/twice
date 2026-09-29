// End to end on synthetic data: Claude Code transcript -> adapter -> ledger -> L1 derivation.
// Guards the field contract between src/features.ts, src/ledger and src/experience.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTranscript } from '../../src/adapters/claude-code.ts';
import type { Event } from '../../src/events.ts';
import { deriveSession } from '../../src/experience/index.ts';
import { openLedger } from '../../src/ledger/index.ts';
import { transcript } from '../transcript.ts';

const REFUSED = 'Error: connect ECONNREFUSED 127.0.0.1:5432';

function viaLedger(events: Event[]): Event[] {
  const ledger = openLedger(':memory:');
  try {
    ledger.append(events, { now: '2026-09-02T00:00:00.000Z' });
    return ledger.sessionEvents(events[0]?.sessionId ?? '');
  } finally {
    ledger.close();
  }
}

function parse(sessionId: string, steps: Parameters<typeof transcript>[1]): Event[] {
  return parseTranscript(`/p/${sessionId}.jsonl`, transcript(sessionId, steps), new Set()).events;
}

test('pipeline: a missing service becomes a prerequisite incident, same through the ledger', () => {
  const events = parse('pipe-1', [
    { user: 'run the tests please' },
    { bash: 'pnpm test', fails: REFUSED },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const direct = deriveSession(events);
  const stored = deriveSession(viaLedger(events));
  assert.deepEqual(stored, direct);

  assert.equal(direct.episodes.length, 1);
  assert.equal(direct.episodes[0]?.intent, 'run the tests please');
  assert.equal(direct.episodes[0]?.cost.toolCalls, 3);
  assert.ok((direct.episodes[0]?.cost.tokens ?? 0) > 0);
  assert.equal(direct.incidents.length, 1);
  const inc = direct.incidents[0];
  assert.equal(inc?.resolutionKind, 'prerequisite');
  assert.equal(inc?.causeClass, 'service-unavailable');
  assert.equal(inc?.causeDetail, ':5432 postgresql');
  assert.equal(inc?.actionKey, 'shell:pnpm test');
  assert.equal(inc?.resolutionKey, 'docker compose up -d postgres');
  assert.equal(inc?.safety, 'safe');
  assert.equal(direct.episodes[0]?.outcome, 'success');
});

test('pipeline: the adapter fills userTokens, so a human instruction is recognised', () => {
  const events = parse('pipe-2', [
    { user: 'run the tests' },
    { bash: 'pnpm test', fails: REFUSED },
    { user: 'start postgres with docker first' },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const { incidents } = deriveSession(viaLedger(events));
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0]?.resolutionKind, 'human-instructed');
  assert.equal(incidents[0]?.resolutionKey, 'docker compose up -d postgres');
});

test('pipeline: a Twice-censored result is excluded, never a lesson', () => {
  const events = parse('pipe-3', [
    { user: 'run the tests' },
    { bash: 'pnpm test', fails: '[twice:block] start postgres first' },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const { actions, incidents } = deriveSession(viaLedger(events));
  assert.equal(actions[0]?.outcome, 'censored');
  assert.equal(actions[0]?.censored, true);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0]?.resolutionKind, 'excluded');
  assert.deepEqual(incidents[0]?.resolutionSteps, []);
});

test('pipeline: a suggestion printed by the failing tool marks the fix read-suggested', () => {
  const events = parse('pipe-4', [
    { user: 'run the tests' },
    { bash: 'pnpm test', fails: `${REFUSED}\nhint: run \`docker compose up -d postgres\`` },
    { bash: 'docker compose up -d postgres' },
    { bash: 'pnpm test' },
  ]);
  const { incidents } = deriveSession(viaLedger(events));
  assert.equal(incidents[0]?.resolutionKind, 'prerequisite');
  assert.equal(incidents[0]?.safety, 'read-suggested');
});
