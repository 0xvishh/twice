// L4 lessons (docs/LEARNING_MODEL.md §3-§4, §7): identity from learnable incidents, the
// recovery-population trials of each lesson, and the compliance of Twice's own deliveries.
// Pure: rows in, rows out. replay.ts folds them into cell state.

import { h, KEY_VER, LEARNABLE, type ResolutionStep, shellKind } from '../experience/index.ts';
import { commandTokens } from '../text.ts';
import { COMPLIANCE_WINDOW } from './gate.ts';

export type State =
  | 'observed'
  | 'tentative'
  | 'candidate'
  | 'shadow'
  | 'verified'
  | 'active'
  | 'revalidating'
  | 'degraded'
  | 'retired';
export type Level = 'observe' | 'explain' | 'context' | 'steer' | 'rewrite' | 'validate' | 'block';
export type At = 'session_start' | 'prompt' | 'pre_action' | 'post_failure';
export type Compliance = 'followed' | 'ignored' | 'pre_treated' | 'unobserved' | 'unactionable';
export type Outcome = 'success' | 'failure' | 'unknown';

/** Levels that decide (deny or change the call) rather than inform. */
export const DECISIONS: ReadonlySet<string> = new Set(['steer', 'rewrite', 'validate', 'block']);

// ---------------------------------------------------------------------------------------------
// Inputs (read from the L1 tables and the ledger by index.ts).

export interface ActionRow {
  eventId: string;
  sessionId: string;
  stream: string;
  episodeId: string;
  ord: number;
  lts: string;
  workspace: string;
  runtime: string;
  toolClass: string | null;
  actionKey: string | null;
  cmdNorm: string | null;
  outcome: string | null;
  causeClass: string | null;
  causeDetail: string | null;
  unitId: string;
  censored: boolean;
}

export interface IncidentRow {
  id: string;
  failEventId: string;
  actionKey: string | null;
  causeClass: string | null;
  causeDetail: string | null;
  resolutionKind: string;
  resolutionSteps: ResolutionStep[];
  resolutionKey: string | null;
  resolvedEventId: string | null;
  safety: string;
  unitId: string;
  lts: string;
  /** Of the failing action. */
  toolClass: string | null;
  workspace: string;
  runtime: string;
}

export interface Intervention {
  eventId: string;
  lts: string;
  sessionId: string;
  stream: string;
  workspace: string;
  runtime: string;
  refCallId: string | null;
  objectId: string;
  level: string;
  at: string;
  /** probe-absent: a validate probe found the condition absent; nothing was delivered. */
  mode: 'live' | 'shadow' | 'holdout' | 'probe-absent';
  probe: 'present' | 'absent' | null;
}

export type GovKind = 'approve' | 'off' | 'forget' | 'correct';
export interface Gov {
  eventId: string;
  lts: string;
  kind: GovKind;
}

/** All actions of one (session, stream), in ord order, plus indexes for the lesson queries. */
export interface ActionIndex {
  streams: Map<string, ActionRow[]>;
  byKey: Map<string, Set<string>>;
  byEvent: Map<string, { stream: string; i: number }>;
}

export function indexActions(rows: ActionRow[]): ActionIndex {
  const streams = new Map<string, ActionRow[]>();
  const byKey = new Map<string, Set<string>>();
  const byEvent = new Map<string, { stream: string; i: number }>();
  for (const r of rows) {
    const k = `${r.sessionId}\0${r.stream}`;
    const list = streams.get(k) ?? [];
    if (!list.length) streams.set(k, list);
    byEvent.set(r.eventId, { stream: k, i: list.length });
    // A hook may name the call by its native tool_use id.
    const native = r.eventId.lastIndexOf(':call:');
    if (native >= 0) {
      byEvent.set(`${r.sessionId}\0${r.eventId.slice(native + 6)}`, { stream: k, i: list.length });
    }
    list.push(r);
    if (r.actionKey) {
      const s = byKey.get(r.actionKey) ?? new Set<string>();
      if (!s.size) byKey.set(r.actionKey, s);
      s.add(k);
    }
  }
  return { streams, byKey, byEvent };
}

// ---------------------------------------------------------------------------------------------
// Identity.

export interface Lesson {
  id: string;
  keyVer: number;
  toolClass: string;
  actionKey: string;
  causeClass: string | null;
  causeDetail: string | null;
  resolutionKind: string;
  /** The R normalized set: step keys (prerequisite, human-instructed) or diff tokens (variant). */
  rSet: string[];
  resolutionKey: string;
  resolutionSteps: ResolutionStep[];
  safety: 'safe' | 'read-suggested' | 'unsafe';
  text: string;
  variant: { key: string; plus: string[]; minus: string[] } | null;
}

