// Governance from the command line (THREAT_MODEL "Agent forges user authority"): teach, approve,
// off, forget, correct, as ledger events anchored to immutable event ids (GRAPH_SCHEMA rule 5), then
// derived by src/learn like any other event. User authority needs a real TTY: without one, teach
// is recorded as unattested (a candidate) and the rest is refused. Also `lessons` and `status`.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { workspaceOf } from '../adapters/claude-code.ts';
import { type Event, FEAT_VER, type Kind } from '../events.ts';
import { isTwice } from '../install.ts';
import { deriveIncremental } from '../knowledge/index.ts';
import { effectiveState, LEARN_SCHEMA, listLessons, why } from '../learn/index.ts';
import { cellKey } from '../learn/lessons.ts';
import type { Ledger } from '../ledger/index.ts';

export interface Io {
  /** stdin is a TTY: the only CLI channel that carries user authority. */
  tty: boolean;
  /** --yes: go ahead without a TTY (never as the user). */
  yes: boolean;
  cwd: string;
  now: string;
}

export class Refused extends Error {}

const hex = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

type Via = { channel: 'cli-tty' | 'sdk' | 'mcp'; sessionId: string; runtime: 'cli' | 'mcp' };

/** A teach event; only `cli-tty` speaks as the user, anything else is agent-relayed. */
export function teachEvent(
  text: string,
  o: Via & { workspace?: string; now: string; payload?: Record<string, unknown> },
): Event {
  const user = o.channel === 'cli-tty';
  return {
    id: `${o.runtime}:${o.sessionId}:teach:${hex(text, o.now, o.workspace, o.payload)}`,
    ts: o.now,
    sessionId: o.sessionId,
    stream: 'main',
    runtime: o.runtime,
    channel: o.channel,
    ...(o.workspace ? { workspace: o.workspace } : {}),
    actor: user ? 'user' : 'agent',
    kind: 'teach',
    provenance: user ? 'user-said' : 'agent-relayed',
    sidechain: false,
    features: {},
    featVer: FEAT_VER,
    payload: { text, ...o.payload },
  };
}

/** Policies and facts an event formed, after derivation. */
export function formedBy(db: DatabaseSync, eventId: string) {
  db.exec(LEARN_SCHEMA);
  return db
    .prepare(
      `SELECT id, 'policy' AS kind, state, workspace, text FROM policies WHERE source_event_id = ?
       UNION ALL SELECT id, 'fact', state, workspace, subject_text || ': ' || value FROM facts
       WHERE source_event_id = ? ORDER BY id`,
    )
    .all(eventId, eventId)
    .map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      state: String(r.state),
      workspace: String(r.workspace),
      text: String(r.text),
    }));
}

/** `twice teach "<text>" [--global]`: attested on a TTY (active per LEARNING_MODEL §8). */
export function teach(ledger: Ledger, text: string, global: boolean, io: Io): string {
  if (!io.tty && !io.yes) {
    throw new Refused('stdin is not a TTY; run it in your terminal (or --yes: a candidate only)');
  }
  const ws = workspaceOf(io.cwd);
  const e = teachEvent(text, {
    channel: io.tty ? 'cli-tty' : 'sdk',
    runtime: 'cli',
    sessionId: 'cli',
    now: io.now,
    ...(global ? {} : { workspace: ws }),
  });
  ledger.append([e], { now: io.now });
  deriveIncremental(ledger);
  const formed = formedBy(ledger.db, e.id);
  if (!formed.length) {
    return 'Twice: nothing new: it restates what Twice knows, or holds no instruction or fact (questions and quotes are skipped)';
  }
  return formed
    .map(
      (x) =>
        `Twice: noted — ${x.text} [${x.id}] (${x.kind}, ${x.state}, ${x.workspace === '*' ? 'everywhere' : x.workspace})${x.state === 'active' ? '' : ': no TTY, so it waits for your own words'}. Undo: twice off ${x.id}`,
    )
    .join('\n');
}

