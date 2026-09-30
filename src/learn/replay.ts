// Cell replay (docs/LEARNING_MODEL.md §4-§7): each lesson's evidence in derivation order, folded
// into per-(workspace, runtime) cell state. Everything a cell stores is an event lts or a count;
// time-based transitions happen at read time (effectiveState).

import {
  ABSENT_P,
  BASE_RATE_UNITS,
  belief,
  DEGRADE_FOLLOWED_FAILURES,
  DEGRADED_BELIEF,
  ESCALATE_IGNORED_FAILURES,
  FORMATION_UNITS,
  type Gate,
  GONE_P,
  gate,
  HELD_OUT_MIN,
  INDEPENDENT_MS,
  median,
  NECESSITY_MIN,
  NECESSITY_WINDOW,
  PRE_ACTION_BASE_RATE,
  PRIOR,
  PROACTIVE_BASE_RATE,
  RETIRE_AFTER_MS,
  REVALIDATE_RECOVERIES,
  type Table,
  transferredPrior,
  UNTREATED_ELAPSED,
  VERIFIED_BELIEF,
} from './gate.ts';
import {
  type At,
  type BaseObs,
  cellKey,
  type Delivery,
  type Gov,
  type IncidentRow,
  isClean,
  type Lesson,
  type Level,
  type State,
  type Trial,
} from './lessons.ts';

/** Unverified states that may speak up front (§7), from one clean unit of their own. */
const UPFRONT_STATES: ReadonlySet<State> = new Set(['tentative', 'candidate', 'shadow']);
const UPFRONT_UNITS = 1;
const RANK: Record<State, number> = {
  observed: 0,
  tentative: 1,
  candidate: 2,
  shadow: 3,
  verified: 4,
  active: 5,
  revalidating: 4,
  degraded: -1,
  retired: -2,
};
/** Only these carry across runtimes and workspaces (ARCHITECTURE: harness tools stay scoped). */
export const TRANSFERS: ReadonlySet<string> = new Set(['shell', 'mcp']);

// A fold compares the same few thousand timestamps millions of times: parse each once.
// ponytail: cleared wholesale at 100k entries, which only a long-lived process (mcp, bench) reaches.
const parsed = new Map<string, number>();
const ms = (lts: string) => {
  let t = parsed.get(lts);
  if (t === undefined) {
    if (parsed.size >= 100_000) parsed.clear();
    const x = Date.parse(lts);
    t = Number.isFinite(x) ? x : 0;
    parsed.set(lts, t);
  }
  return t;
};
const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
const lastN = <T>(xs: T[], n: number) => xs.slice(Math.max(0, xs.length - n));

export interface EvidenceRow {
  objectId: string;
  cellKey: string;
  dimension: string;
  eventId: string;
  unitId: string;
  runtime: string;
  lts: string;
}

export interface ChangeRow {
  objectId: string;
  cellKey: string;
  lts: string;
  action: string;
  fromState: string | null;
  toState: string | null;
  reason: string;
  eventId: string;
}

export interface CellRow {
  lessonId: string;
  workspace: string;
  runtime: string;
  state: State;
  level: Level;
  at: At;
  approved: number;
  a: number;
  b: number;
  c: number;
  d: number;
  heldoutA: number;
  heldoutB: number;
  heldoutC: number;
  heldoutD: number;
  alpha: number;
  beta: number;
  baseRateHits: number;
  baseRateN: number;
  followedSuccess: number;
  followedFailure: number;
  ignoredSuccess: number;
  ignoredFailure: number;
  units: number;
  formedLts: string | null;
  stateSinceLts: string | null;
  lastEvidenceLts: string | null;
  evidenceCutoffLts: string | null;
}

type Item = { lts: string; id: string; cell: string; workspace: string; runtime: string } & (
  | { t: 'incident'; inc: IncidentRow }
  | { t: 'trial'; trial: Trial }
  | { t: 'base'; obs: BaseObs }
  | { t: 'delivery'; d: Delivery }
  | { t: 'gov'; gov: Gov }
);
const T_ORDER = { incident: 0, trial: 1, base: 2, delivery: 3, gov: 4 } as const;

