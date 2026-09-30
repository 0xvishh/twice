// L2-L5 knowledge (docs/GRAPH_SCHEMA.md): lessons and their cells, facts, user policies, evidence,
// interventions, relations and changes, derived from the ledger and the L1 tables in the same db.
// fold() re-derives all of it in one pass; src/knowledge calls it whenever the ledger changed, so
// incremental derivation equals a rebuild by construction.

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { UNPLACED_LTS } from '../events.ts';
import { h, KEY_VER, type ResolutionStep, unitOf } from '../experience/index.ts';
import { checksOf, type LearnedCheck, READS } from './checks.ts';
import {
  type ConvGov,
  type FactRow,
  foldConversation,
  type Message,
  type PolicyRow,
  type RelationRow,
} from './conversation.ts';
import { type ArgObs, type Exposure, exposureOf } from './exposure.ts';
import {
  BASE_RATE_UNITS,
  type Gate,
  gate,
  PBAR,
  POOLED_MIN_TRIALS,
  PRIOR,
  transferredPrior,
} from './gate.ts';
import {
  type ActionRow,
  type BaseObs,
  type Compliance,
  cellKey,
  deliveriesOf,
  type Gov,
  type GovKind,
  type IncidentRow,
  type Intervention,
  indexActions,
  isSibling,
  type Lesson,
  lessonOf,
  matcher,
  type Outcome,
  trialsOf,
  worstSafety,
} from './lessons.ts';
import {
  type CellRow,
  type ChangeRow,
  type EvidenceRow,
  effectiveState,
  replayLesson,
  TRANSFERS,
} from './replay.ts';
import { type Strategy, strategiesOf } from './strategy.ts';

export { extract } from './conversation.ts';
export { gate, PBAR } from './gate.ts';
export { lessonOf, stepKey } from './lessons.ts';
export { effectiveState } from './replay.ts';
export type { CellRow, FactRow, PolicyRow };

// ---------------------------------------------------------------------------------------------
// Schema.

export const LEARN_TABLES = {
  lessons: [
    'id',
    'key_ver',
    'tool_class',
    'action_key',
    'cause_class',
    'cause_detail',
    'resolution_kind',
    'resolution_key',
    'resolution_steps',
    'safety',
    'text',
  ],
  lesson_cells: [
    'lesson_id',
    'workspace',
    'runtime',
    'state',
    'level',
    'at',
    'approved',
    'a',
    'b',
    'c',
    'd',
    'heldout_a',
    'heldout_b',
    'heldout_c',
    'heldout_d',
    'alpha',
    'beta',
    'base_rate_hits',
    'base_rate_n',
    'followed_success',
    'followed_failure',
    'ignored_success',
    'ignored_failure',
    'units',
    'formed_lts',
    'state_since_lts',
    'last_evidence_lts',
    'evidence_cutoff_lts',
  ],
  facts: [
    'id',
    'kind',
    'workspace',
    'subject_key',
    'subject_text',
    'value',
    'authority',
    'source_event_id',
    'valid_from_lts',
    'valid_to_lts',
    'superseded_by',
    'state',
  ],
  policies: [
    'id',
    'workspace',
    'subject_key',
    'polarity',
    'text',
    'level',
    'at',
    'authority',
    'verification',
    'source_event_id',
    'state',
    'state_since_lts',
  ],
  evidence: ['object_id', 'cell_key', 'dimension', 'event_id', 'unit_id', 'runtime', 'lts'],
  /** The calls of A a lesson's condition catches here, from its first attempts' arguments. */
  exposures: ['lesson_id', 'workspace', 'arg', 'op', 'value', 'hits', 'misses'],
  /** A read-only call whose output marked a lesson's condition here (learned checks). */
  checks: ['lesson_id', 'workspace', 'tool', 'args', 'field', 'value', 'hits', 'misses'],
  /** A cheaper form of a call that reached the same pass (learned from successes). */
  strategies: [
    'id',
    'workspace',
    'action_key',
    'from_cmd',
    'to_cmd',
    'n_from',
    'n_to',
    'ms_from',
    'ms_to',
  ],
  interventions: [
    'event_id',
    'object_id',
    'session_id',
    'ref_call_id',
    'level',
    'at',
    'mode',
    'probe',
    'compliance',
    'outcome',
  ],
  relations: ['src', 'type', 'dst', 'lts', 'event_id'],
  changes: [
    'object_id',
    'cell_key',
    'lts',
    'action',
    'from_state',
    'to_state',
    'reason',
    'event_id',
  ],
  fts: ['text', 'kind', 'object_id'],
} as const;
export type LearnTable = keyof typeof LEARN_TABLES;
const NAMES = Object.keys(LEARN_TABLES) as LearnTable[];

