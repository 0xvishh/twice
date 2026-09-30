// Scores and gates of the learning model (docs/LEARNING_MODEL.md §4-§6). Pure numbers: every
// threshold is a named constant here, and every formula is table-tested in test/learn/.

import type { CauseClass } from '../events.ts';

/** Held-out treated trials (a + b) before the contrastive test runs; also candidate -> shadow. */
export const HELD_OUT_MIN = 2;
export const LIFT_MIN = 0.3;
/** One-sided alpha 0.05, corrected for about 5 repeated looks. */
export const Z_MIN = 2.04;
export const VERIFIED_BELIEF = 0.75;
export const DEGRADED_BELIEF = 0.5;
/** Independent units: distinct (workspace, 30 min) units at least this far apart. */
export const INDEPENDENT_MS = 6 * 3600_000;
/** The formation set F: the first this many independent units (support only, never held out). */
export const FORMATION_UNITS = 2;
export const BASE_RATE_UNITS = 20;
export const PROACTIVE_BASE_RATE = 0.3;
export const PRE_ACTION_BASE_RATE = 0.9;
/** Record validate (§7): A failed with S on the first attempt in every one of at least this many
 * of the last BASE_RATE_UNITS sessions here that ran it. A prerequisite's condition is a state that
 * comes and goes (a service, a token, a license), so its record must rule out a common one:
 * Laplace P(fail) >= 0.85, and a 50% condition fails 5 first attempts in a row 3% of the time. */
export const RECORD_MIN = 5;
/** A variant's condition is the form of the call itself (a retired endpoint, a bare repo, a missing
 * flag): one observed first attempt suffices, and a deny whose A would have worked costs a turn,
 * never extra work, since A' does what A does. */
export const RECORD_MIN_VARIANT = 1;
/** An untreated retry counts only after this fraction of the median treated elapsed time. */
export const UNTREATED_ELAPSED = 0.5;
/** The ledger's own blind-retry rate replaces the default p̄ from this many trials. */
export const POOLED_MIN_TRIALS = 20;
export const NECESSITY_WINDOW = 5;
export const NECESSITY_MIN = 0.3;
export const DEGRADE_FOLLOWED_FAILURES = 2;
export const ESCALATE_IGNORED_FAILURES = 2;
export const REVALIDATE_RECOVERIES = 2;
/** A lesson that speaks up front revalidates when a run of untreated first attempts that all
 * succeeded had less than this chance under its base rate, and degrades below GONE_P (§6). */
export const ABSENT_P = 0.05;
export const GONE_P = 0.01;
export const COMPLIANCE_WINDOW = 5;
export const RETIRE_AFTER_MS = 30 * 86_400_000;
/** User-taught policies are capped at explain after this many followed failures. */
export const POLICY_CAP_FAILURES = 2;

/** Default blind-retry success rate by cause class, until the ledger has POOLED_MIN_TRIALS. */
export const PBAR: Record<CauseClass, number> = {
  'service-unavailable': 0.15,
  'stated-precondition': 0.05,
  'flag-or-syntax': 0.05,
  'missing-dependency': 0.05,
  // Deterministic like the three above: the same command in the same wrong place (a bare repo, a
  // 410 Gone endpoint) fails the same way every time.
  'wrong-location': 0.05,
  // A failed lint, type or hook check fails the same way until the code changes.
  'check-failed': 0.05,
  // A state conflict (409, already exists, still active) mostly holds, but an optimistic-lock
  // 409 can pass on a retry: service-unavailable's rate.
  conflict: 0.15,
  'stale-state': 0.4,
  // A missing or rejected credential stays missing until something provides it.
  auth: 0.05,
  unknown: 0.3,
  // Excluded from learning (§2); the unknown default is the conservative (high) one.
  'policy-denial': 0.3,
};

/** Belief priors (alpha0, beta0) by provenance. */
export const PRIOR = {
  observed: [1, 1],
  user: [4, 1],
  relayed: [0.5, 1],
} as const satisfies Record<string, readonly [number, number]>;

/** A cell's prior from a verified cell elsewhere: at most (3, 1), a mean of 0.75. */
export function transferredPrior(alphaSrc: number): [number, number] {
  return [1 + Math.min(2, Math.max(0, (alphaSrc - 1) / 2)), 1];
}

export interface Beta {
  mean: number;
  var: number;
}

export function beta(a: number, b: number): Beta {
  const n = a + b;
  return { mean: a / n, var: (a * b) / (n * n * (n + 1)) };
}

/** Treated/untreated x ok/fail_S counts (LEARNING_MODEL §4). */
export interface Table {
  a: number;
  b: number;
  c: number;
  d: number;
}

export interface Gate {
  pass: boolean;
  /** Why it failed; '' when it passed. */
  reason: string;
  pt: number;
  pu: number;
  lift: number;
  z: number;
  /** p_u came from the pooled prior (c + d < 2). */
  pooled: boolean;
}

/**
 * The held-out contrastive gate: held-out a + b >= 2, lift = p_t - p_u >= 0.3 and
 * z = lift / sqrt(v_t + v_u) >= 2.04. p_t ~ Beta(1 + a, 1 + b); p_u ~ Beta(1 + c, 1 + d), or with
 * fewer than 2 untreated trials Beta(1 + 2p̄ + c, 1 + 2(1 - p̄) + d) (the pooled prior plus what
 * little was seen).
 */
export function gate(t: Table, pbar: number): Gate {
  const pooled = t.c + t.d < 2;
  const bt = beta(1 + t.a, 1 + t.b);
  const bu = pooled ? beta(1 + 2 * pbar + t.c, 1 + 2 * (1 - pbar) + t.d) : beta(1 + t.c, 1 + t.d);
  const lift = bt.mean - bu.mean;
  const z = lift / Math.sqrt(bt.var + bu.var);
  let reason = '';
  if (t.a + t.b < HELD_OUT_MIN) reason = `held-out a+b ${t.a + t.b} < ${HELD_OUT_MIN}`;
  else if (lift < LIFT_MIN) reason = `lift ${lift.toFixed(3)} < ${LIFT_MIN}`;
  else if (z < Z_MIN) reason = `z ${z.toFixed(3)} < ${Z_MIN}`;
  return { pass: reason === '', reason, pt: bt.mean, pu: bu.mean, lift, z, pooled };
}

/** Mean of Beta(alpha, beta). */
export const belief = (alpha: number, b: number): number => alpha / (alpha + b);

/** Median of a non-empty list (mean of the middle two). */
export function median(xs: number[]): number {
  const s = [...xs].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}
