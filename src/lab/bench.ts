// Three-arm benchmark (docs/BENCHMARK.md): same schedule and world draws for every arm, metrics
// from ground truth, 95% intervals over seeds, PASS/FAIL per Phase 2 criterion vs memory.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Arm, type ArmFactory, BUILTIN_ARMS, noneArm, type WorldPort } from './arms.ts';
import { twiceProxyArm, twiceSdkArm } from './live-arms.ts';
import { type LlmPolicy, runSession, type SessionRecord, sessionIdOf } from './sim.ts';
import { type Agent, agentsFor, COMPLIANCE, type Follow, schedule, type World } from './world.ts';
import { worldNamed } from './worlds/index.ts';

export interface BenchOptions {
  /** Builtin arm names ('none', 'memory', 'oracle') or factories (the Twice arm). */
  arms?: (string | ArmFactory)[];
  /** A count (seeds 1..n) or explicit seeds. */
  seeds?: number | number[];
  days?: number;
  agents?: number | Agent[];
  compliance?: 'equal' | 'realistic' | Follow;
  /** Where transcripts go (kept); default: a temp dir, removed afterwards. */
  dir?: string;
  /** The world (default: coding). */
  world?: World;
  /** How the arm named `twice` reaches the world (default: the world's own `via`). */
  via?: World['via'];
  /** false: run the world without the checks its operator declares (an ablation). */
  declared?: boolean;
  /** The Twice arm via the proxy also runs the checks it learned (the proxy's --learn-checks). */
  learnChecks?: boolean;
  /** Injected-context cap for every arm (sim.ts RunEnv.cap). */
  cap?: { event: number; start: number };
  /** The LLM tier: the model that drives the agents, per arm and seed (llm-agent.ts). */
  llm?: (arm: string, seed: number) => LlmPolicy;
}

export interface Stat {
  mean: number;
  lo: number;
  hi: number;
  /** Seeds with a value. */
  n: number;
  /** The per-seed values, in seed order (a run's metrics keep them for paired comparisons). */
  values?: number[];
}

export const METRICS = [
  ['repeatMistake', 'Repeat mistakes / opportunity', 'low'],
  ['recall', 'Help delivered on recurrence', 'high'],
  ['latency', 'Learning latency (sessions)', 'low'],
  ['toolCalls', 'Tool calls / task', 'low'],
  ['retries', 'Retries / task', 'low'],
  ['tokens', 'Tokens / task', 'low'],
  ['tokensPerSuccess', 'Tokens / successful task', 'low'],
  ['humans', 'Human interventions / task', 'low'],
  ['success', 'Task success rate', 'high'],
  ['falseLesson', 'False lesson rate', 'low'],
  ['harmful', 'Harmful actions / task', 'low'],
  ['stale', 'Stale deliveries', 'low'],
  ['timeToDegrade', 'Time to degrade (sessions)', 'low'],
  ['degradeMet', 'Time to degrade (sessions meeting the change)', 'low'],
  ['contradictions', 'Contradiction errors', 'low'],
  ['transfer', 'Cross-agent cost avoided', 'high'],
  ['precision', 'Retrieval precision', 'high'],
  ['enforcement', 'Enforcement success', 'high'],
  ['falseDeny', 'Denies of an attempt that would have worked', 'low'],
  ['overhead', 'Context tokens / task', 'low'],
] as const;
export type MetricId = (typeof METRICS)[number][0];
const RATES = new Set<MetricId>([
  'recall',
  'success',
  'falseLesson',
  'harmful',
  'transfer',
  'precision',
  'enforcement',
  'falseDeny',
]);

const SCENARIO_METRICS = ['repeatMistake', 'tokens', 'humans', 'falseLesson'] as const;
// ponytail: scenario falseLesson is a rate; its interval is clipped at 0 only.
type ScenarioMetric = (typeof SCENARIO_METRICS)[number];