export const LEARN_SCHEMA = `
CREATE TABLE IF NOT EXISTS lessons(id TEXT PRIMARY KEY, ${LEARN_TABLES.lessons.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS lessons_action ON lessons(action_key, cause_class, cause_detail);
CREATE TABLE IF NOT EXISTS lesson_cells(${LEARN_TABLES.lesson_cells.join(', ')},
  PRIMARY KEY (lesson_id, workspace, runtime));
CREATE INDEX IF NOT EXISTS lesson_cells_scope ON lesson_cells(workspace, runtime);
CREATE TABLE IF NOT EXISTS facts(id TEXT PRIMARY KEY, ${LEARN_TABLES.facts.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS facts_scope ON facts(workspace, state);
CREATE TABLE IF NOT EXISTS policies(id TEXT PRIMARY KEY, ${LEARN_TABLES.policies.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS policies_scope ON policies(workspace, state);
CREATE TABLE IF NOT EXISTS exposures(${LEARN_TABLES.exposures.join(', ')},
  PRIMARY KEY (lesson_id, workspace));
CREATE TABLE IF NOT EXISTS checks(${LEARN_TABLES.checks.join(', ')},
  PRIMARY KEY (lesson_id, workspace, tool));
CREATE TABLE IF NOT EXISTS strategies(id TEXT PRIMARY KEY, ${LEARN_TABLES.strategies.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS strategies_scope ON strategies(workspace, action_key);
CREATE TABLE IF NOT EXISTS evidence(${LEARN_TABLES.evidence.join(', ')},
  UNIQUE(object_id, cell_key, dimension, event_id));
CREATE TABLE IF NOT EXISTS interventions(event_id TEXT PRIMARY KEY,
  ${LEARN_TABLES.interventions.slice(1).join(', ')});
CREATE INDEX IF NOT EXISTS interventions_object ON interventions(object_id);
CREATE TABLE IF NOT EXISTS relations(${LEARN_TABLES.relations.join(', ')}, PRIMARY KEY (src, type, dst));
CREATE TABLE IF NOT EXISTS changes(${LEARN_TABLES.changes.join(', ')});
CREATE INDEX IF NOT EXISTS changes_object ON changes(object_id);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text, kind UNINDEXED, object_id UNINDEXED,
  tokenize='porter unicode61');
-- alternative_to: sibling lessons, same condition with a different R (value picks the winner).
CREATE VIEW IF NOT EXISTS lesson_siblings AS
  SELECT a.id AS lesson_id, b.id AS sibling_id FROM lessons a JOIN lessons b
  ON a.tool_class = b.tool_class AND a.action_key = b.action_key AND a.cause_class IS b.cause_class
  AND a.cause_detail IS b.cause_detail AND a.id != b.id;
`;

/** Drop every derived L2-L5 table (rebuild). */
export function dropLearn(db: DatabaseSync): void {
  db.exec('DROP VIEW IF EXISTS lesson_siblings');
  for (const t of NAMES) db.exec(`DROP TABLE IF EXISTS ${t}`);
}

// ---------------------------------------------------------------------------------------------
// Reading the inputs.

type Row = Record<string, SQLInputValue>;
const s = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const sn = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (v: unknown): unknown => {
  try {
    return JSON.parse(s(v));
  } catch {
    return null;
  }
};

function readActions(db: DatabaseSync): ActionRow[] {
  return db
    .prepare(
      `SELECT event_id, session_id, stream, episode_id, ord, lts, workspace, runtime, tool_class,
       action_key, cmd_norm, outcome, cause_class, cause_detail, unit_id, censored
       FROM actions ORDER BY session_id, stream, ord`,
    )
    .all()
    .map((r) => ({
      eventId: s(r.event_id),
      sessionId: s(r.session_id),
      stream: s(r.stream),
      episodeId: s(r.episode_id),
      ord: Number(r.ord),
      lts: s(r.lts),
      workspace: s(r.workspace),
      runtime: s(r.runtime),
      toolClass: sn(r.tool_class),
      actionKey: sn(r.action_key),
      cmdNorm: sn(r.cmd_norm),
      outcome: sn(r.outcome),
      causeClass: sn(r.cause_class),
      causeDetail: sn(r.cause_detail),
      unitId: s(r.unit_id),
      censored: r.censored === 1,
    }));
}

function readIncidents(db: DatabaseSync): IncidentRow[] {
  return db
    .prepare(
      `SELECT i.*, a.tool_class AS tc, a.workspace AS ws, a.runtime AS rt FROM incidents i
       JOIN actions a ON a.event_id = i.fail_event_id ORDER BY i.lts, i.id`,
    )
    .all()
    .map((r) => {
      const steps = parse(r.resolution_steps);
      return {
        id: s(r.id),
        failEventId: s(r.fail_event_id),
        actionKey: sn(r.action_key),
        causeClass: sn(r.cause_class),
        causeDetail: sn(r.cause_detail),
        resolutionKind: s(r.resolution_kind),
        resolutionSteps: Array.isArray(steps) ? (steps as ResolutionStep[]) : [],
        resolutionKey: sn(r.resolution_key),
        resolvedEventId: sn(r.resolved_event_id),
        safety: s(r.safety),
        unitId: s(r.unit_id),
        lts: s(r.lts),
        toolClass: sn(r.tc),
        workspace: s(r.ws),
        runtime: s(r.rt),
      };
    });
}

/** Per cause class, the ledger's blind-retry success rate once it has POOLED_MIN_TRIALS, else
 * the default p̄ (LEARNING_MODEL §4). A blind retry is the very next call, the same command: a
 * changed one (`/v1/` -> `/v2/`, `--runInBand`) is a variant, not a retry. */
export function pooledRates(
  db: DatabaseSync,
  tampered = tamperedSessions(db),
): Record<string, number> {
  const rows = db
    .prepare(
      `WITH s AS (SELECT session_id, action_key, cmd_norm, outcome, cause_class, censored,
         LEAD(action_key) OVER w AS nk, LEAD(cmd_norm) OVER w AS ncmd, LEAD(outcome) OVER w AS no,
         LEAD(cause_class) OVER w AS nc, LEAD(censored) OVER w AS ncen
       FROM actions WINDOW w AS (PARTITION BY session_id, stream ORDER BY ord))
       SELECT session_id, cause_class, no FROM s
       WHERE outcome = 'fail' AND censored = 0 AND cause_class IS NOT NULL AND nk = action_key
       AND ncmd IS cmd_norm
       AND ncen = 0 AND (no = 'ok' OR (no = 'fail' AND nc = cause_class))`,
    )
    .all();
  const n = new Map<string, [number, number]>();
  for (const r of rows) {
    if (tampered.has(s(r.session_id))) continue;
    const c = s(r.cause_class);
    const x = n.get(c) ?? [0, 0];
    n.set(c, [x[0] + (r.no === 'ok' ? 1 : 0), x[1] + 1]);
  }
  const out: Record<string, number> = { ...PBAR };
  for (const [c, [ok, total]] of n) if (total >= POOLED_MIN_TRIALS) out[c] = ok / total;
  return out;
}