/** The mutable state of one cell during replay. */
export interface Acc {
  cell: string;
  workspace: string;
  runtime: string;
  /** Formed at least once: the cell is stored (a forgotten cell stays, retired). */
  stored: boolean;
  /** Formed since the last forget. */
  formed: boolean;
  state: State;
  level: Level;
  at: At;
  prior: [number, number];
  support: { unit: string; lts: string }[];
  trials: Trial[];
  base: BaseObs[];
  /** Sum of w_f over followed successes. */
  wf: number;
  fs: number;
  ff: number;
  /** Followed failures since the last followed success (degrade counts these, not the total). */
  ffRun: number;
  is: number;
  if: number;
  esc: number;
  escalated: boolean;
  recover: number;
  /** Revalidating because the condition looked absent (untreated first attempts kept working). */
  absent: boolean;
  /** Degraded by belief alone: fresh independent support can bring it back (§6). */
  soft: boolean;
  /** Since when predictive up-front context is retracted (a followed failure, R failing after a
   * delivery, the condition looking absent): until FORMATION_UNITS fresh independent units (§7). */
  hold: string | null;
  holdout: boolean[];
  formedLts: string | null;
  stateSince: string | null;
  lastEvidence: string | null;
  evidence: EvidenceRow[];
}

export const fresh = (x: { cell: string; workspace: string; runtime: string }): Acc => ({
  cell: x.cell,
  workspace: x.workspace,
  runtime: x.runtime,
  stored: false,
  formed: false,
  state: 'observed',
  level: 'observe',
  at: 'post_failure',
  prior: [PRIOR.observed[0], PRIOR.observed[1]],
  support: [],
  trials: [],
  base: [],
  wf: 0,
  fs: 0,
  ff: 0,
  ffRun: 0,
  is: 0,
  if: 0,
  esc: 0,
  escalated: false,
  recover: 0,
  absent: false,
  soft: false,
  hold: null,
  holdout: [],
  formedLts: null,
  stateSince: null,
  lastEvidence: null,
  evidence: [],
});

export interface CellStats {
  full: Table;
  held: Table;
  gate: Gate;
  alpha: number;
  beta: number;
  belief: number;
  /** d / (c + d) over the last 10 untreated, undelivered units; null without any. */
  necessity: number | null;
  necessityLow: boolean;
  baseRate: number;
  baseHits: number;
  baseN: number;
  units: number;
  /** All trials, F included (biased toward R), with >= 2 undelivered untreated: no lift at all. */
  noLift: boolean;
}

/** Per unit and arm, one observation by majority; a tie goes against the lesson. */
export function collapse(trials: Pick<Trial, 'unit' | 'treated' | 'ok'>[]): Table {
  const per = new Map<string, [number, number, number, number]>();
  for (const t of trials) {
    const x = per.get(t.unit) ?? [0, 0, 0, 0];
    if (!per.has(t.unit)) per.set(t.unit, x);
    const i = (t.treated ? 0 : 2) + (t.ok ? 0 : 1);
    x[i] = (x[i] ?? 0) + 1;
  }
  const out = { a: 0, b: 0, c: 0, d: 0 };
  for (const [tOk, tFail, uOk, uFail] of per.values()) {
    if (tOk + tFail) {
      if (tOk > tFail) out.a++;
      else out.b++;
    }
    if (uOk + uFail) {
      if (uFail > uOk) out.d++;
      else out.c++;
    }
  }
  return out;
}

type Support = { unit: string; lts: string };

/** One per unit, then units at least INDEPENDENT_MS apart, greedily from the first (§2). */
export function independent(support: Support[]): Support[] {
  const out: Support[] = [];
  for (const s of [...support].sort((x, y) => cmp(x.lts, y.lts))) {
    const last = out.at(-1);
    if (!last || ms(s.lts) - ms(last.lts) >= INDEPENDENT_MS) out.push(s);
  }
  return out;
}

/**
 * Trials relabeled by independent group: units at least INDEPENDENT_MS apart, greedily from the
 * first failure, as for support (§2). A burst of 30-minute units (one outage, one flaky hour) is
 * one group, so collapse() makes it one observation per arm, by majority.
 */