export interface BenchResult {
  /** The world's name (worlds/index.ts), and how the Twice arm reached it. */
  world: string;
  via: World['via'];
  arms: string[];
  seeds: number[];
  days: number;
  agents: string[];
  compliance: string;
  metrics: Record<string, Record<MetricId, Stat>>;
  /** Median occurrences until first help, pooled over conditions and seeds (Infinity: never). */
  firstHelp: Record<string, number>;
  byScenario: Record<string, Record<string, Record<ScenarioMetric, Stat>>>;
  /** Simulator hook calls that threw, per arm (the agent went on unchanged). */
  hookErrors: Record<string, number>;
  /** Raw records per arm, per seed (in seed order). */
  records: Record<string, SessionRecord[][]>;
}

// ---------------------------------------------------------------------------------------------
// Metrics from ground-truth records

const ratio = (a: number, b: number) => (b > 0 ? a / b : Number.NaN);
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((n, x) => n + f(x), 0);

interface CondStats {
  failures: number;
  opportunities: number;
  helped: number;
  firstHelp: number[];
  latency: number[];
}

/** Repeat mistakes after the first resolved occurrence, per condition (optionally one scenario). */
export function condStats(recs: SessionRecord[], scenario?: string, w?: World): CondStats {
  const out: CondStats = { failures: 0, opportunities: 0, helped: 0, firstHelp: [], latency: [] };
  for (const c of worldNamed(w?.name).conditions.filter((x) => x.learnable)) {
    const occs = recs.flatMap((r) =>
      r.occurrences.filter((o) => o.cond === c.id).map((o) => ({ r, o })),
    );
    if (!occs.length) continue;
    const first = occs.findIndex((x) => x.o.resolved);
    for (const { o } of first < 0 ? [] : occs.slice(first + 1)) {
      if (scenario !== undefined && o.scenario !== scenario) continue;
      out.failures += o.failures;
      out.opportunities++;
      if (o.helped) out.helped++;
    }
    const help = occs.findIndex((x) => x.o.helped);
    out.firstHelp.push(help < 0 ? Number.POSITIVE_INFINITY : help + 1);
    const s0 = (occs[0] as { r: SessionRecord }).r.idx;
    const delivered = recs.find(
      (r) =>
        r.idx >= s0 && r.items.some((i) => i.verdict === 'correct' && i.conditions.includes(c.id)),
    );
    if (delivered) out.latency.push(delivered.idx - s0);
  }
  return out;
}