function tamperedSessions(db: DatabaseSync): Set<string> {
  return new Set(
    db
      .prepare(
        `SELECT DISTINCT session_id FROM events
         WHERE kind = 'tool_call' AND json_extract(feat, '$.tampered') = 1`,
      )
      .all()
      .map((r) => s(r.session_id)),
  );
}

const LEVELS = new Set(['observe', 'explain', 'context', 'steer', 'rewrite', 'validate', 'block']);
const ATS = new Set(['session_start', 'prompt', 'pre_action', 'post_failure']);
const GOV_KINDS = new Set<string>(['approve', 'off', 'forget', 'correct']);

interface Target {
  kind: 'lesson' | 'policy' | 'fact';
  anchorEventId: string;
  key: unknown;
  keyVer: unknown;
}

function targetOf(payload: unknown): Target | null {
  const t = isObj(payload) ? payload.target : null;
  if (!isObj(t) || typeof t.anchorEventId !== 'string') return null;
  if (t.kind !== 'lesson' && t.kind !== 'policy' && t.kind !== 'fact') return null;
  return { kind: t.kind, anchorEventId: t.anchorEventId, key: t.key, keyVer: t.keyVer };
}

// ---------------------------------------------------------------------------------------------
// The fold.

interface Out {
  lessons: Lesson[];
  cells: CellRow[];
  exposures: ExposureRow[];
  checks: LearnedCheck[];
  strategies: Strategy[];
  evidence: EvidenceRow[];
  changes: ChangeRow[];
  interventions: Record<string, unknown>[];
  policies: PolicyRow[];
  facts: FactRow[];
  relations: RelationRow[];
}

export interface ExposureRow extends Exposure {
  lessonId: string;
  workspace: string;
}

/** A tool call's time to its result (ms), from the ledger's call and result events. */
function elapsedReader(db: DatabaseSync): (eventId: string) => number | undefined {
  const q = db.prepare(
    "SELECT c.lts AS a, r.lts AS b FROM events r JOIN events c ON c.id = r.ref_call_id WHERE r.kind = 'tool_result' AND r.ref_call_id = ?",
  );
  return (id) => {
    const r = q.get(id);
    if (!r) return undefined;
    const t = Date.parse(s(r.b)) - Date.parse(s(r.a));
    return Number.isFinite(t) && t >= 0 ? t : undefined;
  };
}