function grouped<T extends Pick<Trial, 'unit' | 'failLts'>>(trials: T[]): T[] {
  const group = new Map<string, string>();
  let start = '';
  let label = '';
  for (const t of [...trials].sort((x, y) => cmp(x.failLts, y.failLts))) {
    if (group.has(t.unit)) continue;
    if (!label || ms(t.failLts) - ms(start) >= INDEPENDENT_MS) {
      start = t.failLts;
      label = t.unit;
    }
    group.set(t.unit, label);
  }
  return trials.map((t) => ({ ...t, unit: group.get(t.unit) ?? t.unit }));
}

export function statsOf(c: Acc, confirmed: number, rejected: number, pbar: number): CellStats {
  const el = c.trials.filter((t) => t.treated).map((t) => t.elapsed);
  const min = el.length ? UNTREATED_ELAPSED * median(el) : 0;
  const trials = c.trials.filter((t) => t.treated || t.elapsed >= min);
  const ind = independent(c.support);
  // F: support only. Units within INDEPENDENT_MS of a formation unit are correlated with it.
  const f = ind.slice(0, FORMATION_UNITS);
  const heldOut = (t: Trial) =>
    f.every((x) => x.unit !== t.unit && Math.abs(ms(t.failLts) - ms(x.lts)) >= INDEPENDENT_MS);
  const full = collapse(trials);
  const held = collapse(grouped(trials.filter(heldOut)));
  // No lift: untreated A (sessions without a delivery, as for necessity: after an ignored hint the
  // agent's own other fix is no lesson yet) did as well as A with R, all trials counted.
  const quiet = gate(collapse(trials.filter((t) => t.treated || !t.delivered)), pbar);
  // necessity: untreated recovery trials in sessions without a delivery, one per unit, in order
  const byUnit = new Map<string, Trial[]>();
  for (const t of trials) {
    if (t.treated || t.delivered) continue;
    const list = byUnit.get(t.unit) ?? [];
    if (!list.length) byUnit.set(t.unit, list);
    list.push(t);
  }
  const fails = [...byUnit.values()].map((ts) => collapse(ts).d === 1);
  const share = (xs: boolean[]) => xs.filter(Boolean).length / xs.length;
  const n10 = lastN(fails, 10);
  const n5 = lastN(fails, NECESSITY_WINDOW);
  const alpha = c.prior[0] + full.a + c.wf + 3 * confirmed;
  const beta = c.prior[1] + full.b + 2 * c.ff + 3 * rejected;
  const base = lastN(c.base, BASE_RATE_UNITS);
  const baseHits = base.filter((x) => x.hit).length;
  return {
    full,
    held,
    gate: gate(held, pbar),
    alpha,
    beta,
    belief: belief(alpha, beta),
    necessity: n10.length ? share(n10) : null,
    necessityLow: n5.length === NECESSITY_WINDOW && share(n5) < NECESSITY_MIN,
    baseRate: base.length ? baseHits / base.length : 0,
    baseHits,
    baseN: base.length,
    units: ind.length,
    noLift: !quiet.pooled && quiet.lift <= 0,
  };
}

export interface LessonOut {
  cells: CellRow[];
  evidence: EvidenceRow[];
  changes: ChangeRow[];
}

interface Signal {
  followedFailure?: boolean;
  /** A step of R failed after a delivery. */
  rFailed?: boolean;
  /** An unverified up-front delivery was ignored and A passed. */
  ignoredPass?: boolean;
  supporting?: boolean;
  reval?: string;
  /** The condition looks gone (degrade, recoverable: it may come back). */
  gone?: string;
}

/**
 * The run of untreated first attempts that succeeded, most recent last, and the chance of such a
 * run if the condition still held at the base rate seen before it (Laplace-smoothed, so 5 of 5
 * doesn't make one success impossible). Only for a lesson common enough to speak up front: a rare
 * one costs nothing while it stays quiet.
 */
function absence(c: Acc): { run: number; p: number; chance: number } | undefined {
  let run = 0;
  while (run < c.base.length && !c.base[c.base.length - 1 - run]?.hit) run++;
  const before = lastN(c.base.slice(0, c.base.length - run), BASE_RATE_UNITS);
  const p = (before.filter((x) => x.hit).length + 1) / (before.length + 2);
  if (!run || !before.length || p < PROACTIVE_BASE_RATE) return undefined;
  return { run, p, chance: (1 - p) ** run };
}