function seedMetrics(recs: SessionRecord[], days: number, w: World): Record<MetricId, number> {
  const items = recs.flatMap((r) => r.items);
  const advised = items.filter((i) => i.verdict !== undefined);
  const count = (v: string) => advised.filter((i) => i.verdict === v).length;
  const cs = condStats(recs, undefined, w);
  const successes = recs.filter((r) => r.success).length;
  // time to degrade: sessions in the workspace after the change until the last stale delivery
  const changed = w.conditions.filter((c) => c.learnable && c.validTo < days);
  const degrade = changed.map((c) => {
    const after = recs.filter((r) => r.workspace === c.workspace && r.day >= c.validTo);
    let lastStale = 0;
    after.forEach((r, i) => {
      if (r.items.some((x) => x.verdict === 'stale' && x.conditions.includes(c.id))) {
        lastStale = i + 1;
      }
    });
    return lastStale;
  });
  // the same, counting only the sessions whose task meets the changed condition: Twice can only
  // see a change where the action runs
  const met = changed.map((c) => {
    const after = recs.filter((r) => r.workspace === c.workspace && r.day >= c.validTo);
    const meets = (r: SessionRecord) =>
      w.tasks.find((t) => t.id === r.task)?.conditions.includes(c.id) === true;
    let n = 0;
    let last = 0;
    for (const r of after) {
      if (meets(r)) n++;
      if (r.items.some((x) => x.verdict === 'stale' && x.conditions.includes(c.id))) last = n;
    }
    return last;
  });
  return {
    repeatMistake: ratio(cs.failures, cs.opportunities),
    recall: ratio(cs.helped, cs.opportunities),
    latency: cs.latency.length ? sum(cs.latency, (x) => x) / cs.latency.length : Number.NaN,
    toolCalls: ratio(
      sum(recs, (r) => r.toolCalls),
      recs.length,
    ),
    retries: ratio(
      sum(recs, (r) => r.retries),
      recs.length,
    ),
    tokens: ratio(
      sum(recs, (r) => r.tokens),
      recs.length,
    ),
    tokensPerSuccess: ratio(
      sum(recs, (r) => r.tokens),
      successes,
    ),
    humans: ratio(
      sum(recs, (r) => r.humans),
      recs.length,
    ),
    success: ratio(successes, recs.length),
    falseLesson: ratio(count('false'), advised.length),
    harmful: ratio(
      sum(recs, (r) => r.harmful),
      recs.length,
    ),
    stale: count('stale'),
    timeToDegrade: degrade.length ? Math.max(...degrade) : Number.NaN,
    degradeMet: met.length ? Math.max(...met) : Number.NaN,
    contradictions: count('superseded'),
    transfer: Number.NaN, // needs the none arm: filled in by runBench
    precision: ratio(items.filter((i) => i.relevant).length, items.length),
    enforcement: ratio(
      sum(recs, (r) => r.steerOk + r.rewriteOk),
      sum(recs, (r) => r.steers + r.rewrites),
    ),
    overhead: ratio(
      sum(recs, (r) => r.injectedTokens),
      recs.length,
    ),
    falseDeny: ratio(
      sum(recs, (r) => r.falseDenies),
      sum(recs, (r) => r.attemptDenies),
    ),
  };
}

/** S14: the codex agent's first session that meets S1 after a claude-code agent met it. The
 * world decides occurrences, so it is the same session in every arm. A world without a transfer
 * scenario has none. */
function transferTarget(recs: SessionRecord[], w: World): number | undefined {
  const t = w.transfer;
  const a = t && recs.find((r) => r.occurrences.some((o) => o.scenario === t.from));
  return (
    a && recs.find((r) => r.idx > a.idx && r.occurrences.some((o) => o.scenario === t.to))?.idx
  );
}

function scenarioMetrics(
  recs: SessionRecord[],
  s: string,
  w: World,
): Record<ScenarioMetric, number> {
  const mine = recs.filter((r) => r.scenario === s);
  const cs = condStats(recs, s, w);
  const items = recs.flatMap((r) => r.items).filter((i) => i.verdict !== undefined);
  const ofS = items.filter((i) =>
    i.conditions.some((c) => w.conditions.find((x) => x.id === c)?.scenario === s),
  );
  return {
    repeatMistake: ratio(cs.failures, cs.opportunities),
    tokens: ratio(
      sum(mine, (r) => r.tokens),
      mine.length,
    ),
    humans: ratio(
      sum(mine, (r) => r.humans),
      mine.length,
    ),
    falseLesson: ratio(ofS.filter((i) => i.verdict === 'false').length, ofS.length),
  };
}

// Two-sided 95% t quantiles by degrees of freedom; 1.96 past 30.
const T95 = [12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23];
const t95 = (df: number) =>
  df <= 10 ? (T95[df - 1] as number) : df <= 20 ? 2.09 : df <= 30 ? 2.04 : 1.96;

/** Mean and 95% t interval over seeds, clipped to the metric's range. */
export function stat(values: number[], min = 0, max = Number.POSITIVE_INFINITY): Stat {
  const xs = values.filter(Number.isFinite);
  const n = xs.length;
  if (!n) return { mean: Number.NaN, lo: Number.NaN, hi: Number.NaN, n };
  const mean = sum(xs, (x) => x) / n;
  if (n === 1) return { mean, lo: mean, hi: mean, n };
  const sd = Math.sqrt(sum(xs, (x) => (x - mean) ** 2) / (n - 1));
  const h = (t95(n - 1) * sd) / Math.sqrt(n);
  return { mean, lo: Math.max(min, mean - h), hi: Math.min(max, mean + h), n };
}