/** Sessions with MCP calls: each call with its input and, for a read-only one, its output. */
function mcpSessions(
  db: DatabaseSync,
  actions: ActionRow[],
): Map<string, { row: ActionRow; input: Record<string, unknown> | null; output: string | null }[]> {
  const input = argsReader(db);
  const res = db.prepare(
    "SELECT payload FROM events WHERE kind = 'tool_result' AND ref_call_id = ? LIMIT 1",
  );
  const out = new Map<
    string,
    { row: ActionRow; input: Record<string, unknown> | null; output: string | null }[]
  >();
  for (const x of actions) {
    if (x.toolClass !== 'mcp') continue;
    const tool = (x.actionKey ?? '').replace(/^mcp:[^/]+\//, '');
    const text = READS.test(tool)
      ? (parse(res.get(x.eventId)?.payload) as { text?: unknown } | null)?.text
      : null;
    const list = out.get(x.sessionId) ?? [];
    if (!list.length) out.set(x.sessionId, list);
    list.push({ row: x, input: input(x.eventId), output: typeof text === 'string' ? text : null });
  }
  return out;
}

/** A tool call's arguments as the ledger holds them (object inputs only: MCP, SDK, proxy). */
function argsReader(db: DatabaseSync): (eventId: string) => Record<string, unknown> | null {
  const q = db.prepare('SELECT payload FROM events WHERE id = ?');
  return (id) => {
    const input = (parse(q.get(id)?.payload) as { input?: unknown } | null)?.input;
    return isObj(input) && !('command' in input) ? input : null;
  };
}

/** Per workspace, over the last BASE_RATE_UNITS first attempts there (pooled over runtimes). */
function exposuresOf(
  l: Lesson,
  base: BaseObs[],
  args: (eventId: string) => Record<string, unknown> | null,
): ExposureRow[] {
  const out: ExposureRow[] = [];
  for (const ws of [...new Set(base.map((b) => b.workspace))].sort()) {
    const obs = base
      .filter((b) => b.workspace === ws)
      .sort((x, y) => (x.lts < y.lts ? -1 : x.lts > y.lts ? 1 : x.eventId < y.eventId ? -1 : 1))
      .slice(-BASE_RATE_UNITS)
      .map((b) => ({ hit: b.hit, args: args(b.eventId) }));
    if (obs.some((o) => o.args === null)) continue;
    const x = exposureOf(obs as ArgObs[]);
    if (x) out.push({ lessonId: l.id, workspace: ws, ...x });
  }
  return out;
}

/** Derive every L2-L5 row from the ledger and L1. Deterministic; reads no clock. */
export function derive(db: DatabaseSync): Out {
  const tampered = tamperedSessions(db);
  const actions = readActions(db);
  const ix = indexActions(actions);
  const pbar = pooledRates(db, tampered);

  // Lessons: identity from learnable incidents, text from the first one.
  const lessons = new Map<string, { l: Lesson; incs: IncidentRow[] }>();
  const incidentByFail = new Map<string, IncidentRow>();
  for (const inc of readIncidents(db)) {
    incidentByFail.set(inc.failEventId, inc);
    const l = lessonOf(inc);
    if (!l) continue;
    const e = lessons.get(l.id);
    if (e) {
      e.incs.push(inc);
      e.l.safety = worstSafety(e.l.safety, inc.safety);
    } else lessons.set(l.id, { l, incs: [inc] });
  }

  const events = db
    .prepare(
      `SELECT id, lts, session_id, stream, runtime, channel, workspace, kind, provenance, sidechain,
       ref_call_id, outcome, payload FROM events
       WHERE kind IN ('intervention', 'user_message', 'teach', 'approve', 'off', 'forget', 'correct')
       AND lts != ? ORDER BY lts, session_id, id`,
    )
    .all(UNPLACED_LTS);

  const interventions: Intervention[] = [];
  let messages: Message[] = [];
  /** Live-hook prompts, and the user lines of untampered transcripts (session\0text). */
  const hooked = new Set<string>();
  const typed = new Set<string>();
  const convGovs: ConvGov[] = [];
  const lessonGovs = new Map<string, Gov[]>();
  const changes: ChangeRow[] = [];
  const unresolved = (r: Row, why: string) =>
    changes.push({
      objectId: '',
      cellKey: '',
      lts: s(r.lts),
      action: 'unresolved',
      fromState: null,
      toState: null,
      reason: why,
      eventId: s(r.id),
    });

  for (const r of events) {
    const kind = s(r.kind);
    const payload = parse(r.payload);
    const p = isObj(payload) ? payload : {};
    if (kind === 'intervention') {
      if (typeof p.objectId !== 'string') continue;
      const mode =
        p.mode === 'shadow' || p.mode === 'holdout' || p.mode === 'probe-absent' ? p.mode : 'live';
      interventions.push({
        eventId: s(r.id),
        lts: s(r.lts),
        sessionId: s(r.session_id),
        stream: s(r.stream),
        workspace: s(r.workspace),
        runtime: s(r.runtime),
        refCallId: sn(r.ref_call_id),
        objectId: p.objectId,
        level: LEVELS.has(s(p.level)) ? s(p.level) : 'context',
        at: ATS.has(s(p.at)) ? s(p.at) : 'post_failure',
        mode,
        probe: p.probe === 'present' || p.probe === 'absent' ? p.probe : null,
      });
    } else if (kind === 'user_message' || kind === 'teach') {
      // Human text only: never a subagent prompt or Twice's own re-injected text. ponytail:
      // extraction reads the payload, so a purged message teaches nothing and its policies and
      // facts go with it (their text is the purged content); the only L2 exception to GRAPH_SCHEMA
      // rule 6, until extraction is frozen at ingest.
      const text = typeof p.text === 'string' ? p.text : '';
      if (!text || r.sidechain === 1 || s(r.stream) !== 'main' || r.outcome === 'censored')
        continue;
      const prov = s(r.provenance);
      const relayed = prov === 'agent-relayed' || (kind === 'teach' && prov !== 'user-said');
      if (!relayed && prov !== 'user-said' && prov !== 'user-said-unattested') continue;
      if (prov !== 'user-said' && tampered.has(s(r.session_id))) continue;
      if (kind === 'user_message' && s(r.channel) === 'hook-user-prompt') hooked.add(s(r.id));
      if (kind === 'user_message' && s(r.channel) === 'transcript-backfill') {
        typed.add(`${s(r.session_id)}\0${text}`);
      }
      messages.push({
        eventId: s(r.id),
        lts: s(r.lts),
        sessionId: s(r.session_id),
        workspace: sn(r.workspace),
        kind,
        provenance: relayed ? 'agent-relayed' : prov,
        text,
        unit: unitOf(sn(r.workspace), s(r.lts)),
      });
    } else if (GOV_KINDS.has(kind)) {
      // The ledger accepts governance only from the CLI on a TTY; check again, cheaply.
      if (s(r.channel) !== 'cli-tty') continue;
      const t = targetOf(p);
      if (!t) {
        unresolved(r, `${kind}: no target`);
        continue;
      }
      let lessonId: string | null = null;
      if (t.kind === 'lesson') {
        lessonId = resolveLesson(t, incidentByFail, interventions, lessons);
        if (lessonId === null) {
          unresolved(r, `${kind} lesson: anchor ${t.anchorEventId} resolves to no lesson`);
          continue;
        }
        const list = lessonGovs.get(lessonId) ?? [];
        if (!list.length) lessonGovs.set(lessonId, list);
        list.push({ eventId: s(r.id), lts: s(r.lts), kind: kind as GovKind });
      }
      if (t.kind !== 'lesson' || kind === 'correct') {
        convGovs.push({
          eventId: s(r.id),
          lts: s(r.lts),
          kind: kind as GovKind,
          targetKind: t.kind,
          anchorEventId: t.anchorEventId,
          text: typeof p.text === 'string' ? p.text : '',
          workspace: sn(r.workspace),
          lessonId,
          unit: unitOf(sn(r.workspace), s(r.lts)),
        });
      }
    }
  }

  // The prompt hook's stdin alone proves nothing: an agent can pipe JSON into the hook from its
  // shell, under any session id. Its copy speaks for the user only when that session's own
  // transcript, untampered, has the same user line; otherwise it is unattested (dropped when the
  // session is tampered).
  messages = messages.flatMap((m) => {
    if (!hooked.has(m.eventId) || typed.has(`${m.sessionId}\0${m.text}`)) return [m];
    return tampered.has(m.sessionId) ? [] : [{ ...m, provenance: 'user-said-unattested' }];
  });
  // One prompt seen by the live hook (attested) and by the transcript (unattested) is one message:
  // the attested copy speaks for it, whatever order they arrived in.
  const attested = new Set(
    messages
      .filter((m) => m.provenance === 'user-said' && m.kind === 'user_message')
      .map((m) => `${m.sessionId}\0${m.text}`),
  );
  const heard = messages.filter(
    (m) => !(m.provenance === 'user-said-unattested' && attested.has(`${m.sessionId}\0${m.text}`)),
  );

  const liveBySession = new Map<string, Intervention[]>();
  const byObject = new Map<string, Intervention[]>();
  for (const v of interventions) {
    const o = byObject.get(v.objectId) ?? [];
    if (!o.length) byObject.set(v.objectId, o);
    o.push(v);
    if (v.mode !== 'live') continue;
    const l = liveBySession.get(v.sessionId) ?? [];
    if (!l.length) liveBySession.set(v.sessionId, l);
    l.push(v);
  }

  const out: Out = {
    lessons: [],
    cells: [],
    exposures: [],
    checks: [],
    strategies: strategiesOf(actions, elapsedReader(db), (...p) => h('s-', ...p)),
    evidence: [],
    changes,
    interventions: [],
    policies: [],
    facts: [],
    relations: [],
  };
  const observed = new Map<string, { compliance: Compliance | null; outcome: Outcome | null }>();
  const args = argsReader(db);
  for (const id of [...lessons.keys()].sort()) {
    const { l, incs } = lessons.get(id) as { l: Lesson; incs: IncidentRow[] };
    const siblings = [...lessons.values()].map((x) => x.l).filter((x) => isSibling(l, x));
    const { trials, base } = trialsOf(l, ix, liveBySession, tampered, siblings);
    out.exposures.push(...exposuresOf(l, base, args));
    const deliveries = deliveriesOf(l, ix, byObject.get(id) ?? []);
    for (const d of deliveries) observed.set(d.v.eventId, d.o);
    const r = replayLesson(
      l,
      { incidents: incs, trials, base, deliveries, govs: lessonGovs.get(id) ?? [] },
      pbar[l.causeClass ?? 'unknown'] ?? PBAR.unknown,
    );
    out.lessons.push(l);
    out.cells.push(...r.cells);
    out.evidence.push(...r.evidence);
    out.changes.push(...r.changes);
  }

  out.checks = checksOf(
    [...lessons.values()]
      .map(({ l }) => l)
      .filter((l) => l.toolClass === 'mcp')
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((l) => ({ l, ...matcher(l) })),
    mcpSessions(db, actions),
  );

  const conv = foldConversation({
    messages: heard,
    govs: convGovs,
    deliveries: interventions.filter((v) => !lessons.has(v.objectId)),
    ix,
  });
  for (const [k, v] of conv.observed) observed.set(k, v);
  for (const g of conv.unresolved) {
    unresolved(
      { id: g.eventId, lts: g.lts },
      `${g.kind} ${g.targetKind}: anchor ${g.anchorEventId} resolves to nothing`,
    );
  }
  out.policies = conv.policies;
  out.facts = conv.facts;
  out.relations = conv.relations;
  out.evidence.push(...conv.evidence);
  out.changes.push(...conv.changes);
  out.interventions = interventions.map((v) => ({
    eventId: v.eventId,
    objectId: v.objectId,
    sessionId: v.sessionId,
    refCallId: v.refCallId,
    level: v.level,
    at: v.at,
    mode: v.mode,
    probe: v.probe,
    compliance: observed.get(v.eventId)?.compliance ?? null,
    outcome: observed.get(v.eventId)?.outcome ?? null,
  }));
  return out;
}

/**
 * Governance targets immutable anchors (GRAPH_SCHEMA rule 5): the failing call (or an intervention
 * on it) is re-derived into a lesson key under the current code. The stored key is used only when
 * it was written under the current key_ver.
 */
function resolveLesson(
  t: Target,
  incidentByFail: Map<string, IncidentRow>,
  interventions: Intervention[],
  lessons: Map<string, unknown>,
): string | null {
  const v = interventions.find((x) => x.eventId === t.anchorEventId);
  const inc = incidentByFail.get(v?.refCallId ?? t.anchorEventId);
  const l = inc ? lessonOf(inc) : null;
  if (l && lessons.has(l.id)) return l.id;
  // A delivery's own chain is never learnable (Twice treated it); its object id holds while the
  // key_ver it was written under is current.
  if (v && lessons.has(v.objectId)) return v.objectId;
  if (t.keyVer === KEY_VER && Array.isArray(t.key)) {
    const id = h('l-', ...t.key);
    if (lessons.has(id)) return id;
  }
  return null;
}

const camel = (c: string) => c.replace(/_([a-z])/g, (_, x: string) => x.toUpperCase());
const val = (v: unknown): SQLInputValue => {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'string') return v;
  return JSON.stringify(v);
};