const WORD = /^[a-z][\w.:@/+-]*$/i;
const MAX_WORDS = 3;

/**
 * A step of R as it keys a lesson: shell commands by up to 3 leading words plus their flag set,
 * so positional service names don't split a lesson (`docker compose up -d postgres` ==
 * `docker compose up -d`); sleeps and `cd` never count. Other tools by action key.
 * ponytail: 3 words keeps `apt-get install libfoo` whole and drops `brew services start <svc>`'s
 * service; a 4-word subcommand chain is cut.
 */
export function stepKey(actionKey: string | null, cmdNorm: string | null): string | null {
  if (!actionKey?.startsWith('shell:')) return actionKey;
  const segs: string[] = [];
  for (const part of (cmdNorm ?? '').split(/&&|\|\||;/)) {
    if (/^\s*cd\s/.test(part) || shellKind(part) === 'sleep') continue;
    const t = commandTokens(part);
    if (!t.length) continue;
    const words: string[] = [];
    for (const x of t) {
      if (x.startsWith('-') || !WORD.test(x) || words.length === MAX_WORDS) break;
      words.push(x);
    }
    const flags = [...new Set(t.filter((x) => /^-/.test(x)).map((x) => x.split('=')[0] ?? x))];
    segs.push([...words, ...flags.sort()].join(' '));
  }
  return segs.length ? segs.join(' && ') : null;
}

const SAFETY_RANK = { safe: 0, 'read-suggested': 1, unsafe: 2 } as const;
type Safety = keyof typeof SAFETY_RANK;
export const worstSafety = (a: Safety, b: string): Safety =>
  (b in SAFETY_RANK && SAFETY_RANK[b as Safety] > SAFETY_RANK[a] ? b : a) as Safety;

/** The lesson an incident forms, or null if it may not form one (LEARNING_MODEL §3). */
export function lessonOf(inc: IncidentRow): Lesson | null {
  if (!LEARNABLE.has(inc.resolutionKind as never) || !inc.actionKey || !inc.toolClass) return null;
  let rSet: string[];
  let variant: Lesson['variant'] = null;
  if (inc.resolutionKind === 'variant') {
    const toks = (inc.resolutionKey ?? '').split(' ').filter(Boolean);
    if (!toks.length) return null;
    rSet = [...new Set(toks)].sort();
    variant = {
      key: inc.resolutionSteps[0]?.actionKey ?? inc.actionKey,
      plus: toks.filter((t) => t[0] === '+').map((t) => t.slice(1)),
      minus: toks.filter((t) => t[0] === '-').map((t) => t.slice(1)),
    };
  } else {
    const keys = inc.resolutionSteps.map((s) => stepKey(s.actionKey, s.cmdNorm));
    rSet = [...new Set(keys.filter((k): k is string => !!k))].sort();
    if (!rSet.length) return null;
  }
  const key = [
    inc.toolClass,
    inc.actionKey,
    inc.causeClass,
    inc.causeDetail,
    inc.resolutionKind,
    rSet,
  ];
  const lesson: Lesson = {
    id: h('l-', ...key),
    keyVer: KEY_VER,
    toolClass: inc.toolClass,
    actionKey: inc.actionKey,
    causeClass: inc.causeClass,
    causeDetail: inc.causeDetail,
    resolutionKind: inc.resolutionKind,
    rSet,
    resolutionKey: rSet.join(variant ? ' ' : ' ; '),
    resolutionSteps: inc.resolutionSteps,
    safety: worstSafety('safe', inc.safety),
    text: '',
    variant,
  };
  lesson.text = lessonText(lesson);
  return lesson;
}

const display = (actionKey: string) => actionKey.replace(/^[a-z_]+:/, '');

/** The lesson as words: what fails, why, and what fixed it. Indexed by FTS. */
export function lessonText(l: Lesson): string {
  const cause = `${l.causeClass ?? 'unknown'}${l.causeDetail ? ` (${l.causeDetail})` : ''}`;
  const steps = l.resolutionSteps
    .map((s) => `\`${s.cmdNorm ?? s.actionKey ?? ''}\``)
    .join(' then ');
  const fix =
    l.resolutionKind === 'variant'
      ? `retry with the change \`${l.resolutionKey}\``
      : `run ${steps} first, then retry`;
  return `\`${display(l.actionKey)}\` fails with ${cause}: ${fix}.`;
}