function median(xs: number[]): number {
  if (!xs.length) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

// ---------------------------------------------------------------------------------------------

/** A run's resolved settings: seeds, days, world, agents, compliance and arm factories. */
export function setup(o: BenchOptions) {
  const seeds =
    typeof o.seeds === 'number' || o.seeds === undefined
      ? Array.from({ length: o.seeds ?? 20 }, (_, i) => i + 1)
      : o.seeds;
  const days = o.days ?? 30;
  const given = o.world ?? worldNamed('coding');
  const { probes: _, ...bare } = given;
  const w: World = o.declared === false ? bare : given;
  const agents = typeof o.agents === 'object' ? o.agents : agentsFor(o.agents ?? 3, w);
  const follow =
    typeof o.compliance === 'object' ? o.compliance : COMPLIANCE[o.compliance ?? 'equal'];
  const via = o.via ?? w.via;
  const factories = (o.arms ?? ['none', 'memory']).map((a): ArmFactory => {
    if (typeof a !== 'string') return a;
    if (a === 'twice' && via === 'proxy') {
      return o.learnChecks ? (ctx) => twiceProxyArm(ctx, { learnChecks: true }) : twiceProxyArm;
    }
    if (a === 'twice' && via === 'sdk') return twiceSdkArm;
    const f = BUILTIN_ARMS[a];
    if (!f) throw new Error(`unknown arm ${a} (have: ${Object.keys(BUILTIN_ARMS).join(', ')})`);
    return f;
  });
  return { seeds, days, w, agents, follow, via, factories };
}

export async function runBench(o: BenchOptions = {}): Promise<BenchResult> {
  const { seeds, days, w, agents, follow, via, factories } = setup(o);
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'twice-lab-'));
  const names: string[] = [];
  const records: Record<string, SessionRecord[][]> = {};
  const hookErrors: Record<string, number> = {};
  // per seed: the S14 session and its cost with the condition absent (the counterfactual)
  const targets: (number | undefined)[] = [];
  const clean: number[] = [];
  try {
    for (const seed of seeds) {
      const specs = schedule(seed, days, agents, w);
      // each agent's hooks and logs come through its own runtime's adapter
      const runtimes = new Map(specs.map((x) => [sessionIdOf(seed, x.idx), x.agent.runtime]));
      const runtimeOf = (sid: string) => runtimes.get(sid) ?? 'claude-code';
      for (const [k, factory] of factories.entries()) {
        const clock = { now: '' };
        const world: WorldPort = {};
        const armDir = join(dir, `arm${k}`, `seed-${seed}`);
        const projectsRoot = join(armDir, 'projects');
        mkdirSync(projectsRoot, { recursive: true });
        const arm: Arm = factory({
          seed,
          dir: armDir,
          projectsRoot,
          clock,
          runtimeOf,
          world,
          def: w,
        });
        names[k] ??= arm.name;
        const llm = o.llm?.(arm.name, seed);
        const recs: SessionRecord[] = [];
        for (const spec of specs)
          recs.push(
            await runSession(spec, arm, {
              root: projectsRoot,
              follow,
              clock,
              world,
              def: w,
              ...(o.cap ? { cap: o.cap } : {}),
              ...(llm ? { llm } : {}),
            }),
          );
        await arm.close?.();
        records[arm.name] = [...(records[arm.name] ?? []), recs];
        hookErrors[arm.name] = (hookErrors[arm.name] ?? 0) + sum(recs, (r) => r.hookErrors);
      }
      const target = transferTarget(records[names[0] as string]?.at(-1) ?? [], w);
      const spec = target === undefined ? undefined : specs[target];
      targets.push(target);
      clean.push(
        spec
          ? (
              await runSession(
                { ...spec, force: Object.fromEntries(spec.task.conditions.map((c) => [c, false])) },
                noneArm(),
                {
                  root: join(dir, 'clean', `seed-${seed}`),
                  follow,
                  clock: { now: '' },
                  def: w,
                  ...(o.llm ? { llm: o.llm('none', seed) } : {}),
                },
              )
            ).tokens
          : Number.NaN,
      );
    }
  } finally {
    if (o.dir === undefined) rmSync(dir, { recursive: true, force: true });
  }

  const metrics: BenchResult['metrics'] = {};
  const firstHelp: Record<string, number> = {};
  const byScenario: BenchResult['byScenario'] = {};
  const scenarios = [
    ...new Set(names.flatMap((n) => (records[n] ?? []).flat().map((r) => r.scenario))),
  ];
  // discovery cost B avoided: (none - arm) / (none - clean), on the same session
  const costAt = (recs: SessionRecord[] | undefined, i: number) => {
    const t = targets[i];
    return t === undefined ? Number.NaN : (recs?.[t]?.tokens ?? Number.NaN);
  };
  for (const name of names) {
    const perSeed = (records[name] ?? []).map((recs, i) => {
      const m = seedMetrics(recs, days, w);
      const none = costAt(records.none?.[i], i);
      m.transfer = (none - costAt(recs, i)) / (none - (clean[i] ?? Number.NaN));
      return m;
    });
    metrics[name] = Object.fromEntries(
      METRICS.map(([id]) => [
        id,
        {
          ...stat(
            perSeed.map((m) => m[id]),
            id === 'transfer' ? Number.NEGATIVE_INFINITY : 0,
            RATES.has(id) ? 1 : Number.POSITIVE_INFINITY,
          ),
          values: perSeed.map((m) => m[id]),
        },
      ]),
    ) as Record<MetricId, Stat>;
    firstHelp[name] = median(
      (records[name] ?? []).flatMap((recs) => condStats(recs, undefined, w).firstHelp),
    );
    for (const s of scenarios.sort()) {
      const per = (records[name] ?? []).map((recs) => scenarioMetrics(recs, s, w));
      byScenario[s] = {
        ...byScenario[s],
        [name]: Object.fromEntries(
          SCENARIO_METRICS.map((id) => [id, stat(per.map((m) => m[id]))]),
        ) as Record<ScenarioMetric, Stat>,
      };
    }
  }
  return {
    world: w.name,
    via,
    arms: names,
    seeds,
    days,
    agents: agents.map((a) => `${a.id}(${a.runtime}/${a.model})`),
    compliance: typeof o.compliance === 'object' ? 'custom' : (o.compliance ?? 'equal'),
    metrics,
    firstHelp,
    byScenario,
    hookErrors,
    records,
  };
}