/** The immutable anchor of a lesson, policy or fact (GRAPH_SCHEMA rule 5). */
export function targetOf(db: DatabaseSync, id: string, now: string) {
  const w = why(db, id, now);
  if (w.lesson) {
    const l = w.lesson;
    const rSet =
      l.resolutionKind === 'variant'
        ? l.resolutionKey.split(' ').filter(Boolean)
        : l.resolutionKey.split(' ; ');
    // The failing call of a supporting incident, else a delivery; the key covers a lesson whose
    // evidence was all forgotten.
    const anchor = w.incidents[0]?.failEventId ?? String(w.deliveries[0]?.event_id ?? id);
    const key = [l.toolClass, l.actionKey, l.causeClass, l.causeDetail, l.resolutionKind, rSet];
    return { kind: 'lesson' as const, anchorEventId: anchor, key, keyVer: l.keyVer };
  }
  const src = w.policy?.sourceEventId ?? w.fact?.sourceEventId;
  if (!src) return null;
  return { kind: w.kind as 'policy' | 'fact', anchorEventId: src, key: [id], keyVer: 0 };
}

export type GovKind = 'approve' | 'off' | 'forget' | 'correct';
const DONE: Record<GovKind, string> = {
  approve: 'approved',
  off: 'turned off',
  forget: 'forgotten (evidence up to now is ignored; it re-forms only from later evidence)',
  correct: 'corrected (degraded; your correction is an active instruction)',
};

/** `twice approve|off|forget|correct <id> ["<text>"]`: human-only, from a TTY. */
export function govern(ledger: Ledger, kind: GovKind, id: string, io: Io, text = ''): string {
  if (!io.tty) {
    throw new Refused(`${kind} is accepted only from the CLI on a TTY; run it in your terminal`);
  }
  const target = targetOf(ledger.db, id, io.now);
  if (!target) throw new Refused(`no lesson, policy or fact with id ${id}`);
  const e: Event = {
    id: `cli:cli:${kind}:${hex(id, io.now, text)}`,
    ts: io.now,
    sessionId: 'cli',
    stream: 'main',
    runtime: 'cli',
    channel: 'cli-tty',
    workspace: workspaceOf(io.cwd),
    actor: 'user',
    kind: kind as Kind,
    provenance: 'user-said',
    sidechain: false,
    features: {},
    featVer: FEAT_VER,
    payload: { target, ...(kind === 'correct' ? { text } : {}) },
  };
  ledger.append([e], { now: io.now });
  deriveIncremental(ledger);
  return `Twice: ${id} ${DONE[kind]}. Event ${e.id}; see twice inspect ${id}`;
}

const n2 = (x: number) => x.toFixed(2);

/** `twice lessons`: this workspace's lessons, policies and facts (--all: every workspace, retired
 * too). */
export function lessons(
  ledger: Ledger,
  o: { state?: string; all: boolean },
  io: Pick<Io, 'cwd' | 'now'>,
): string {
  const { db } = ledger;
  const ws = workspaceOf(io.cwd);
  const keep = (workspace: string, state: string) =>
    (o.all || workspace === ws || workspace === '*') &&
    (o.state ? state === o.state : o.all || state !== 'retired');
  const sessions = db.prepare(
    `SELECT count(DISTINCT e.session_id) AS n FROM evidence v JOIN events e ON e.id = v.event_id
     WHERE v.object_id = ? AND v.cell_key = ?`,
  );
  const rows: string[][] = [];
  for (const l of listLessons(db)) {
    for (const c of l.cells) {
      const state = effectiveState(c, io.now);
      if (!keep(c.workspace, state)) continue;
      const followed = c.followedSuccess + c.followedFailure;
      const delivered = followed + c.ignoredSuccess + c.ignoredFailure;
      rows.push([
        l.id,
        state,
        `${c.level}@${c.at}`,
        String(sessions.get(l.id, cellKey(c.workspace, c.runtime))?.n ?? 0),
        `${delivered}/${followed}`,
        n2(c.alpha / (c.alpha + c.beta)),
        `${o.all ? `${c.workspace} · ` : ''}${c.runtime}: ${l.safety === 'unsafe' ? '(unsafe, never delivered) ' : ''}${l.text}`,
      ]);
    }
  }
  const deliveries = db.prepare(
    `SELECT count(*) AS n, coalesce(sum(compliance = 'followed'), 0) AS f FROM interventions
     WHERE object_id = ? AND mode = 'live'`,
  );
  for (const t of ['policies', 'facts']) {
    const pol = t === 'policies';
    for (const r of db
      .prepare(
        pol
          ? 'SELECT id, workspace, state, level, at, text FROM policies ORDER BY id'
          : "SELECT id, workspace, state, 'fact' AS level, '' AS at, subject_text || ': ' || value AS text FROM facts ORDER BY id",
      )
      .all()) {
      if (!keep(String(r.workspace), String(r.state))) continue;
      const d = deliveries.get(String(r.id));
      rows.push([
        String(r.id),
        String(r.state),
        pol ? `${r.level}@${r.at}` : 'fact',
        '-',
        `${d?.n ?? 0}/${d?.f ?? 0}`,
        '-',
        `${o.all ? `${r.workspace} · ` : ''}${r.text}`,
      ]);
    }
  }
  if (!rows.length) return `nothing here yet (${ws}); --all for every workspace`;
  const head = ['id', 'state', 'level@timing', 'sessions', 'deliv/foll', 'belief', 'title'];
  const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (r: string[]) =>
    r
      .map((x, i) => (i === r.length - 1 ? clip(x, 80) : x.padEnd(width[i] ?? 0)))
      .join('  ')
      .trimEnd();
  return [line(head), ...rows.map(line)].join('\n');
}

