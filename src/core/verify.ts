// V2 core, verification (docs/research/V2_CORE.md §5): every session that ran a playbook's steps
// is a trial of it, whether Twice delivered it or the agent got there alone (counterfactual
// replay over the ledger). State follows the trials and is reversible: a degraded playbook comes
// back with its next passing trial (A -> B -> A, LOSSES L1/L11). Trials of a recovery playbook
// count only in its regime when a sibling for the same error needs another fix.

import { type Attempt, median, type Playbook, sameFailure } from './compile.ts';

export type PbState = 'candidate' | 'verified' | 'degraded';

export interface Trial {
  session: string;
  lts: string;
  ok: boolean;
  /** Twice delivered this playbook before the goal (live). */
  treated: boolean;
}

export interface Verdict {
  playbook: Playbook;
  state: PbState;
  trials: Trial[];
  /** Calls and time to the goal when followed (treated trials; else the supporting episodes). */
  calls: number;
  ms: number;
  /** The mean of the same in this workspace's untreated passes of the goal (what the playbook
   * replaces): the expected work, so a failure that costs five calls in a fifth of sessions counts.
   * Time: only the passes that went another way. */
  baseCalls: number;
  baseMs: number;
  /** Independent passing sessions. */
  support: number;
  /** Calls the sessions that found it spent beyond its steps (mean): what following it skips. */
  deadEnds: number;
}

/** Two followed failures in a row, with no pass since: the playbook stops speaking. */
export const DEGRADE_FAILS = 2;
/** Passing sessions before a playbook may act before the call (short-circuit, deny). */
export const VERIFIED_SUPPORT = 2;

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const sameNums = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export function verify(playbooks: Playbook[], attempts: Attempt[]): Verdict[] {
  // siblings: recovery playbooks for the same error that need different steps
  const bySig = new Map<string, Playbook[]>();
  for (const p of playbooks) {
    if (p.trigger !== 'recover') continue;
    const k = JSON.stringify([p.workspace, p.goal, p.sig]);
    bySig.set(k, [...(bySig.get(k) ?? []), p]);
  }
  return playbooks.map((p) => {
    const regimed = (bySig.get(JSON.stringify([p.workspace, p.goal, p.sig])) ?? []).length > 1;
    const mine = attempts.filter(
      (a) =>
        a.workspace === p.workspace &&
        a.goal === p.goal &&
        (p.trigger === 'start' ||
          (sameFailure(a.sig, p.sig) && (!regimed || sameNums(a.nums, p.nums)))),
    );
    // minimality (V2_CORE §7.1): where another playbook of this goal adds steps to this one, a
    // session is evidence for the shorter one only if it skipped those steps and still passed;
    // one that ran them proves nothing about whether they can be left out
    const keys = new Set(p.steps.map((s) => s.key));
    const extras = new Set<string>();
    for (const q of playbooks) {
      if (q === p || q.workspace !== p.workspace || q.goal !== p.goal || q.trigger !== p.trigger) {
        continue;
      }
      const qk = q.steps.map((s) => s.key);
      if (qk.length > keys.size && [...keys].every((k) => qk.includes(k))) {
        for (const k of qk) if (!keys.has(k)) extras.add(k);
      }
    }
    // completeness: a pass whose own slice needed a step this playbook lacks (the stub it
    // started another way) is evidence for that way, not for this one
    const followed = (a: Attempt) =>
      p.steps.every((s) => a.ran.has(s.key)) &&
      ![...extras].some((k) => a.ran.has(k)) &&
      (p.trigger === 'recover' || !a.slice || a.slice.every((k) => keys.has(k)));
    const trials = mine
      .filter(followed)
      .map((a) => ({
        session: a.session,
        lts: a.lts,
        ok: a.ok,
        treated: a.delivered.includes(p.id),
      }))
      .sort((a, b) => (a.lts < b.lts ? -1 : a.lts > b.lts ? 1 : 0));
    let tail = 0;
    for (let i = trials.length - 1; i >= 0 && !(trials[i] as Trial).ok; i--) tail++;
    const okSessions = new Set(trials.filter((t) => t.ok).map((t) => t.session));
    const fails = trials.filter((t) => !t.ok).length;
    const state: PbState =
      tail >= DEGRADE_FAILS
        ? 'degraded'
        : okSessions.size >= VERIFIED_SUPPORT && fails * 4 <= okSessions.size
          ? 'verified'
          : 'candidate';
    // what agents spent reaching this goal the same way (trigger, error) when nothing was said,
    // over every playbook's episodes; time only over the other ways' clean passes (a strategy is
    // the same result, cheaper: LOSSES T3)
    const peers = playbooks.filter(
      (q) =>
        q.workspace === p.workspace &&
        q.goal === p.goal &&
        q.trigger === p.trigger &&
        (p.trigger === 'start' || sameFailure(q.sig, p.sig)),
    );
    // untreated: nothing about this goal was said (any of its playbooks, either trigger)
    const about = new Set(
      playbooks.filter((q) => q.workspace === p.workspace && q.goal === p.goal).map((q) => q.id),
    );
    const untreated = (q: Playbook) =>
      q.episodes.filter((e) => !e.delivered.some((d) => about.has(d)));
    // once Twice speaks about a goal in every session nothing untreated is left (holdouts are
    // per playbook): then every episode of it, so speaking never erases its own baseline
    const pool = peers.flatMap(untreated);
    const baseCalls = mean(
      (pool.length ? pool : peers.flatMap((q) => q.episodes)).map((e) => e.calls),
    );
    const baseMs = mean(
      peers
        .filter((q) => q !== p)
        .flatMap(untreated)
        .filter((e) => e.waste === 0)
        .map((e) => e.ms),
    );
    const treated = p.episodes.filter((e) => e.delivered.includes(p.id));
    const own = treated.length ? treated : p.episodes;
    return {
      playbook: p,
      state,
      trials,
      calls: treated.length ? mean(own.map((e) => e.calls)) : p.steps.length,
      ms: median(own.map((e) => e.ms)),
      baseCalls,
      baseMs,
      support: okSessions.size,
      deadEnds: mean(p.episodes.map((e) => e.waste)),
    };
  });
}

/** It saves work: it skips dead ends and takes fewer calls than agents take alone, or as few
 * calls in under half their time. A playbook that is just what agents already do says nothing
 * (LOSSES L14: context displacing a good default). */
export const saves = (v: Verdict): boolean =>
  (v.deadEnds > 0 && v.baseCalls > v.calls) ||
  (v.calls <= v.baseCalls && v.baseMs > 0 && v.ms <= v.baseMs / 2);
