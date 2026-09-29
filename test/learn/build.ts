// Synthetic ledgers for the learning tests: Postgres-style recovery chains on chosen days, Twice's
// own interventions, and governance from the CLI.

import type { DatabaseSync } from 'node:sqlite';
import { type Event, FEAT_VER, type Kind, type Provenance } from '../../src/events.ts';
import { deriveIncremental } from '../../src/knowledge/index.ts';
import { type Ledger, openLedger } from '../../src/ledger/index.ts';
import { session } from '../experience/build.ts';

export const NOW = '2026-12-31T00:00:00.000Z';
export const REFUSED = {
  errNorm: 'connect ECONNREFUSED <n>:<n>',
  causeClass: 'service-unavailable',
  causeDetail: ':5432 postgresql',
} as const;
export const A = 'shell:pnpm test';
export const PG = ['service-unavailable', ':5432 postgresql'] as const;

/** Day d of September 2026 at hour h (UTC). */
export const day = (d: number, h = 10, min = 0): string =>
  new Date(
    Date.parse('2026-09-01T00:00:00.000Z') + d * 86_400_000 + (h * 60 + min) * 60_000,
  ).toISOString();

type Session = ReturnType<typeof session>;

/** fail_S -> `docker compose up -d` -> ok: a clean prerequisite chain. `blind` failed retries first. */
export function pgFix(id: string, start: string, o: { ws?: string; blind?: number } = {}) {
  const s = session(id, { workspace: o.ws ?? 'ws-a', start });
  s.user('run the tests');
  const fail = s.sh('pnpm test', 'fail', REFUSED);
  for (let i = 0; i < (o.blind ?? 0); i++) s.sh('pnpm test', 'fail', REFUSED);
  const fix = s.sh('docker compose up -d');
  const ok = s.sh('pnpm test');
  return { s, fail, fix, ok };
}

/** fail_S, then (after `waitMs`) a blind retry that fails or succeeds; never fixed. */
export function pgBlind(
  id: string,
  start: string,
  ok: boolean,
  o: { ws?: string; waitMs?: number } = {},
) {
  const s = session(id, { workspace: o.ws ?? 'ws-a', start });
  s.user('run the tests');
  const fail = s.sh('pnpm test', 'fail', REFUSED);
  s.wait(o.waitMs ?? 0);
  const retry = ok ? s.sh('pnpm test') : s.sh('pnpm test', 'fail', REFUSED);
  return { s, fail, retry };
}

/** Twice's own intervention event (a hook, simulated by the lab). */
export function intervention(
  s: Session,
  refCallId: string | undefined,
  objectId: string,
  o: { level?: string; at?: string; mode?: string; probe?: string } = {},
): string {
  const last = s.events.at(-1);
  const ts = new Date(Date.parse(last?.ts ?? day(0)) + 500).toISOString();
  const sessionId = last?.sessionId ?? 's';
  const e: Event = {
    id: `twice:${sessionId}:${refCallId ?? 'prompt'}:${objectId}:${o.at ?? 'post_failure'}`,
    ts,
    sessionId,
    stream: 'main',
    runtime: 'lab',
    channel: 'lab',
    workspace: last?.workspace ?? 'ws-a',
    actor: 'twice',
    kind: 'intervention',
    provenance: 'twice',
    sidechain: false,
    features: {},
    featVer: FEAT_VER,
    payload: {
      objectId,
      level: o.level ?? 'context',
      at: o.at ?? 'post_failure',
      mode: o.mode ?? 'live',
      message: `[twice:${objectId}] known issue`,
      ...(o.probe ? { probe: o.probe } : {}),
    },
  };
  if (refCallId !== undefined) e.refCallId = refCallId;
  s.events.push(e);
  return e.id;
}

let govN = 0;
/** approve / off / forget / correct / teach from the CLI on a TTY. */
export function cli(
  kind: Kind,
  ts: string,
  payload: Record<string, unknown>,
  o: {
    workspace?: string;
    provenance?: Provenance;
    channel?: Event['channel'];
    sessionId?: string;
  } = {},
): Event {
  const channel = o.channel ?? 'cli-tty';
  return {
    id: `cli:${kind}:${++govN}:${ts}`,
    ts,
    sessionId: o.sessionId ?? 'cli',
    stream: 'main',
    runtime: channel === 'cli-tty' ? 'cli' : 'mcp',
    channel,
    workspace: o.workspace ?? 'ws-a',
    actor: channel === 'cli-tty' ? 'user' : 'agent',
    kind,
    provenance: o.provenance ?? 'user-said',
    sidechain: false,
    features: {},
    featVer: FEAT_VER,
    payload,
  };
}

export const target = (kind: 'lesson' | 'policy' | 'fact', anchorEventId: string, keyVer = 1) => ({
  target: { kind, anchorEventId, key: ['stale'], keyVer },
});

/** A ledger with these events, derived. */
export function derived(events: Event[]): Ledger {
  const ledger = openLedger(':memory:');
  ledger.append(events, { now: NOW });
  deriveIncremental(ledger);
  return ledger;
}

export const rows = (db: DatabaseSync, sql: string, ...p: (string | number)[]) =>
  db
    .prepare(sql)
    .all(...p)
    .map((r) => ({ ...r })) as Record<string, string | number | null>[];

/** The Postgres lesson's id in a derived db (exactly one lesson expected). */
export function onlyLesson(db: DatabaseSync): string {
  const ls = rows(db, 'SELECT id FROM lessons');
  if (ls.length !== 1) throw new Error(`expected 1 lesson, got ${ls.length}`);
  return String(ls[0]?.id);
}

export const cell = (db: DatabaseSync, ws = 'ws-a') =>
  rows(db, 'SELECT * FROM lesson_cells WHERE workspace = ?', ws)[0];

/** Two formation units (days 0, 1), then `n` held-out units each with a blind failed retry and a
 * fix (one untreated failure, one treated success per unit). Verified at n = 3. */
export function verifiedCorpus(n = 3, ws = 'ws-a'): Event[] {
  const out: Event[] = [];
  out.push(
    ...pgFix(`f0-${ws}`, day(0), { ws }).s.events,
    ...pgFix(`f1-${ws}`, day(1), { ws }).s.events,
  );
  for (let i = 0; i < n; i++)
    out.push(...pgFix(`h${i}-${ws}`, day(2 + i), { ws, blind: 1 }).s.events);
  return out;
}