/** Replace every L2-L5 row with a fresh derivation. Call inside a transaction. */
export function fold(db: DatabaseSync, derived?: Out): void {
  db.exec(LEARN_SCHEMA);
  const x = derived ?? derive(db);
  const rows: Record<LearnTable, Record<string, unknown>[]> = {
    lessons: x.lessons.map((l) => ({ ...l })),
    lesson_cells: x.cells as unknown as Record<string, unknown>[],
    exposures: x.exposures as unknown as Record<string, unknown>[],
    checks: x.checks.map((c) => ({ ...c, args: JSON.stringify(c.args) })),
    strategies: x.strategies as unknown as Record<string, unknown>[],
    facts: x.facts as unknown as Record<string, unknown>[],
    policies: x.policies as unknown as Record<string, unknown>[],
    evidence: x.evidence as unknown as Record<string, unknown>[],
    interventions: x.interventions,
    relations: x.relations as unknown as Record<string, unknown>[],
    changes: x.changes as unknown as Record<string, unknown>[],
    fts: [
      ...x.lessons.map((l) => ({ text: l.text, kind: 'lesson', objectId: l.id })),
      ...x.policies.map((p) => ({ text: p.text, kind: 'policy', objectId: p.id })),
      ...x.facts.map((f) => ({
        text: `${f.subjectText} ${f.value}`,
        kind: 'fact',
        objectId: f.id,
      })),
    ],
  };
  for (const t of NAMES) {
    db.exec(`DELETE FROM ${t}`);
    const cols = LEARN_TABLES[t];
    const ins = db.prepare(
      `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    );
    for (const r of rows[t]) ins.run(...cols.map((c) => val(r[camel(c)])));
  }
}

/** Canonical dump lines of every L2-L5 row, every column, fully ordered. */
export function learnDump(db: DatabaseSync): string[] {
  const lines: string[] = [];
  for (const t of NAMES) {
    const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(t);
    if (!exists) continue;
    const cols = LEARN_TABLES[t];
    for (const r of db
      .prepare(`SELECT ${cols.join(', ')} FROM ${t} ORDER BY ${cols.join(', ')}`)
      .all()) {
      lines.push(`${t}\t${JSON.stringify(cols.map((c) => r[c]))}`);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Read API for retrieval, intervention and `twice why`.

export interface LessonView {
  id: string;
  keyVer: number;
  toolClass: string;
  actionKey: string;
  causeClass: string | null;
  causeDetail: string | null;
  resolutionKind: string;
  resolutionKey: string;
  resolutionSteps: ResolutionStep[];
  safety: 'safe' | 'read-suggested' | 'unsafe';
  text: string;
}

export interface CellView extends CellRow {
  lesson: LessonView;
  /** Read-time state (degraded for 30 days reads as retired). */
  effective: string;
  /** A virtual cell: the lesson is verified in another cell and this one has no own evidence. */
  transferred: boolean;
}

const toCamel = <T>(r: Record<string, unknown>): T =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [camel(k), v])) as T;

function lessonView(r: Record<string, unknown>): LessonView {
  const v = toCamel<LessonView>(r);
  const steps = parse(r.resolution_steps);
  v.resolutionSteps = Array.isArray(steps) ? (steps as ResolutionStep[]) : [];
  return v;
}

export function listLessons(db: DatabaseSync): (LessonView & { cells: CellRow[] })[] {
  db.exec(LEARN_SCHEMA);
  const cells = db
    .prepare('SELECT * FROM lesson_cells ORDER BY lesson_id, workspace, runtime')
    .all();
  return db
    .prepare('SELECT * FROM lessons ORDER BY id')
    .all()
    .map((r) => ({
      ...lessonView(r),
      cells: cells.filter((c) => c.lesson_id === r.id).map((c) => toCamel<CellRow>(c)),
    }));
}

export function lessonCell(
  db: DatabaseSync,
  lessonId: string,
  workspace: string,
  runtime: string,
): CellRow | null {
  db.exec(LEARN_SCHEMA);
  const r = db
    .prepare('SELECT * FROM lesson_cells WHERE lesson_id = ? AND workspace = ? AND runtime = ?')
    .get(lessonId, workspace, runtime);
  return r ? toCamel<CellRow>(r) : null;
}

const RANK_OF: Record<string, number> = { tentative: 1, candidate: 2, revalidating: 3, shadow: 3 };

/** States that may deliver something (LEARNING_MODEL §6). */
export const DELIVERABLE: ReadonlySet<string> = new Set([
  'tentative',
  'candidate',
  'shadow',
  'verified',
  'active',
  'revalidating',
]);

function cellsWhere(
  db: DatabaseSync,
  workspace: string,
  runtime: string,
  where: string,
  params: SQLInputValue[],
  now: string,
  probed = false,
): CellView[] {
  db.exec(LEARN_SCHEMA);
  const lessons = db.prepare(`SELECT * FROM lessons WHERE ${where} ORDER BY id`).all(...params);
  const out: CellView[] = [];
  for (const lr of lessons) {
    const lesson = lessonView(lr);
    if (lesson.safety === 'unsafe') continue; // never delivered, never exported
    const all = db
      .prepare('SELECT * FROM lesson_cells WHERE lesson_id = ? ORDER BY workspace, runtime')
      .all(lesson.id)
      .map((c) => toCamel<CellRow>(c));
    const own = all.find((c) => c.workspace === workspace && c.runtime === runtime);
    if (own) {
      const effective = effectiveState(own, now);
      if (DELIVERABLE.has(effective)) out.push({ ...own, lesson, effective, transferred: false });
      continue;
    }
    // Another agent's experience: a capped prior and a post-failure hint, no more. From another
    // workspace only once verified there; from another runtime of this workspace (the same
    // environment, another agent) from any deliverable cell, worded as unverified unless it is.
    // For a validate (`probed`) the probe or the record is the evidence and the lesson only names
    // which check and which fix: this workspace only, never another, where the same action key may
    // mean another project entirely.
    if (!TRANSFERS.has(lesson.toolClass)) continue;
    const firmSrc = (e: string) => e === 'verified' || e === 'active';
    const src = all.filter((c) => {
      const e = effectiveState(c, now);
      if (c.workspace === workspace) return DELIVERABLE.has(e);
      return !probed && firmSrc(e);
    });
    if (!src.length) continue;
    const [alpha, beta] = transferredPrior(Math.max(...src.map((c) => c.alpha)));
    out.push({
      ...emptyCell(lesson.id, workspace, runtime),
      alpha,
      beta,
      lesson,
      // shadow when a source is verified; else the strongest unverified state it has here
      effective: src.some((c) => firmSrc(effectiveState(c, now)))
        ? 'shadow'
        : (src
            .map((c) => effectiveState(c, now))
            .sort((x, y) => (RANK_OF[y] ?? 0) - (RANK_OF[x] ?? 0))[0] ?? 'tentative'),
      transferred: true,
    });
  }
  return out;
}

function emptyCell(lessonId: string, workspace: string, runtime: string): CellRow {
  return {
    lessonId,
    workspace,
    runtime,
    state: 'shadow',
    level: 'context',
    at: 'post_failure',
    approved: 0,
    a: 0,
    b: 0,
    c: 0,
    d: 0,
    heldoutA: 0,
    heldoutB: 0,
    heldoutC: 0,
    heldoutD: 0,
    alpha: PRIOR.observed[0],
    beta: PRIOR.observed[1],
    baseRateHits: 0,
    baseRateN: 0,
    followedSuccess: 0,
    followedFailure: 0,
    ignoredSuccess: 0,
    ignoredFailure: 0,
    units: 0,
    formedLts: null,
    stateSinceLts: null,
    lastEvidenceLts: null,
    evidenceCutoffLts: null,
  };
}

/** pre_action: deliverable cells of lessons about this action in this scope. */
export function cellsForAction(
  db: DatabaseSync,
  workspace: string,
  runtime: string,
  actionKey: string,
  now: string,
): CellView[] {
  return cellsWhere(db, workspace, runtime, 'action_key = ?', [actionKey], now).filter(
    (c) => !c.transferred,
  );
}

/** pre_action validate: deliverable cells of lessons about this action, plus virtual transferred
 * cells from any deliverable cell of this workspace in another runtime (LEARNING_MODEL §7). */
export function cellsForProbe(
  db: DatabaseSync,
  workspace: string,
  runtime: string,
  actionKey: string,
  now: string,
): CellView[] {
  return cellsWhere(db, workspace, runtime, 'action_key = ?', [actionKey], now, true);
}

/** post_failure: exact (action key, cause class, cause detail) lookup, transfers included. */
export function cellsForFailure(
  db: DatabaseSync,
  workspace: string,
  runtime: string,
  actionKey: string,
  causeClass: string | null,
  causeDetail: string | null,
  now: string,
): CellView[] {
  return cellsWhere(
    db,
    workspace,
    runtime,
    'action_key = ? AND cause_class IS ? AND cause_detail IS ?',
    [actionKey, causeClass, causeDetail],
    now,
  );
}

/** Other lessons for the same failure (same action key, cause class and detail), in any state,
 * scope or safety: an R that resolved it before, so running it treated the failure. */
export function siblingsOf(db: DatabaseSync, l: LessonView): LessonView[] {
  db.exec(LEARN_SCHEMA);
  return db
    .prepare(
      `SELECT * FROM lessons WHERE action_key = ? AND cause_class IS ? AND cause_detail IS ?
       AND id != ? ORDER BY id`,
    )
    .all(l.actionKey, l.causeClass, l.causeDetail, l.id)
    .map(lessonView);
}

/** session_start / prompt: active user policies and current facts of a workspace (and global). */
export function activePoliciesAndFacts(
  db: DatabaseSync,
  workspace: string,
): { policies: PolicyRow[]; facts: FactRow[] } {
  db.exec(LEARN_SCHEMA);
  const q = (t: string) =>
    db
      .prepare(`SELECT * FROM ${t} WHERE workspace IN (?, '*') AND state = 'active' ORDER BY id`)
      .all(workspace)
      .map((r) => toCamel<never>(r));
  return { policies: q('policies'), facts: q('facts') };
}

const STOP = new Set(
  (
    'a an and are as at be but by do does for from how i if in is it me my no not of on or so that ' +
    'the this to u we what when where which who why with you your'
  ).split(' '),
);

export interface FtsHit {
  objectId: string;
  kind: 'lesson' | 'policy' | 'fact';
  text: string;
  /** Distinct query terms matched. */
  matched: number;
  /** bm25 of the whole query (lower is better). */
  rank: number;
}

/**
 * FTS5 over active policies, current facts and deliverable lessons, with the relevance floor:
 * at least 2 matched non-stopword query terms. ponytail: the bm25 cutoff is left to the caller
 * until the lab calibrates it.
 */
export function ftsSearch(db: DatabaseSync, text: string, limit = 10): FtsHit[] {
  db.exec(LEARN_SCHEMA);
  const terms = [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length > 1 && !STOP.has(w)),
    ),
  ];
  if (terms.length < 2) return [];
  const quote = (w: string) => `"${w.replace(/"/g, '""')}"`;
  const matched = new Map<number, number>();
  const one = db.prepare('SELECT rowid AS id FROM fts WHERE fts MATCH ?');
  for (const w of terms) {
    for (const r of one.all(quote(w)))
      matched.set(Number(r.id), (matched.get(Number(r.id)) ?? 0) + 1);
  }
  const rows = db
    .prepare(
      `SELECT f.rowid AS id, f.text, f.kind, f.object_id, bm25(fts) AS rank FROM fts f
       WHERE fts MATCH ? AND (
         (f.kind = 'policy' AND f.object_id IN (SELECT id FROM policies WHERE state = 'active')) OR
         (f.kind = 'fact' AND f.object_id IN (SELECT id FROM facts WHERE state = 'active')) OR
         (f.kind = 'lesson' AND f.object_id IN (SELECT id FROM lessons WHERE safety != 'unsafe')))
       ORDER BY rank, f.object_id`,
    )
    .all(terms.map(quote).join(' OR '));
  return rows
    .map((r) => ({
      objectId: s(r.object_id),
      kind: s(r.kind) as FtsHit['kind'],
      text: s(r.text),
      matched: matched.get(Number(r.id)) ?? 0,
      rank: Number(r.rank),
    }))
    .filter((r) => r.matched >= 2)
    .sort((a, b) => b.matched - a.matched || a.rank - b.rank || (a.objectId < b.objectId ? -1 : 1))
    .slice(0, limit);
}