/** Whether a Claude Code settings file (user or this project) runs Twice's hooks. */
function hooksInstalled(cwd: string): string[] {
  const home = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const files = [
    join(home, 'settings.json'),
    join(workspaceOf(cwd), '.claude', 'settings.json'),
    join(workspaceOf(cwd), '.claude', 'settings.local.json'),
  ];
  return files.filter((f) => {
    try {
      const { hooks } = JSON.parse(readFileSync(f, 'utf8')) as { hooks?: Record<string, unknown> };
      return Object.values(hooks ?? {})
        .flat()
        .some((g) => (g as { hooks?: unknown[] })?.hooks?.some(isTwice));
    } catch {
      return false;
    }
  });
}

/** `twice status`: where the db is, what it holds, whether hooks run, and real compliance. */
export function status(ledger: Ledger, path: string, io: Pick<Io, 'cwd' | 'now'>): string {
  const { db } = ledger;
  deriveIncremental(ledger);
  const size = [path, `${path}-wal`].reduce(
    (n, f) => n + (existsSync(f) ? statSync(f).size : 0),
    0,
  );
  const cells = new Map<string, number>();
  for (const l of listLessons(db)) {
    for (const c of l.cells) {
      const s = effectiveState(c, io.now);
      cells.set(s, (cells.get(s) ?? 0) + 1);
    }
  }
  const by = (t: string) =>
    db
      .prepare(`SELECT state AS k, count(*) AS n FROM ${t} GROUP BY state ORDER BY state`)
      .all()
      .map((r) => `${r.k} ${r.n}`)
      .join(', ') || 'none';
  const last = db
    .prepare(
      "SELECT max(lts) AS t, count(*) AS n FROM events WHERE channel = 'transcript-backfill'",
    )
    .get();
  // What real agents did with Twice's words (LEARNING_MODEL §7: only followed and ignored count).
  const comp = db
    .prepare(
      `SELECT CASE WHEN level IN ('steer', 'validate', 'block') THEN 'deny' ELSE level END AS k,
       sum(compliance = 'followed') AS f, count(*) AS n FROM interventions
       WHERE mode = 'live' AND compliance IN ('followed', 'ignored') GROUP BY k ORDER BY k`,
    )
    .all()
    .map(
      (r) => `${r.k} followed ${r.f}/${r.n} (${Math.round((Number(r.f) / Number(r.n)) * 100)}%)`,
    );
  const hooks = hooksInstalled(io.cwd);
  return [
    `db ${path} (${(size / 1024).toFixed(0)} KB)`,
    `lesson cells: ${[...cells].map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`,
    `policies: ${by('policies')}`,
    `facts: ${by('facts')}`,
    `hooks: ${hooks.length ? `installed (${hooks.join(', ')})` : 'not installed'}`,
    `last ingest: ${last?.t ? `${last.t} (${last.n} transcript events)` : 'never (twice ingest)'}`,
    `compliance: ${comp.join(' · ') || 'no actionable deliveries yet'}`,
  ].join('\n');
}
