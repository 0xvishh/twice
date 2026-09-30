// Exposure (LEARNING_MODEL §4, ARCHITECTURE_V2 §3.2): which calls of an action a lesson's condition
// catches, learned from the arguments of its first attempts here. One action key covers every call
// of a tool (`mcp:crm/refund`), but a condition may hold only for some of them (refunds over $500,
// scaling below 2 replicas). When one argument separates the first attempts that failed with S
// from those that passed, with no exception, the lesson's condition is that side of it: a call on
// it fails, a call on the other side doesn't. Deterministic; no extrapolation past what was seen.

/** A first attempt of A (a base-rate observation) and the arguments it was called with. */
export interface ArgObs {
  hit: boolean;
  args: Record<string, unknown>;
}

export interface Exposure {
  arg: string;
  /** `>=`/`<=`: a number at or past `value`; `=`: exactly `value` (a string). */
  op: '>=' | '<=' | '=';
  value: string;
  hits: number;
  misses: number;
}

/** Observations on each side before a separation counts (a first attempt each way is chance). */
export const EXPOSURE_MIN = 2;
/** The chance that some argument tried separates hits from misses this cleanly when it has
 * nothing to do with S (all orders equally likely), at most this. */
export const EXPOSURE_P = 0.01;

/** C(n, k), exactly enough for the small counts here. */
function choose(n: number, k: number): number {
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/**
 * The argument that separates hits from misses with no exception, or null. Numbers: every hit at
 * or past the nearest hit, every miss short of it (the rule is the observed hit side, not a guess
 * inside the gap). Strings: every hit has one value no miss has. Keys in order, numbers first.
 */
export function exposureOf(obs: ArgObs[]): Exposure | null {
  const hits = obs.filter((o) => o.hit);
  const misses = obs.filter((o) => !o.hit);
  if (hits.length < EXPOSURE_MIN || misses.length < EXPOSURE_MIN) return null;
  const keys = [...new Set(obs.flatMap((o) => Object.keys(o.args)))].sort();
  const shared = keys.filter((k) => obs.every((o) => o.args[k] !== undefined));
  // Under chance, a given argument puts all hits past all misses (either way) with probability
  // 2 / C(n, h), or all hits on one value no miss has with at most that; over every argument
  // tried, Bonferroni.
  const chance = (2 * shared.length) / choose(obs.length, hits.length);
  if (chance > EXPOSURE_P) return null;
  for (const k of shared) {
    const h = hits.map((o) => num(o.args[k]));
    const m = misses.map((o) => num(o.args[k]));
    if (h.some((x) => x === undefined) || m.some((x) => x === undefined)) continue;
    const hs = h as number[];
    const ms = m as number[];
    const n = { hits: hits.length, misses: misses.length };
    if (Math.max(...ms) < Math.min(...hs)) {
      return { arg: k, op: '>=', value: String(Math.min(...hs)), ...n };
    }
    if (Math.max(...hs) < Math.min(...ms)) {
      return { arg: k, op: '<=', value: String(Math.max(...hs)), ...n };
    }
  }
  for (const k of shared) {
    const h = new Set(hits.map((o) => o.args[k]));
    const [v] = [...h];
    if (h.size !== 1 || typeof v !== 'string') continue;
    if (misses.some((o) => o.args[k] === v)) continue;
    return { arg: k, op: '=', value: v, hits: hits.length, misses: misses.length };
  }
  return null;
}

/** The call's arguments fall on the exposure's hit side. */
export function exposed(x: Pick<Exposure, 'arg' | 'op' | 'value'>, args: Record<string, unknown>) {
  const v = args[x.arg];
  if (x.op === '=') return v === x.value;
  const n = num(v);
  if (n === undefined) return false;
  return x.op === '>=' ? n >= Number(x.value) : n <= Number(x.value);
}