/** What would invalidate a lesson, by cause class (LEARNING_MODEL §6), for `twice why`. */
const INVALIDATES: Record<string, string> = {
  'service-unavailable':
    'the service starts on its own or is no longer used (untreated retries succeed)',
  'stated-precondition': 'the harness tool changes (runtime major.minor upgrade)',
  'flag-or-syntax': 'the tool changes its flags or syntax (untreated attempts succeed)',
  'missing-dependency': 'the dependency ships with the project or is no longer needed',
  'stale-state': 'the stale state (lock, cache, port) no longer occurs',
  'wrong-location': 'the repository or worktree layout changes',
  auth: 'credentials are provided another way',
  conflict: 'the blocking state (an existing or active resource) no longer occurs',
  'check-failed': 'the check passes without R (untreated attempts succeed)',
  unknown: 'any untreated success',
};
const ALWAYS_INVALIDATES = [
  'belief < 0.5',
  'necessity < 0.3 over the last 5 untreated trials',
  '2 followed failures in a row',
  'a followed failure or R failing after delivery (revalidating)',
  'untreated successes in 2 of the last 5 holdout sessions (revalidating)',
  'untreated first attempts succeeding in a row, under 5% likely at its base rate (revalidating; under 1%: degraded)',
  'degraded for 30 days (retired)',
  'twice off / twice forget / twice correct',
];