/** A clean incident makes a new cell tentative; anything else makes it observed (§6). */
export const isClean = (inc: IncidentRow): boolean =>
  (inc.resolutionKind === 'prerequisite' || inc.resolutionKind === 'variant') &&
  inc.causeClass !== null &&
  inc.causeClass !== 'unknown' &&
  inc.safety === 'safe';

// ---------------------------------------------------------------------------------------------
// Matching actions against a lesson.

const tokenSet = (cmd: string | null) => new Set((cmd ?? '').split(/\s+/).filter(Boolean));

export interface Matcher {
  isAttempt(x: ActionRow): boolean;
  failS(x: ActionRow): boolean;
  /** Has R's shape (any outcome): a step of R, or for a variant the changed attempt. */
  rShape(x: ActionRow): boolean;
  /** An R step that succeeded. */
  isR(x: ActionRow): boolean;
  classify(x: ActionRow): Outcome;
}

export function matcher(l: Lesson): Matcher {
  const v = l.variant;
  const isAttempt = (x: ActionRow) =>
    x.actionKey === l.actionKey || (v !== null && x.actionKey === v.key);
  const failS = (x: ActionRow) =>
    !x.censored &&
    x.outcome === 'fail' &&
    x.causeClass === l.causeClass &&
    (x.causeDetail ?? null) === (l.causeDetail ?? null);
  const rShape = (x: ActionRow) => {
    if (v) {
      if (!isAttempt(x)) return false;
      const t = tokenSet(x.cmdNorm);
      return v.plus.every((p) => t.has(p)) && !v.minus.some((m) => t.has(m));
    }
    const k = stepKey(x.actionKey, x.cmdNorm);
    return k !== null && l.rSet.includes(k);
  };
  return {
    isAttempt,
    failS,
    rShape,
    isR: (x) => !x.censored && x.outcome === 'ok' && rShape(x),
    classify: (x) =>
      x.censored ? 'unknown' : x.outcome === 'ok' ? 'success' : failS(x) ? 'failure' : 'unknown',
  };
}

const ms = (lts: string) => {
  const t = Date.parse(lts);
  return Number.isFinite(t) ? t : 0;
};
export const cellKey = (workspace: string, runtime: string) => JSON.stringify([workspace, runtime]);

// ---------------------------------------------------------------------------------------------
// Trials: the next attempt of A after fail_S(A) in the same episode (LEARNING_MODEL §4).

export interface Trial {
  cell: string;
  workspace: string;
  runtime: string;
  unit: string;
  failLts: string;
  lts: string;
  failEventId: string;
  /** The attempt: an observed, uncensored result. */
  eventId: string;
  sessionId: string;
  treated: boolean;
  ok: boolean;
  elapsed: number;
  /** A live Twice delivery touched the chain: the agent saw a hint (never feeds necessity). */
  delivered: boolean;
}

export interface BaseObs {
  cell: string;
  workspace: string;
  runtime: string;
  unit: string;
  lts: string;
  eventId: string;
  hit: boolean;
  /** The first attempt passed (a miss that failed another way could not show S). */
  ok: boolean;
}

function streamsOf(l: Lesson, ix: ActionIndex): string[] {
  const keys = new Set([...(ix.byKey.get(l.actionKey) ?? [])]);
  if (l.variant) for (const k of ix.byKey.get(l.variant.key) ?? []) keys.add(k);
  return [...keys].sort();
}

/** The lesson names a condition: a known cause class, or an unknown one with a specific detail (a
 * structured error code such as `approval_required`). An unknown cause with no detail lumps every
 * failure no rule recognizes together, so it never speaks before the failure. */
export const identified = (l: { causeClass: string | null; causeDetail: string | null }) =>
  !!l.causeClass && (l.causeClass !== 'unknown' || !!l.causeDetail);

/** Same failure (action key, cause class and detail), another R: an alternative fix. Its safety
 * doesn't matter here: an unsafe R (`curl … | sh`) still treated the failure. */
export const isSibling = (l: Lesson, x: Lesson): boolean =>
  x.id !== l.id &&
  x.actionKey === l.actionKey &&
  x.causeClass === l.causeClass &&
  x.causeDetail === l.causeDetail;

/**
 * Trials and base-rate observations of a lesson over every stream that ran A. Dropped: censored
 * or unobserved attempts, fail_other, attempts after a sibling's R (another fix treated them: not
 * A untreated), and tampered sessions. Twice's live deliveries are marked.
 */
