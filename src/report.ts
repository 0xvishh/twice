// `twice report`: real compliance from the user's own ledger (LEARNING_MODEL §7). The Learning Lab
// assumes how often agents follow each delivery; this measures it on real sessions, from the
// derived `interventions` table (live deliveries and what the agent did in the next 5 calls).

import type { DatabaseSync } from 'node:sqlite';
import { COMPLIANCE } from './lab/world.ts';

const COMPLIANCES = ['followed', 'ignored', 'pre_treated', 'unobserved', 'unactionable'] as const;
type Counts = Record<(typeof COMPLIANCES)[number] | 'pending', number>;

export interface Group {
  name: string;
  deliveries: number;
  counts: Counts;
  /** followed / (followed + ignored): only those two count (§7). */
  compliance: Rate;
  /** Outcome of A after a followed delivery. */
  afterFollowed: { success: number; failure: number; unknown: number };
}
export interface Rate {
  k: number;
  n: number;
  rate: number | null;
  /** Wilson 95% interval. */
  lo: number | null;
  hi: number | null;
}
export interface Report {
  groups: Group[];
  /** Pre-action denies (steer + validate): followed / (followed + ignored). */
  denyCompliance: Rate;
  /** The Learning Lab's assumed deny compliance (COMPLIANCE preset `steer`). */
  assumedDenyCompliance: number;
  /** Denies ignored after which A worked untreated / decided denies (followed + ignored). */
  falseDeny: Rate;
  cellsByState: Record<string, number>;
}

const GROUPS: { name: string; where: string }[] = [
  { name: 'post-failure hint', where: "at = 'post_failure'" },
  { name: 'validate deny', where: "level = 'validate'" },
  { name: 'steer', where: "level = 'steer'" },
  { name: 'rewrite', where: "level = 'rewrite'" },
  { name: 'up-front context', where: "at IN ('session_start', 'prompt') AND level = 'context'" },
];
const DENY = "level IN ('steer', 'validate') AND at = 'pre_action'";

export function wilson(k: number, n: number): Rate {
  if (!n) return { k, n, rate: null, lo: null, hi: null };
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const m = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { k, n, rate: p, lo: Math.max(0, c - m), hi: Math.min(1, c + m) };
}

/** Reads derived tables only: derive first (deriveIncremental) for an up-to-date report. */
export function report(db: DatabaseSync): Report {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  const rows = (where: string) =>
    has.get('interventions')
      ? db
          .prepare(`SELECT compliance, outcome FROM interventions WHERE mode = 'live' AND ${where}`)
          .all()
      : [];
  const groups = GROUPS.map(({ name, where }) => {
    const rs = rows(where);
    const counts = Object.fromEntries([...COMPLIANCES, 'pending'].map((c) => [c, 0])) as Counts;
    const afterFollowed = { success: 0, failure: 0, unknown: 0 };
    for (const r of rs) {
      const c = (COMPLIANCES as readonly string[]).includes(String(r.compliance))
        ? (r.compliance as keyof Counts)
        : 'pending';
      counts[c]++;
      if (c !== 'followed') continue;
      const o = r.outcome === 'success' || r.outcome === 'failure' ? r.outcome : 'unknown';
      afterFollowed[o]++;
    }
    const compliance = wilson(counts.followed, counts.followed + counts.ignored);
    return { name, deliveries: rs.length, counts, compliance, afterFollowed };
  });
  const denies = rows(DENY);
  const decided = denies.filter((r) => r.compliance === 'followed' || r.compliance === 'ignored');
  const followed = decided.filter((r) => r.compliance === 'followed').length;
  const falseDenies = decided.filter(
    (r) => r.compliance === 'ignored' && r.outcome === 'success',
  ).length;
  const cellsByState = has.get('lesson_cells')
    ? Object.fromEntries(
        db
          .prepare('SELECT state, count(*) AS n FROM lesson_cells GROUP BY state ORDER BY state')
          .all()
          .map((r) => [String(r.state), Number(r.n)]),
      )
    : {};
  return {
    groups,
    denyCompliance: wilson(followed, decided.length),
    assumedDenyCompliance: COMPLIANCE.equal.steer,
    falseDeny: wilson(falseDenies, decided.length),
    cellsByState,
  };
}

const pct = (x: number | null) => (x === null ? '-' : `${Math.round(x * 100)}%`);
const rate = (r: Rate) =>
  r.rate === null
    ? 'n/a (none decided yet)'
    : `${pct(r.rate)} of ${r.n} (95% CI ${pct(r.lo)}-${pct(r.hi)})`;
/** Honest wording: a rate over a handful of deliveries is an anecdote. */
const caveat = (n: number) =>
  n === 0 ? '' : n < 10 ? '  [n < 10: an anecdote, not a rate]' : n < 30 ? '  [n < 30: rough]' : '';

export function renderReport(r: Report): string {
  const out = [
    'Twice report: what agents did with what Twice told them (live deliveries only)',
    '',
  ];
  for (const g of r.groups) {
    const c = g.counts;
    out.push(`${g.name}: ${g.deliveries} ${g.deliveries === 1 ? 'delivery' : 'deliveries'}`);
    if (!g.deliveries) continue;
    out.push(
      `  followed ${c.followed}, ignored ${c.ignored}, pre_treated ${c.pre_treated}, unobserved ${c.unobserved}, unactionable ${c.unactionable}${c.pending ? `, not yet observed ${c.pending}` : ''}`,
      `  compliance (followed / followed+ignored): ${rate(g.compliance)}${caveat(g.compliance.n)}`,
    );
    if (c.followed) {
      const a = g.afterFollowed;
      out.push(
        `  after followed: A succeeded ${a.success}, failed ${a.failure}, unknown ${a.unknown}`,
      );
    }
  }
  out.push(
    '',
    `Deny compliance (steer + validate), measured: ${rate(r.denyCompliance)}${caveat(r.denyCompliance.n)}`,
    `  the Learning Lab assumes ${pct(r.assumedDenyCompliance)}${r.denyCompliance.hi !== null && r.denyCompliance.hi < r.assumedDenyCompliance ? ': the measured rate is below it; read the lab with a lower --steer' : ''}`,
    `False-deny rate (denied, then A worked without the fix): ${rate(r.falseDeny)}${caveat(r.falseDeny.n)}`,
    '',
    `Lesson cells by state: ${
      Object.entries(r.cellsByState)
        .map(([s, n]) => `${s} ${n}`)
        .join(', ') || 'none yet'
    }`,
  );
  return out.join('\n');
}