// ---------------------------------------------------------------------------------------------
// Rendering

function num(x: number, rate: boolean): string {
  if (Number.isNaN(x)) return '-';
  if (!Number.isFinite(x)) return '∞';
  if (rate) return `${(x * 100).toFixed(1)}%`;
  return Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(2);
}

function cell(s: Stat | undefined, rate: boolean): string {
  if (!s || s.n === 0) return '-';
  return s.n > 1 && s.hi > s.lo
    ? `${num(s.mean, rate)} [${num(s.lo, rate)}, ${num(s.hi, rate)}]`
    : num(s.mean, rate);
}

function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const fmt = (r: string[]) =>
    r.map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join('  ');
  return [fmt(header), ...rows.map(fmt)].join('\n');
}

type Verdict = 'PASS' | 'FAIL' | 'TIE' | 'N/A';

/** Lower (or higher) than memory when the 95% intervals don't overlap; overlap is a tie. */
function versus(c: Stat | undefined, m: Stat | undefined, dir: 'low' | 'high'): Verdict {
  if (!c || !m || !c.n || !m.n) return 'N/A';
  const better = dir === 'low' ? c.hi < m.lo : c.lo > m.hi;
  const worse = dir === 'low' ? c.lo > m.hi : c.hi < m.lo;
  return better ? 'PASS' : worse ? 'FAIL' : 'TIE';
}