/** A validate deny whose A then worked without R: the probe saw the condition, the world didn't. */
const falseAlarm = (d: Delivery): boolean =>
  d.v.level === 'validate' &&
  d.o.compliance === 'ignored' &&
  d.o.outcome === 'success' &&
  d.o.attemptId !== null;

/** A live delivery that was followed or ignored with an observed outcome, the condition present. */
export const informative = ({ v, o }: Delivery): boolean =>
  v.mode === 'live' &&
  v.probe !== 'absent' &&
  (o.compliance === 'followed' || o.compliance === 'ignored') &&
  (o.outcome === 'success' || o.outcome === 'failure') &&
  o.attemptId !== null;

export interface ReplayInput {
  incidents: IncidentRow[];
  trials: Trial[];
  base: BaseObs[];
  deliveries: Delivery[];
  govs: Gov[];
}

/** Fold one lesson's evidence, in derivation order, into its cells. */
export function replayLesson(l: Lesson, input: ReplayInput, pbar: number): LessonOut {
  const at = (x: { workspace: string; runtime: string }) => ({
    cell: cellKey(x.workspace, x.runtime),
    workspace: x.workspace,
    runtime: x.runtime,
  });
  const items: Item[] = [
    ...input.incidents.map(
      (inc): Item => ({ t: 'incident', inc, lts: inc.lts, id: inc.failEventId, ...at(inc) }),
    ),
    ...input.trials.map(
      (trial): Item => ({ t: 'trial', trial, lts: trial.lts, id: trial.eventId, ...at(trial) }),
    ),
    ...input.base.map(
      (obs): Item => ({ t: 'base', obs, lts: obs.lts, id: obs.eventId, ...at(obs) }),
    ),
    ...input.deliveries.map(
      (d): Item => ({ t: 'delivery', d, lts: d.v.lts, id: d.v.eventId, ...at(d) }),
    ),
    ...input.govs.map(
      (gov): Item => ({
        t: 'gov',
        gov,
        lts: gov.lts,
        id: gov.eventId,
        cell: '',
        workspace: '',
        runtime: '',
      }),
    ),
  ];
  items.sort((x, y) => cmp(x.lts, y.lts) || T_ORDER[x.t] - T_ORDER[y.t] || cmp(x.id, y.id));

  const cells = new Map<string, Acc>();
  const loose: EvidenceRow[] = [];
  const lv = {
    cutoff: null as string | null,
    off: false,
    approved: false,
    confirmed: 0,
    rejected: 0,
  };
  const changes: ChangeRow[] = [];
  const stats = (c: Acc) => statsOf(c, lv.confirmed, lv.rejected, pbar);
  const log = (
    c: Acc,
    it: Item,
    action: string,
    from: string | null,
    to: string | null,
    reason: string,
  ) => {
    changes.push({
      objectId: l.id,
      cellKey: c.cell,
      lts: it.lts,
      action,
      fromState: from,
      toState: to,
      reason,
      eventId: it.id,
    });
  };
  const move = (c: Acc, it: Item, to: State, reason: string) => {
    if (c.state === to) return;
    log(c, it, 'transition', c.state, to, reason);
    c.state = to;
    c.stateSince = it.lts;
  };
  const evid = (c: Acc, dimension: string, eventId: string, unitId: string, lts: string) => {
    if (c.evidence.some((e) => e.dimension === dimension && e.eventId === eventId)) return;
    c.evidence.push({
      objectId: l.id,
      cellKey: c.cell,
      dimension,
      eventId,
      unitId,
      runtime: c.runtime,
      lts,
    });
  };
  const form = (c: Acc, it: Item, state: State, reason: string) => {
    c.formed = true;
    c.stored = true;
    c.formedLts = it.lts;
    log(c, it, 'form', null, state, reason);
    c.state = state;
    c.stateSince = it.lts;
  };
  const firm = (c: Acc) => c.state === 'verified' || c.state === 'active';
  // Another agent's experience is a capped prior in a new cell, never authority (§5).
  // From another runtime of the same workspace (the same environment, another agent) an
  // unverified cell is enough for a tentative cell with the observed prior: decide() hints from it,
  // and the outcomes of those hints are this cell's own evidence from then on.
  const transfer = (c: Acc, it: Item, unit: string): boolean => {
    if (c.formed || lv.off || !TRANSFERS.has(l.toolClass)) return false;
    let best = -1;
    let near = false;
    for (const o of cells.values()) {
      if (o === c || !o.formed) continue;
      if (firm(o)) best = Math.max(best, stats(o).alpha);
      else if (o.workspace === c.workspace && RANK[o.state] >= RANK.tentative) near = true;
    }
    if (best >= 0) {
      c.prior = transferredPrior(best);
      form(c, it, 'shadow', 'transferred prior from a verified cell');
    } else if (near) form(c, it, 'tentative', 'another runtime of this workspace (unverified)');
    else return false;
    evid(c, 'cross_agent', it.id, unit, it.lts);
    return true;
  };
  const support = (c: Acc, unit: string, lts: string) => {
    if (!c.support.some((s) => s.unit === unit)) c.support.push({ unit, lts });
  };
  // Predictive up-front context (§7): an unverified lesson of >= 2 independent units of one clean,
  // safe fix whose first attempts fail often enough; decide() delivers it only when it predicts
  // this episode runs A. A retraction holds until FORMATION_UNITS fresh units support it again.
  const clean =
    (l.resolutionKind === 'prerequisite' || l.resolutionKind === 'variant') &&
    l.causeClass !== null &&
    l.causeClass !== 'unknown' &&
    l.safety === 'safe';
  const upfront = (c: Acc, s: CellStats) => {
    if (!clean || !UPFRONT_STATES.has(c.state)) return false;
    // its own units: a cell formed on a transferred prior has not seen the fix work here yet
    if (s.units < UPFRONT_UNITS) return false;
    const since = c.hold;
    if (since !== null) {
      if (independent(c.support.filter((x) => x.lts > since)).length < UPFRONT_UNITS) {
        return false;
      }
      c.hold = null;
    }
    return s.baseRate >= PROACTIVE_BASE_RATE;
  };
  const level = (c: Acc, it: Item) => {
    const s = stats(c);
    const br = s.baseRate;
    let lvl: Level = 'context';
    if (l.safety === 'unsafe' || c.state === 'degraded' || c.state === 'retired') lvl = 'explain';
    else if (c.state === 'observed') lvl = 'observe';
    else if (firm(c) && c.escalated && l.safety === 'safe') lvl = 'steer';
    let when: At = 'post_failure';
    // Proactive steer needs approval; proactive context needs a common failure (§7).
    if (lvl === 'steer' && lv.approved && br >= PRE_ACTION_BASE_RATE) when = 'pre_action';
    else if (lvl === 'context' && firm(c) && br >= PROACTIVE_BASE_RATE) when = 'session_start';
    else if (lvl === 'context' && upfront(c, s)) when = 'session_start';
    if (lvl !== c.level || when !== c.at) {
      log(c, it, 'level', `${c.level}@${c.at}`, `${lvl}@${when}`, `state ${c.state}`);
      c.level = lvl;
      c.at = when;
    }
  };
  const settle = (c: Acc, it: Item, sig: Signal) => {
    if (!c.formed) return;
    if (lv.off) move(c, it, 'retired', 'twice off');
    else if (c.state === 'degraded' && c.soft && c.stateSince !== null) {
      // An early belief verdict (one unlucky followed failure against two units) is not the last
      // word: outcomes the lesson did not cause (degraded, it delivers nothing) can return it to
      // candidate, and every gate after that is passed again. Not after retirement, and not when
      // untreated A says R isn't needed (necessity, no lift) or R keeps failing when followed.
      const since = c.stateSince;
      const s = stats(c);
      const n = independent(c.support.filter((x) => x.lts > since)).length;
      if (
        ms(it.lts) - ms(since) < RETIRE_AFTER_MS &&
        n >= FORMATION_UNITS &&
        s.belief >= DEGRADED_BELIEF &&
        c.ffRun < DEGRADE_FOLLOWED_FAILURES &&
        !s.necessityLow &&
        !s.noLift
      ) {
        c.soft = false;
        move(
          c,
          it,
          'candidate',
          `belief ${s.belief.toFixed(3)} again, ${n} fresh independent units`,
        );
      }
    }
    if (!lv.off && c.state !== 'retired' && c.state !== 'degraded') {
      const s = stats(c);
      // An unverified lesson's first followed failure is not a verdict on its own: on one or two
      // units, w_f 2 puts belief under 0.5 at once, and a 90% fix fails one time in ten. For a
      // deterministic cause (p̄ 0.05) one clean incident is ~18:1 for R, and one failure of a 90%
      // fix leaves ~2:1. The second followed failure retracts it, as for every state.
      const early = (c.state === 'tentative' || c.state === 'candidate') && c.ff < 2;
      const degrade =
        s.belief < DEGRADED_BELIEF && !early
          ? `belief ${s.belief.toFixed(3)} < ${DEGRADED_BELIEF}`
          : c.ffRun >= DEGRADE_FOLLOWED_FAILURES
            ? `${c.ffRun} followed failures in a row`
            : s.necessityLow
              ? `necessity < ${NECESSITY_MIN} over the last ${NECESSITY_WINDOW} untreated trials`
              : s.noLift
                ? 'no lift: A untreated did as well as with R'
                : c.state === 'revalidating' && c.absent && sig.gone
                  ? sig.gone
                  : '';
      const reval = sig.followedFailure ? 'followed failure' : sig.reval;
      if (!firm(c) && (sig.followedFailure || sig.rFailed || sig.gone !== undefined)) {
        c.hold = it.lts;
      }
      if (sig.followedFailure && c.state === 'tentative' && c.ffRun >= DEGRADE_FOLLOWED_FAILURES) {
        move(c, it, 'observed', `${c.ffRun} followed failures in a row while tentative`);
      } else if (RANK[c.state] >= RANK.tentative && degrade) {
        c.soft = s.belief < DEGRADED_BELIEF || degrade === sig.gone;
        move(c, it, 'degraded', degrade);
      } else if (firm(c) && reval) {
        c.recover = 0;
        c.absent = reval === sig.reval && sig.gone !== undefined;
        move(c, it, 'revalidating', reval);
      } else if (c.state === 'revalidating' && sig.supporting) {
        c.recover++;
        if (c.recover >= REVALIDATE_RECOVERIES) {
          c.absent = false;
          move(c, it, 'active', `${c.recover} fresh supporting outcomes`);
        }
      }
      for (;;) {
        const st = c.state;
        if ((st === 'observed' || st === 'tentative') && s.units >= FORMATION_UNITS) {
          move(c, it, 'candidate', `${s.units} independent units`);
        } else if (st === 'candidate' && s.held.a + s.held.b >= HELD_OUT_MIN) {
          move(c, it, 'shadow', `held-out a+b ${s.held.a + s.held.b}`);
        } else if (st === 'shadow' && s.gate.pass && s.belief >= VERIFIED_BELIEF) {
          const g = s.gate;
          move(c, it, 'verified', `lift ${g.lift.toFixed(3)}, z ${g.z.toFixed(3)}`);
        } else if (st === 'verified' && c.fs >= 1) {
          move(c, it, 'active', 'a delivered fix was followed and succeeded');
        } else break;
      }
    }
    level(c, it);
  };

  const govern = (it: Item & { t: 'gov' }) => {
    const k = it.gov.kind;
    if (k === 'forget') {
      // Forgetting the evidence forgets what was approved on it too.
      lv.cutoff = it.lts;
      lv.approved = false;
      lv.confirmed = 0;
      lv.rejected = 0;
      for (const [key, c] of [...cells]) {
        if (!c.stored) {
          cells.delete(key);
          continue;
        }
        log(c, it, 'forget', c.state, 'retired', 'twice forget: evidence cutoff');
        const r = fresh(c);
        r.stored = true;
        r.state = 'retired';
        r.level = 'explain';
        r.stateSince = it.lts;
        r.formedLts = c.formedLts;
        cells.set(key, r);
      }
      return;
    }
    if (k === 'approve') {
      lv.approved = true;
      lv.confirmed++;
    } else if (k === 'off') lv.off = true;
    else lv.rejected++;
    for (const c of cells.values()) {
      if (!c.formed) continue;
      if (k === 'approve') {
        evid(c, 'human_confirmed', it.id, '', it.lts);
        log(c, it, 'approve', c.state, c.state, 'twice approve');
      } else if (k === 'correct') {
        evid(c, 'human_rejected', it.id, '', it.lts);
        c.soft = false;
        if (c.state !== 'retired') move(c, it, 'degraded', 'twice correct');
      }
      settle(c, it, {});
    }
  };

  const deliver = (c: Acc, it: Item & { t: 'delivery' }, sig: Signal) => {
    const { v, o, unit } = it.d;
    // A probe found the condition absent and nothing was delivered: the session stays untreated
    // (necessity, base rate and trials read its actions as they came).
    if (v.mode === 'probe-absent') return;
    if (v.mode !== 'live') {
      if (!o.shadow || !o.attemptId) return;
      evid(c, o.shadow === 'hit' ? 'shadow_hit' : 'shadow_miss', o.attemptId, unit, it.lts);
      if (o.shadow === 'hit') {
        c.lastEvidence = it.lts;
        sig.supporting = true;
      }
      if (v.mode === 'holdout') {
        c.holdout.push(o.untreatedOk);
        if (lastN(c.holdout, 5).filter(Boolean).length >= 2) {
          sig.reval = 'untreated successes in 2 of the last 5 holdout sessions';
        }
      }
      return;
    }
    if (o.rFailed) {
      sig.reval = 'R failed after delivery';
      sig.rFailed = true;
    }
    // ponytail: revalidation on env_snapshot file changes and on a harness runtime major.minor
    // change waits for those events to carry what a lesson depends on; the stale-steer rule
    // (force context after 20 deliveries without an untreated trial) belongs to delivery.
    const comp = o.compliance;
    if (comp === 'unactionable' || comp === 'pre_treated') {
      evid(c, comp, v.eventId, unit, it.lts);
      return;
    }
    // Uninformative: the condition was absent, nothing was attempted, or the outcome is unknown.
    if (!informative(it.d) || !o.attemptId) return;
    // A validate deny whose A then worked without R: the probe saw the condition, the world didn't
    // (a stale probe, or a wrong answer). No evidence about R either way; decide() pauses
    // validation of this failure here until R is seen working again (§7).
    if (falseAlarm(it.d)) {
      evid(c, 'probe_false_alarm', o.attemptId, unit, it.lts);
      return;
    }
    evid(c, `delivered_${comp}_${o.outcome}`, o.attemptId, unit, it.lts);
    if (comp === 'followed' && o.outcome === 'success') {
      c.fs++;
      c.ffRun = 0;
      // w_f: 2 when the counterfactual failure was real (observed, or a probe saw the condition).
      // Only then is it a unit of support: R followed up front and A working says nothing about
      // the condition (after a change it still "works"), so it can't lift a hold or form a cell.
      const seen = v.at === 'post_failure' || v.probe === 'present';
      c.wf += seen ? 2 : 2 * stats(c).baseRate;
      if (seen) support(c, unit, it.lts);
      c.lastEvidence = it.lts;
      sig.supporting = true;
    } else if (comp === 'followed') {
      c.ff++;
      c.ffRun++;
      sig.followedFailure = true;
      c.escalated = false; // de-escalate one level
      c.esc = 0;
    } else if (o.outcome === 'success') {
      c.is++;
      // Told up front, ignored, and A passed: the prediction was not needed this time.
      if (!firm(c) && (v.at === 'prompt' || v.at === 'session_start')) sig.ignoredPass = true;
    } else {
      c.if++;
      c.esc++;
      if (c.esc >= ESCALATE_IGNORED_FAILURES && firm(c) && l.safety === 'safe') {
        c.escalated = true;
        c.esc = 0;
      }
    }
  };

  for (const it of items) {
    if (it.t === 'gov') {
      govern(it);
      continue;
    }
    const first = it.t === 'trial' ? it.trial.failLts : it.lts;
    if (lv.cutoff !== null && first <= lv.cutoff) continue;
    let c = cells.get(it.cell);
    if (!c) {
      c = fresh(it);
      cells.set(it.cell, c);
    }
    const sig: Signal = {};
    if (it.t === 'incident') {
      if (!transfer(c, it, it.inc.unitId) && !c.formed) {
        const why = `${it.inc.resolutionKind} incident, ${it.inc.safety}`;
        form(c, it, isClean(it.inc) ? 'tentative' : 'observed', why);
      }
      support(c, it.inc.unitId, it.lts);
      evid(c, 'resolution', it.inc.resolvedEventId ?? it.inc.failEventId, it.inc.unitId, it.lts);
      c.lastEvidence = it.lts;
      sig.supporting = true;
    } else if (it.t === 'trial') {
      c.trials.push(it.trial);
      transfer(c, it, it.trial.unit);
      if (it.trial.treated && it.trial.ok && c.formed) {
        c.lastEvidence = it.lts;
        sig.supporting = true;
      }
    } else if (it.t === 'base') {
      c.base.push(it.obs);
      const a = absence(c);
      if (a && a.chance < ABSENT_P) {
        const why = `${a.run} untreated first attempts in a row succeeded (base rate ${a.p.toFixed(2)}: chance ${a.chance.toFixed(3)})`;
        sig.reval = `condition absent: ${why}`;
        // flags the revalidation as absence-driven; degrades only once already revalidating
        sig.gone = a.chance < GONE_P ? `condition gone: ${why}` : '';
      }
    } else {
      // A delivery forms a transferred cell only when it observed something about R (§5
      // invariants): not a false alarm, which says nothing about R either way.
      if (!c.formed && (!informative(it.d) || falseAlarm(it.d) || !transfer(c, it, it.d.unit))) {
        // A false alarm in a cell that has no state of its own (a transferred validate) is still
        // what decide() must see to pause validation here: kept, with no cell.
        if (falseAlarm(it.d) && it.d.o.attemptId) {
          const { attemptId } = it.d.o;
          const dup = loose.some((e) => e.eventId === attemptId && e.cellKey === c.cell);
          if (!dup) {
            loose.push({
              objectId: l.id,
              cellKey: c.cell,
              dimension: 'probe_false_alarm',
              eventId: attemptId,
              unitId: it.d.unit,
              runtime: c.runtime,
              lts: it.lts,
            });
          }
        }
        continue;
      }
      deliver(c, it, sig);
    }
    settle(c, it, sig);
  }

  const out: LessonOut = { cells: [], evidence: [...loose], changes };
  for (const c of [...cells.values()].sort((x, y) => cmp(x.cell, y.cell))) {
    if (!c.stored) continue;
    const s = stats(c);
    out.cells.push({
      lessonId: l.id,
      workspace: c.workspace,
      runtime: c.runtime,
      state: c.state,
      level: c.level,
      at: c.at,
      approved: lv.approved ? 1 : 0,
      ...s.full,
      heldoutA: s.held.a,
      heldoutB: s.held.b,
      heldoutC: s.held.c,
      heldoutD: s.held.d,
      alpha: s.alpha,
      beta: s.beta,
      baseRateHits: s.baseHits,
      baseRateN: s.baseN,
      followedSuccess: c.fs,
      followedFailure: c.ff,
      ignoredSuccess: c.is,
      ignoredFailure: c.if,
      units: s.units,
      formedLts: c.formedLts,
      stateSinceLts: c.stateSince,
      lastEvidenceLts: c.lastEvidence,
      evidenceCutoffLts: lv.cutoff,
    });
    out.evidence.push(...c.evidence);
  }
  return out;
}

/** Stored state with the time-based transitions applied at read time (GRAPH_SCHEMA rule 3):
 * degraded for 30 days is retired. */
export function effectiveState(
  cell: { state: string; state_since_lts?: unknown; stateSinceLts?: unknown },
  now: string,
): State {
  const since = cell.stateSinceLts ?? cell.state_since_lts;
  if (cell.state === 'degraded' && typeof since === 'string') {
    if (ms(now) - ms(since) >= RETIRE_AFTER_MS) return 'retired';
  }
  return cell.state as State;
}