export function trialsOf(
  l: Lesson,
  ix: ActionIndex,
  live: Map<string, Intervention[]>,
  tampered: Set<string>,
  siblings: Lesson[] = [],
): { trials: Trial[]; base: BaseObs[] } {
  const m = matcher(l);
  const alt = siblings.map(matcher);
  const altR = (x: ActionRow) => alt.some((s) => s.isR(x));
  const mine = new Set([l.id, ...siblings.map((x) => x.id)]);
  const trials: Trial[] = [];
  const firsts = new Map<string, BaseObs>();
  const first = (x: ActionRow, hit: boolean) => {
    const obs: BaseObs = {
      cell: cellKey(x.workspace, x.runtime),
      workspace: x.workspace,
      runtime: x.runtime,
      unit: x.unitId,
      lts: x.lts,
      eventId: x.eventId,
      hit,
      ok: x.outcome === 'ok',
    };
    const key = `${obs.cell}\0${obs.unit}`;
    const prev = firsts.get(key);
    if (!prev || obs.lts < prev.lts || (obs.lts === prev.lts && obs.eventId < prev.eventId)) {
      firsts.set(key, obs);
    }
  };
  for (const k of streamsOf(l, ix)) {
    const arr = ix.streams.get(k) ?? [];
    const sid = arr[0]?.sessionId ?? '';
    if (tampered.has(sid)) continue;
    const hooks = live.get(sid) ?? [];
    // First attempts a probe of this failure (this lesson's or a sibling's) found present and a
    // validate deny censored: native call ids.
    const validated = new Set(
      hooks
        .filter((v) => v.level === 'validate' && v.probe === 'present' && mine.has(v.objectId))
        .map((v) => v.refCallId),
    );
    const native = (x: ActionRow) => x.eventId.slice(x.eventId.lastIndexOf(':call:') + 6);
    let rDone = false;
    let firstSeen = false;
    /** The first A, denied because a probe saw the condition: a hit if R answers the deny. */
    let held: ActionRow | undefined;
    arr.forEach((x, i) => {
      // base rate: the stream's first A, if R wasn't already done and it was observed. A first A
      // a validate deny censored is observed by the next attempt the world answers, untreated; or,
      // when R (or a sibling's) runs first, by the probe that saw the condition (§4).
      if (!firstSeen && x.actionKey === l.actionKey) {
        if (
          x.censored &&
          !held &&
          !rDone &&
          (validated.has(native(x)) || validated.has(x.eventId))
        ) {
          held = x;
        } else {
          firstSeen = true;
          // a first attempt that already is the fix (the variant A') has R done: not A untreated
          if (
            !rDone &&
            !x.censored &&
            !m.rShape(x) &&
            (x.outcome === 'ok' || x.outcome === 'fail')
          ) {
            first(x, m.failS(x));
          }
        }
      }
      if (m.isR(x) || altR(x)) {
        rDone = true;
        if (held && !firstSeen) {
          firstSeen = true;
          first(held, true);
        }
      }
      if (x.actionKey !== l.actionKey || !m.failS(x)) return;
      // A censored attempt (Twice denied it) observed nothing and is dropped: the trial is the
      // next attempt the world answered, treated if R succeeded anywhere in between.
      let j = i + 1;
      while (j < arr.length && (arr[j] as ActionRow).episodeId === x.episodeId) {
        const z = arr[j] as ActionRow;
        if (m.isAttempt(z) && !z.censored) break;
        j++;
      }
      const y = arr[j];
      if (!y || y.episodeId !== x.episodeId) return;
      if (y.outcome !== 'ok' && !m.failS(y)) return; // fail_other, denied, rejected, no result
      const treated = m.rShape(y) || arr.slice(i + 1, j).some(m.isR);
      // Untreated means A again: a changed command without R (a bypass like `--no-verify`, another
      // variant) says nothing about whether A works without R, and neither does A after another
      // known fix (`docker compose down && up --build` for `docker compose up -d`).
      if (!treated && (y.cmdNorm !== x.cmdNorm || arr.slice(i + 1, j).some(altR))) return;
      const chain = new Set(arr.slice(i, j + 1).map((a) => a.eventId));
      trials.push({
        cell: cellKey(y.workspace, y.runtime),
        workspace: y.workspace,
        runtime: y.runtime,
        unit: x.unitId,
        failLts: x.lts,
        lts: y.lts,
        failEventId: x.eventId,
        eventId: y.eventId,
        sessionId: sid,
        treated,
        ok: y.outcome === 'ok',
        elapsed: ms(y.lts) - ms(x.lts),
        delivered: hooks.some(
          (v) =>
            (v.refCallId !== null && chain.has(v.refCallId)) || (v.lts >= x.lts && v.lts <= y.lts),
        ),
      });
    });
  }
  return { trials, base: [...firsts.values()] };
}