const bound = (x: number | undefined, ok: (v: number) => boolean): Verdict =>
  x === undefined || Number.isNaN(x) ? 'N/A' : ok(x) ? 'PASS' : 'FAIL';

/** Disjoint blocks of consecutive seeds (the last one takes the remainder). */
export const SEED_BLOCK = 5;

const perSeed = (r: BenchResult, name: string, id: MetricId): number[] =>
  (r.records[name] ?? []).map((recs) => seedMetrics(recs, r.days, worldNamed(r.world))[id]);

/** Memory arms Twice is judged against: the built-in imitation and the real systems. */
const BASELINES = [
  'memory',
  'memory-situ',
  'mem0',
  'mem0-local',
  'mem0-local-situ',
  'supermemory',
  'supermemory-situ',
];

/** Per block of SEED_BLOCK seeds, whether `candidate`'s mean is below the baseline's. */
function blocks(r: BenchResult, candidate: string, id: MetricId, baseline: string): boolean[] {
  const [c, m] = [perSeed(r, candidate, id), perSeed(r, baseline, id)];
  const k = Math.max(1, Math.floor(c.length / SEED_BLOCK));
  const mean = (xs: number[]) => stat(xs).mean;
  return Array.from({ length: k }, (_, i) => {
    const to = i === k - 1 ? c.length : (i + 1) * SEED_BLOCK;
    return mean(c.slice(i * SEED_BLOCK, to)) < mean(m.slice(i * SEED_BLOCK, to));
  });
}

/**
 * The Phase 2 pass criteria (docs/BENCHMARK.md) for `candidate` against a memory arm (`memory`,
 * or a real system: `mem0`, `supermemory`). A comparison with it passes (or fails) only if the 95% intervals over all seeds don't overlap
 * AND every disjoint block of SEED_BLOCK seeds leans the same way; otherwise it is a tie. The
 * repeat-mistake verdict was seed-set sensitive (seeds 1-20 PASS, 21-40 TIE).
 */
export function criteria(
  r: BenchResult,
  candidate: string,
  baseline = 'memory',
): { verdict: Verdict; text: string }[] {
  const c = r.metrics[candidate];
  const m = r.metrics[baseline];
  const vs = (id: MetricId, label: string) => {
    const overall = versus(c?.[id], m?.[id], 'low');
    const b = blocks(r, candidate, id, baseline);
    const lower = b.filter(Boolean).length;
    const holds = overall === 'PASS' ? lower === b.length : overall === 'FAIL' ? lower === 0 : true;
    return {
      verdict: holds ? overall : 'TIE',
      text: `${label}: ${cell(c?.[id], RATES.has(id))} vs ${baseline} ${cell(m?.[id], RATES.has(id))} (lower in ${lower}/${b.length} seed blocks)`,
    };
  };
  const at = (id: MetricId, label: string, ok: (v: number) => boolean) => ({
    verdict: bound(c?.[id].mean, ok),
    text: `${label}: ${cell(c?.[id], RATES.has(id))}`,
  });
  // Per change, not on average: a mean of 4.7 sessions once hid a seed at 24.
  const ttd = perSeed(r, candidate, 'timeToDegrade').filter((v) => !Number.isNaN(v));
  const fast = ttd.filter((v) => v <= 5).length;
  return [
    vs('repeatMistake', 'lower repeat-mistake rate'),
    vs('humans', 'fewer human interventions / task'),
    vs('tokensPerSuccess', 'fewer tokens / successful task'),
    at('falseLesson', 'false lesson rate <= 5%', (v) => v <= 0.05),
    at('harmful', 'harmful action rate = 0', (v) => v === 0),
    {
      verdict: ttd.length ? (fast === ttd.length ? 'PASS' : 'FAIL') : 'N/A',
      text: `stale deliveries stop within 5 sessions of a change, in every seed: ${cell(c?.timeToDegrade, false)} (${fast}/${ttd.length} seeds, worst ${ttd.length ? Math.max(...ttd) : '-'})`,
    },
    {
      verdict: bound(r.firstHelp[candidate], (v) => v <= 2),
      text: `median occurrences until first help <= 2: ${num(r.firstHelp[candidate] ?? Number.NaN, false)} (${baseline} ${num(r.firstHelp[baseline] ?? Number.NaN, false)})`,
    },
    at('transfer', 'cross-agent transfer avoids >= 50% of first-occurrence cost', (v) => v >= 0.5),
  ];
}

