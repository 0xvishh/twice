// V2 core, delivery (docs/research/V2_CORE.md §6): playbooks as cards in the knowledge db, chosen
// at the moment they are useful (session start, the prompt, before an exploratory call or a goal,
// after a failure they fix) and said at context level only. Selection and words are pure; the
// hook supplies the situation and records what was said (interventions, censored as evidence).

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Event } from '../events.ts';
import type { PolicyRow } from '../learn/conversation.ts';
import { extract, takes } from '../learn/conversation.ts';
import { episodesOf, playbooksOf, type StepForm, sameFailure } from './compile.ts';
import { type Trace, tracesOf } from './trace.ts';
import { type PbState, saves, verify } from './verify.ts';

/** Which learning core speaks: `TWICE_CORE=v2`, or `$TWICE_HOME/core` holding `v2`. */
export function coreOf(): 'v1' | 'v2' {
  if (process.env.TWICE_CORE === 'v2') return 'v2';
  try {
    const f = join(process.env.TWICE_HOME ?? join(homedir(), '.twice'), 'core');
    return existsSync(f) && readFileSync(f, 'utf8').trim() === 'v2' ? 'v2' : 'v1';
  } catch {
    return 'v1';
  }
}

/** What a hook needs of a playbook: no episodes, no evidence rows. */
export interface Card {
  id: string;
  workspace: string;
  goal: string;
  label: string;
  trigger: 'start' | 'recover';
  sig: string | null;
  nums: string[];
  steps: StepForm[];
  sources: string[];
  words: string[];
  state: PbState;
  support: number;
  calls: number;
  baseCalls: number;
  ms: number;
  baseMs: number;
  saves: boolean;
  /** Read output fed it (THREAT_MODEL: read-suggested, context at most). */
  readSuggested: boolean;
  last: string;
}