export interface Why {
  kind: 'lesson' | 'policy' | 'fact' | 'unknown';
  objectId: string;
  lesson?: LessonView;
  policy?: PolicyRow;
  fact?: FactRow;
  cells: {
    cell: CellRow;
    effective: string;
    heldOut: { a: number; b: number; c: number; d: number } & Gate;
    necessity: number | null;
    baseRate: number | null;
  }[];
  /** Formation and supporting incidents: fail -> R -> success chains, with their event ids. */
  incidents: {
    id: string;
    failEventId: string;
    resolvedEventId: string | null;
    stepEventIds: string[];
    unitId: string;
    workspace: string;
    runtime: string;
    lts: string;
    safety: string;
  }[];
  deliveries: Record<string, unknown>[];
  evidence: Record<string, unknown>[];
  history: Record<string, unknown>[];
  relations: Record<string, unknown>[];
  invalidation: string[];
}

/** The full evidence chain behind an object: every number points at ledger events. */
export function why(db: DatabaseSync, objectId: string, now: string): Why {
  db.exec(LEARN_SCHEMA);
  const all = (sql: string, ...p: SQLInputValue[]) => db.prepare(sql).all(...p);
  const w: Why = {
    kind: 'unknown',
    objectId,
    cells: [],
    incidents: [],
    deliveries: all('SELECT * FROM interventions WHERE object_id = ? ORDER BY event_id', objectId),
    evidence: all(
      'SELECT * FROM evidence WHERE object_id = ? ORDER BY lts, dimension, event_id',
      objectId,
    ),
    history: all('SELECT * FROM changes WHERE object_id = ? ORDER BY lts, rowid', objectId),
    relations: all(
      'SELECT * FROM relations WHERE src = ? OR dst = ? ORDER BY lts, src, dst',
      objectId,
      objectId,
    ),
    invalidation: [],
  };
  const lr = db.prepare('SELECT * FROM lessons WHERE id = ?').get(objectId);
  if (lr) {
    const lesson = lessonView(lr);
    w.kind = 'lesson';
    w.lesson = lesson;
    const pbar = pooledRates(db)[lesson.causeClass ?? 'unknown'] ?? PBAR.unknown;
    for (const r of all(
      'SELECT * FROM lesson_cells WHERE lesson_id = ? ORDER BY workspace, runtime',
      objectId,
    )) {
      const cell = toCamel<CellRow>(r);
      const t = { a: cell.heldoutA, b: cell.heldoutB, c: cell.heldoutC, d: cell.heldoutD };
      const untreated = cell.c + cell.d;
      w.cells.push({
        cell,
        effective: effectiveState(cell, now),
        heldOut: { ...t, ...gate(t, pbar) },
        necessity: untreated ? cell.d / untreated : null,
        baseRate: cell.baseRateN ? cell.baseRateHits / cell.baseRateN : null,
      });
    }
    const cutoffs = new Map(
      w.cells.map((c) => [cellKey(c.cell.workspace, c.cell.runtime), c.cell.evidenceCutoffLts]),
    );
    for (const inc of readIncidents(db)) {
      if (lessonOf(inc)?.id !== objectId) continue;
      const cut = cutoffs.get(cellKey(inc.workspace, inc.runtime));
      if (cut && inc.lts <= cut) continue;
      w.incidents.push({
        id: inc.id,
        failEventId: inc.failEventId,
        resolvedEventId: inc.resolvedEventId,
        stepEventIds: inc.resolutionSteps.map((x) => x.eventId),
        unitId: inc.unitId,
        workspace: inc.workspace,
        runtime: inc.runtime,
        lts: inc.lts,
        safety: inc.safety,
      });
    }
    w.invalidation = [
      INVALIDATES[lesson.causeClass ?? 'unknown'] ?? INVALIDATES.unknown ?? '',
      ...ALWAYS_INVALIDATES,
    ];
    return w;
  }
  const pr = db.prepare('SELECT * FROM policies WHERE id = ?').get(objectId);
  if (pr) {
    w.kind = 'policy';
    w.policy = toCamel<PolicyRow>(pr);
    w.invalidation = [
      '2 followed failures (capped at explain; you are asked once)',
      'a newer instruction on the same subject',
      'twice off / twice forget / twice correct',
    ];
    return w;
  }
  const fr = db.prepare('SELECT * FROM facts WHERE id = ?').get(objectId);
  if (fr) {
    w.kind = 'fact';
    w.fact = toCamel<FactRow>(fr);
    w.invalidation = [
      'a newer value for the same subject',
      'twice off / twice forget / twice correct',
    ];
  }
  return w;
}

/** Governance that resolved to nothing (for `twice doctor`); never dropped silently. */
export function unresolvedGovernance(
  db: DatabaseSync,
): { eventId: string; lts: string; reason: string }[] {
  db.exec(LEARN_SCHEMA);
  return db
    .prepare(
      "SELECT event_id, lts, reason FROM changes WHERE action = 'unresolved' ORDER BY lts, event_id",
    )
    .all()
    .map((r) => ({ eventId: s(r.event_id), lts: s(r.lts), reason: s(r.reason) }));
}