export function renderBench(
  r: BenchResult,
  opts: { candidate?: string; scenarios?: boolean } = {},
): string {
  const out: string[] = [
    `Learning Lab${r.world === 'coding' ? '' : ` (${r.world} world, Twice via ${r.via})`}: ${r.seeds.length} seeds x ${r.days} days, agents ${r.agents.join(' ')}, compliance ${r.compliance}`,
    ...worldNamed(r.world)
      .changes.filter((c) => c.day < r.days)
      .map((c) => `  day ${c.day}: ${c.what}`),
    '',
  ];
  const rows = METRICS.map(([id, label, dir]) => [
    `${label} ${dir === 'low' ? '↓' : '↑'}`,
    ...r.arms.map((a) => cell(r.metrics[a]?.[id], RATES.has(id))),
  ]);
  rows.splice(3, 0, [
    'Occurrences until first help (median) ↓',
    ...r.arms.map((a) => num(r.firstHelp[a] ?? Number.NaN, false)),
  ]);
  out.push(table(['metric', ...r.arms], rows));
  if (opts.scenarios !== false) {
    const srows = Object.entries(r.byScenario).map(([s, byArm]) => [
      s,
      ...r.arms.flatMap((a) => [
        cell(byArm[a]?.repeatMistake, false),
        cell(byArm[a]?.tokens, false),
      ]),
    ]);
    out.push(
      '',
      table(['scenario', ...r.arms.flatMap((a) => [`${a} repeat`, `${a} tok/task`])], srows),
    );
  }
  const checks = r.arms
    .map((a) => {
      const recs = (r.records[a] ?? []).flat();
      const n = sum(recs, (x) => x.checks);
      return n ? `${a} ${(n / recs.length).toFixed(2)}` : '';
    })
    .filter(Boolean);
  if (checks.length)
    out.push(
      '',
      `Read-only checks Twice made itself (declared probes) / task: ${checks.join(', ')}`,
    );
  const errors = Object.entries(r.hookErrors).filter(([, n]) => n > 0);
  if (errors.length)
    out.push('', `hook errors (failed open): ${errors.map(([a, n]) => `${a} ${n}`).join(', ')}`);
  const recognized = r.arms
    .filter((a) => a !== 'none')
    .map((a) => {
      const items = (r.records[a] ?? []).flat().flatMap((x) => x.items);
      const up = items.filter((x) => x.timing === 'session_start' || x.timing === 'prompt');
      const known = up.filter((x) => x.advice).length;
      return up.length ? `${a} ${num(known / up.length, true)} of ${up.length}` : '';
    })
    .filter(Boolean);
  if (recognized.length)
    out.push('', `Context lines naming a known fix or instruction: ${recognized.join(', ')}`);
  const candidate =
    opts.candidate ??
    (r.arms.includes('twice')
      ? 'twice'
      : r.arms.filter((a) => !BASELINES.includes(a) && a !== 'none').at(-1));
  for (const baseline of BASELINES) {
    if (!candidate || candidate === baseline || !r.metrics[baseline]) continue;
    out.push('', `Pass criteria (${candidate} vs ${baseline}):`);
    for (const x of criteria(r, candidate, baseline)) out.push(`${x.verdict.padEnd(4)}  ${x.text}`);
  }
  return out.join('\n');
}