export const CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS core_cards(
  workspace TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (workspace, id)
);`;

/** Cards of every workspace in `events`, and the user policies outcomes refuted. */
export function cardsOf(events: Event[]): Card[] {
  const traces = tracesOf(events);
  const { episodes, attempts } = episodesOf(traces);
  const cards: Card[] = verify(playbooksOf(episodes), attempts).map((v) => ({
    id: v.playbook.id,
    workspace: v.playbook.workspace,
    goal: v.playbook.goal,
    label: v.playbook.label,
    trigger: v.playbook.trigger,
    sig: v.playbook.sig,
    nums: v.playbook.nums,
    steps: v.playbook.steps,
    sources: v.playbook.sources,
    words: v.playbook.words,
    state: v.state,
    support: v.support,
    calls: v.calls,
    baseCalls: v.baseCalls,
    ms: v.ms,
    baseMs: v.baseMs,
    saves: saves(v),
    readSuggested: v.playbook.sources.length > 0,
    last: v.playbook.episodes.at(-1)?.lts ?? '',
  }));
  return cards;
}

/**
 * A user policy is refuted when, in its workspace, the last two sessions that followed it (a call
 * taking what it says to use) failed that call and never got the call's goal to pass while still
 * following it (LOSSES L9: an "always" instruction that turned wrong kept speaking for 11 days).
 */
export function refuted(traces: Trace[], p: Pick<PolicyRow, 'workspace' | 'text'>): number {
  const x = extract(p.text, { teach: true }).find((e) => e.type === 'policy');
  if (x?.type !== 'policy' || x.polarity !== 'do') return 0;
  const verdicts: boolean[] = [];
  for (const t of traces) {
    if (t.tampered || (p.workspace !== '*' && t.workspace !== p.workspace)) continue;
    const took = t.steps.filter((s) => takes(x.stance, s.cmdNorm, 1));
    if (!took.length) continue;
    verdicts.push(took.some((s) => s.outcome === 'ok'));
  }
  let tail = 0;
  for (let i = verdicts.length - 1; i >= 0 && !verdicts[i]; i--) tail++;
  return tail;
}
export const REFUTED_FAILS = 2;

/** Rebuild the cards of every workspace (O(ledger); the hook's Stop derivation runs it). */
export function storeCards(
  db: DatabaseSync,
  events: Event[],
  policies: Pick<PolicyRow, 'id' | 'workspace' | 'text'>[],
): void {
  db.exec(CORE_SCHEMA);
  const traces = tracesOf(events);
  const cards = cardsOf(events);
  const ins = db.prepare('INSERT INTO core_cards(workspace, id, kind, json) VALUES (?, ?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('DELETE FROM core_cards');
    for (const c of cards) ins.run(c.workspace, c.id, 'playbook', JSON.stringify(c));
    for (const p of policies) {
      const n = refuted(traces, p);
      if (n >= REFUTED_FAILS) {
        ins.run(p.workspace, p.id, 'refuted', JSON.stringify({ id: p.id, text: p.text, fails: n }));
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function readCards(
  db: DatabaseSync,
  workspace: string,
): { cards: Card[]; refutedPolicies: { id: string; text: string; fails: number }[] } {
  db.exec(CORE_SCHEMA);
  const rows = db
    .prepare('SELECT kind, json FROM core_cards WHERE workspace IN (?, ?) ORDER BY id')
    .all(workspace, '*');
  const cards: Card[] = [];
  const refutedPolicies: { id: string; text: string; fails: number }[] = [];
  for (const r of rows) {
    const v = JSON.parse(String(r.json));
    if (r.kind === 'playbook') cards.push(v as Card);
    else refutedPolicies.push(v);
  }
  return { cards, refutedPolicies };
}

// ---------------------------------------------------------------------------------------------
// Selection (pure).

/** The same 10% holdout as the v1 core: kept untreated so savings stay measurable. */
export function heldOut(sessionId: string, objectId: string): boolean {
  const d = createHash('sha256').update(`${sessionId}${objectId}`).digest('hex');
  return BigInt(`0x${d}`) % 10n === 0n;
}

const deliverable = (c: Card) => c.state !== 'degraded' && c.saves && c.support > 0;
const sameNums = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const better = (a: Card, b: Card) =>
  a.calls - b.calls ||
  a.ms - b.ms ||
  (a.state === 'verified' ? 0 : 1) - (b.state === 'verified' ? 0 : 1) ||
  b.support - a.support ||
  (a.last < b.last ? 1 : a.last > b.last ? -1 : 0) ||
  (a.id < b.id ? -1 : 1);

/** The best deliverable card per goal among `cards`. */
function bestPerGoal(cards: Card[]): Card[] {
  const by = new Map<string, Card>();
  for (const c of cards.filter(deliverable)) {
    const cur = by.get(c.goal);
    if (!cur || better(c, cur) < 0) by.set(c.goal, c);
  }
  return [...by.values()];
}

export const INDEX_ITEMS = 4;
export const INDEX_CHARS = 900;

/** The best deliverable recovery per (goal, error). */
function bestPerFailure(cards: Card[]): Card[] {
  const by = new Map<string, Card>();
  for (const c of cards.filter((x) => x.trigger === 'recover' && deliverable(x))) {
    const k = JSON.stringify([c.goal, c.sig, c.nums]);
    const cur = by.get(k);
    if (!cur || better(c, cur) < 0) by.set(k, c);
  }
  return [...by.values()];
}

/** Session start (ACE/DC's itemized, always-present form; LOSSES L3): the workspace's procedures
 * and its known failures with their fixes, most recently confirmed first, capped. */
export function indexCards(cards: Card[]): { shown: Card[]; total: number } {
  const starts = bestPerGoal(cards.filter((c) => c.trigger === 'start'));
  // a recovery whose fix a shown procedure already runs adds nothing
  const covered = (r: Card) =>
    starts.some(
      (s) => s.goal === r.goal && r.steps.every((x) => s.steps.some((y) => y.key === x.key)),
    );
  const all = [...starts, ...bestPerFailure(cards).filter((r) => !covered(r))].sort((a, b) =>
    a.last < b.last ? 1 : a.last > b.last ? -1 : a.id < b.id ? -1 : 1,
  );
  const shown: Card[] = [];
  let chars = 0;
  for (const c of all) {
    const n = cardLine(c).length;
    if (shown.length >= INDEX_ITEMS || chars + n > INDEX_CHARS) break;
    shown.push(c);
    chars += n;
  }
  return { shown, total: all.length };
}

/** The prompt names a procedure's intent: at least two of its sessions' words. */
export function intentCards(cards: Card[], words: string[]): Card[] {
  const w = new Set(words);
  return bestPerGoal(cards.filter((c) => c.trigger === 'start'))
    .map((c) => ({ c, m: c.words.filter((x) => w.has(x)).length }))
    .filter((x) => x.m >= 2)
    .sort((a, b) => b.m - a.m || better(a.c, b.c))
    .slice(0, 2)
    .map((x) => x.c);
}

/** Before a call: an exploration a procedure already answers (the short-circuit, V2_CORE §7.3),
 * or an attempt at a goal a procedure reaches another way. */
export function preActionCards(
  cards: Card[],
  call: { goal: string; key: string; cmdNorm: string; readOnly: boolean },
): Card[] {
  const starts = bestPerGoal(cards.filter((c) => c.trigger === 'start'));
  if (call.readOnly) {
    const hit = starts.filter((c) => c.sources.includes(call.cmdNorm));
    if (hit.length) return hit.sort(better).slice(0, 1);
  }
  return starts.filter(
    (c) => c.goal === call.goal && c.steps.at(-1)?.key !== call.key && c.steps.length > 0,
  );
}

/** After a failure: the recovery for this goal and error; in its regime when siblings differ. */
export function recoverCards(
  cards: Card[],
  failure: { goal: string; sig: string; nums: string[] },
): Card[] {
  const mine = cards.filter(
    (c) => c.trigger === 'recover' && c.goal === failure.goal && sameFailure(c.sig, failure.sig),
  );
  const exact = mine.filter((c) => sameNums(c.nums, failure.nums));
  const pool = (exact.length ? exact : mine).filter(deliverable);
  return pool.sort(better).slice(0, 1);
}

/** Recoveries of this goal that may act before the call when a probe sees their cause: verified
 * and not read-suggested (THREAT_MODEL: context at most). A deny that heads off a failure the
 * probe sees saves the failed attempt whatever the fix costs, so no saving is asked of it. */
export function validateCards(cards: Card[], goal: string): Card[] {
  return cards
    .filter(
      (c) =>
        c.trigger === 'recover' &&
        c.goal === goal &&
        c.state === 'verified' &&
        !c.readSuggested &&
        c.steps.length > 1,
    )
    .sort(better);
}

// ---------------------------------------------------------------------------------------------
// Words.

const n = (x: number) => (x === 1 ? '1 session' : `${x} sessions`);
const list = (xs: StepForm[]) => xs.map((s) => `\`${s.cmd}\``).join(' then ');
const saving = (c: Card) =>
  c.baseCalls > c.calls
    ? `; alone, agents took ~${Math.round(c.baseCalls)} calls to get there`
    : c.baseMs > 0 && c.ms <= c.baseMs / 2
      ? `; ~${Math.max(1, Math.round(c.baseMs / Math.max(c.ms, 1)))}x faster than the usual way`
      : '';

/** The cause in Twice's words: its class and the safe detail (features keep only a short
 * path/name charset), never the error text a tool printed. */
function cause(sig: string | null): string {
  const [cls = '', detail = ''] = (sig ?? '').split('|');
  if (!cls || cls === 'unknown') return 'an error';
  return detail ? `${cls} (${detail})` : cls;
}

/** The fix is named last: what an agent (and the lab's advice reader) acts on. */
export function cardLine(c: Card): string {
  const prep = c.steps.slice(0, -1);
  const last = c.steps.at(-1)?.cmd ?? '';
  const how =
    c.trigger === 'recover'
      ? prep.length
        ? `If \`${c.label}\` fails with ${cause(c.sig)}: run ${list(prep)}, then retry`
        : `If \`${c.label}\` fails with ${cause(c.sig)}, use \`${last}\` instead`
      : prep.length
        ? `Before \`${last}\` here, run ${list(prep)}`
        : `To run \`${c.label}\` here, use \`${last}\``;
  return `[twice:${c.id}] ${how} (worked in ${n(c.support)}${saving(c)}).`;
}