// ---------------------------------------------------------------------------------------------
// Compliance (LEARNING_MODEL §7): what the agent did in the same stream after a delivery.

export interface Observed {
  compliance: Compliance | null;
  outcome: Outcome | null;
  /** The attempt whose outcome was observed (never censored when outcome is known). */
  attemptId: string | null;
  /** A step of R was tried and failed after the delivery. */
  rFailed: boolean;
  /** shadow/holdout: would the lesson have been right? */
  shadow: 'hit' | 'miss' | null;
  /** holdout: A succeeded untreated. */
  untreatedOk: boolean;
}

export function observe(
  m: Matcher,
  v: Intervention,
  arr: ActionRow[],
  anchor: number,
  decision = DECISIONS.has(v.level),
): Observed {
  const none: Observed = {
    compliance: null,
    outcome: null,
    attemptId: null,
    rFailed: false,
    shadow: null,
    untreatedOk: false,
  };
  const at = arr[anchor];
  const after = arr.slice(anchor + 1);
  const episode = at?.episodeId ?? after[0]?.episodeId;
  const sameEp = after.filter((x) => x.episodeId === episode);
  if (v.mode !== 'live') {
    const j = sameEp.findIndex(m.isAttempt);
    const y = sameEp[j];
    if (!y || y.censored || (y.outcome !== 'ok' && !m.failS(y))) return none;
    const treated = m.rShape(y) || sameEp.slice(0, j).some(m.isR);
    const ok = y.outcome === 'ok';
    return {
      ...none,
      attemptId: y.eventId,
      shadow: treated === ok ? 'hit' : 'miss',
      untreatedOk: !treated && ok,
    };
  }
  if (v.at === 'pre_action' && !decision) return { ...none, compliance: 'unactionable' };
  if (arr.slice(0, anchor + 1).some(m.isR)) return { ...none, compliance: 'pre_treated' };
  let rSeen = false;
  let rFailed = false;
  const window = sameEp.slice(0, COMPLIANCE_WINDOW);
  for (const x of window) {
    if (m.isAttempt(x)) {
      const followed = rSeen || m.rShape(x);
      const outcome = m.classify(x);
      return {
        ...none,
        compliance: followed ? 'followed' : 'ignored',
        outcome,
        attemptId: outcome === 'unknown' ? null : x.eventId,
        rFailed,
      };
    }
    if (m.rShape(x)) {
      if (m.isR(x)) rSeen = true;
      else if (!x.censored && x.outcome === 'fail') rFailed = true;
    }
  }
  if (!rSeen) return { ...none, compliance: 'unobserved', rFailed };
  const y = sameEp.slice(window.length).find(m.isAttempt);
  const outcome = y ? m.classify(y) : 'unknown';
  return {
    ...none,
    compliance: 'followed',
    outcome,
    attemptId: y && outcome !== 'unknown' ? y.eventId : null,
    rFailed,
  };
}

/** Where an intervention sits among the actions: its call, or the last action before it. */
export function anchorOf(
  v: Pick<Intervention, 'refCallId' | 'sessionId' | 'stream' | 'lts'>,
  ix: ActionIndex,
): { arr: ActionRow[]; anchor: number } {
  const ref =
    v.refCallId === null
      ? undefined
      : (ix.byEvent.get(v.refCallId) ?? ix.byEvent.get(`${v.sessionId}\0${v.refCallId}`));
  if (ref) return { arr: ix.streams.get(ref.stream) ?? [], anchor: ref.i };
  const arr = ix.streams.get(`${v.sessionId}\0${v.stream}`) ?? [];
  let anchor = -1;
  while (anchor + 1 < arr.length && (arr[anchor + 1] as ActionRow).lts <= v.lts) anchor++;
  return { arr, anchor };
}

export interface Delivery {
  v: Intervention;
  workspace: string;
  runtime: string;
  unit: string;
  o: Observed;
}

/** Each intervention of a lesson with what the agent did after it. */
export function deliveriesOf(l: Lesson, ix: ActionIndex, vs: Intervention[]): Delivery[] {
  const m = matcher(l);
  return vs.map((v) => {
    const { arr, anchor } = anchorOf(v, ix);
    const at = arr[anchor] ?? arr[anchor + 1];
    return {
      v,
      workspace: at?.workspace ?? v.workspace,
      runtime: at?.runtime ?? v.runtime,
      unit: at?.unitId ?? '',
      o: observe(m, v, arr, anchor),
    };
  });
}
