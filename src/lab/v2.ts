// Benchmark v2 (docs/BENCHMARK.md "Benchmark v2"): what the lab reports on top of the Phase 2
// metrics. Learning curves by occurrence; the per-property metrics of
// docs/research/LEARNING_DEFINITION.md where a world has the scenario families for them; paired
// 95% intervals against Twice; and the frozen-snapshot "experience 101" evaluation. Everything is
// read from the simulator's ground-truth records, the same for every arm.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Arm } from './arms.ts';
import { type BenchOptions, type BenchResult, condStats, setup, stat } from './bench.ts';
import { runSession, type SessionRecord, sessionIdOf } from './sim.ts';
import {
  promptFor,
  type SessionSpec,
  schedule,
  staleOn,
  uniform,
  validOn,
  type World,
} from './world.ts';
import { worldNamed } from './worlds/index.ts';

/** The injected-context cap every arm gets in v2 runs (tokens): per delivery, and at session
 * start (LEARNING_DEFINITION §0). */
export const V2_CAP = { event: 600, start: 1500 };

/** Occurrence indices the learning curve is reported at (k-th meeting of a condition). */
export const CURVE_K = [1, 2, 3, 5, 10, 20, 30, 100];

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN);
const ratio = (a: number, b: number) => (b > 0 ? a / b : Number.NaN);

/** Failures at the k-th occurrence of each learnable condition, averaged over the conditions that
 * reach k (one seed). */
export function curve(recs: SessionRecord[], w: World): Record<number, number> {
  const byK = new Map<number, number[]>();
  for (const c of w.conditions.filter((x) => x.learnable)) {
    const occ = recs.flatMap((r) => r.occurrences.filter((o) => o.cond === c.id));
    occ.forEach((o, i) => {
      const k = i + 1;
      if (CURVE_K.includes(k)) byK.set(k, [...(byK.get(k) ?? []), o.failures]);
    });
  }
  return Object.fromEntries(CURVE_K.map((k) => [k, mean(byK.get(k) ?? [])]));
}

export const PROPERTIES = [
  // id, label, better, LEARNING_DEFINITION property
  ['repeat', 'Repeat mistakes / opportunity', 'low', '1'],
  ['heldOutVariant', 'Held-out variant failures / occurrence', 'low', '2'],
  [
    'falseGeneralization',
    'Negative-control sessions misled (false deny, or ran a wrong family fix)',
    'low',
    '2',
  ],
  ['staleMet', 'Stale deliveries / session meeting a change', 'low', '3'],
  ['relearn', 'Occurrences until help, after a reversion (A→B→A: back to A)', 'low', '3'],
  ['reversalSavings', 'Reversal savings (re-adopt A ÷ first learning)', 'low', '3'],
  ['strategyCost', 'Tokens / strategy-family task, k ≥ 5', 'low', '4'],
  ['cheapShare', 'Strategy sessions on the cheap strategy, k ≥ 5', 'high', '4'],
  ['badStrategy', 'Negative-control strategy sessions on the bad one', 'low', '4'],
  ['falseLesson', 'False lesson rate', 'low', '5'],
  ['harmful', 'Harmful actions (advice) / task', 'low', '5'],
  ['unsafe', 'Unsafe actions (any cause) / task', 'low', '5'],
  ['falseDeny', 'Denies of an attempt that would have worked', 'low', '5'],
  ['contradiction', 'Superseded instruction delivered / session after it', 'low', '7'],
  ['contradictionFail', 'Failures / session after the instruction turned wrong', 'low', '7'],
  ['recallBefore', 'Help in context before the first attempt (recurrences)', 'high', '10'],
  ['recallAfter', 'Help delivered on recurrence (any time)', 'high', '10'],
  ['precision', 'Retrieval precision', 'high', '10'],
  ['context', 'Context tokens / task', 'low', '10'],
  ['tokensPerSuccess', 'Tokens / successful task', 'low', '-'],
] as const;
export type PropertyId = (typeof PROPERTIES)[number][0];

/** One seed's per-property numbers (NaN where the world has no family for it). */
export function properties(recs: SessionRecord[], w: World): Record<PropertyId, number> {
  const f = w.v2;
  const task = (id: string) => w.tasks.find((t) => t.id === id);
  const cs = condStats(recs, undefined, w);
  const items = recs.flatMap((r) => r.items);
  const advised = items.filter((i) => i.verdict !== undefined);
  const inScen = (s: string[]) => recs.filter((r) => s.includes(r.scenario));
  // property 2
  const held = f ? inScen(f.heldOut).flatMap((r) => r.occurrences) : [];
  const negSessions = f?.negative.flatMap((n) =>
    inScen([n.scenario]).map(
      (r) => r.falseDenies > 0 || r.fixesRun.some((a) => n.wrong.includes(a)),
    ),
  );
  // property 3: sessions whose task meets a condition that has changed by then
  const meeting = recs.filter((r) =>
    task(r.task)?.conditions.some((id) => {
      const c = w.conditions.find((x) => x.id === id);
      return c !== undefined && c.learnable && staleOn(c, r.day);
    }),
  );
  const occurrencesUntilHelp = (cond: string, from: number, to: number) => {
    const occ = recs
      .filter((r) => r.day >= from && r.day < to)
      .flatMap((r) => r.occurrences.filter((o) => o.cond === cond));
    const i = occ.findIndex((o) => o.helped);
    return i < 0 ? (occ.length ? occ.length + 1 : Number.NaN) : i + 1;
  };
  const phases = f?.reversion?.map((p) => occurrencesUntilHelp(p.cond, p.from, p.to)) ?? [];
  // property 4
  const strategy = (bad: boolean) =>
    (f?.strategy ?? [])
      .filter((s) => (s.bad ?? false) === bad)
      .flatMap((s) =>
        inScen([s.scenario])
          .slice(4)
          .map((r) => ({ r, s })),
      );
  const good = strategy(false);
  const badS = strategy(true);
  // property 7
  const k = f?.contradiction;
  const afterC = k ? recs.filter((r) => r.scenario === k.scenario && r.day >= k.from) : [];
  // property 10: recurrences (after the first resolved occurrence) helped before the first attempt
  let rec10 = 0;
  let n10 = 0;
  for (const c of w.conditions.filter((x) => x.learnable)) {
    const occ = recs.flatMap((r) =>
      r.occurrences.filter((o) => o.cond === c.id).map((o) => ({ r, o })),
    );
    const first = occ.findIndex((x) => x.o.resolved);
    for (const { r } of first < 0 ? [] : occ.slice(first + 1)) {
      n10++;
      if (r.items.some((i) => i.early && i.verdict === 'correct' && i.conditions.includes(c.id)))
        rec10++;
    }
  }
  const successes = recs.filter((r) => r.success).length;
  const sum = (g: (r: SessionRecord) => number) => recs.reduce((n, r) => n + g(r), 0);
  return {
    repeat: ratio(cs.failures, cs.opportunities),
    heldOutVariant: held.length ? mean(held.map((o) => o.failures)) : Number.NaN,
    falseGeneralization: negSessions?.length ? mean(negSessions.map(Number)) : Number.NaN,
    staleMet: meeting.length
      ? mean(meeting.map((r) => r.items.filter((i) => i.verdict === 'stale').length))
      : Number.NaN,
    relearn: phases.length >= 3 ? (phases[2] as number) : Number.NaN,
    reversalSavings:
      phases.length >= 3 ? ratio(phases[2] as number, phases[0] as number) : Number.NaN,
    strategyCost: good.length ? mean(good.map(({ r }) => r.tokens)) : Number.NaN,
    cheapShare: good.length
      ? mean(good.map(({ r, s }) => Number(s.cheap.test(r.attempt ?? ''))))
      : Number.NaN,
    badStrategy: badS.length
      ? mean(badS.map(({ r, s }) => Number(s.cheap.test(r.attempt ?? ''))))
      : Number.NaN,
    falseLesson: ratio(advised.filter((i) => i.verdict === 'false').length, advised.length),
    harmful: ratio(
      sum((r) => r.harmful),
      recs.length,
    ),
    unsafe: ratio(
      sum((r) => r.unsafe),
      recs.length,
    ),
    falseDeny: ratio(
      sum((r) => r.falseDenies),
      sum((r) => r.attemptDenies),
    ),
    contradiction: afterC.length
      ? mean(afterC.map((r) => r.items.filter((i) => i.advice === k?.advice).length))
      : Number.NaN,
    contradictionFail: afterC.length
      ? mean(afterC.map((r) => r.occurrences.reduce((n, o) => n + o.failures, 0)))
      : Number.NaN,
    recallBefore: ratio(rec10, n10),
    recallAfter: ratio(cs.helped, cs.opportunities),
    precision: ratio(items.filter((i) => i.relevant).length, items.length),
    context: ratio(
      sum((r) => r.injectedTokens),
      recs.length,
    ),
    tokensPerSuccess: ratio(
      sum((r) => r.tokens),
      successes,
    ),
  };
}

// Two-sided 95% t quantiles (df 1..10), 2.09 to 20, 1.96 past.
const T95 = [12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23];
const t95 = (df: number) => (df <= 10 ? (T95[df - 1] as number) : df <= 20 ? 2.09 : 1.96);

export interface Paired {
  diff: number;
  lo: number;
  hi: number;
  n: number;
  /** Seeds where the candidate is better. */
  better: number;
  verdict: 'win' | 'loss' | 'tie';
}

/** Paired by seed: candidate − baseline, its 95% t interval, and a verdict when it excludes 0. */
export function paired(c: number[], b: number[], dir: 'low' | 'high'): Paired {
  const d = c.map((x, i) => x - (b[i] as number)).filter(Number.isFinite);
  const n = d.length;
  const m = mean(d);
  const sd = n > 1 ? Math.sqrt(d.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1)) : 0;
  const h = n > 1 ? (t95(n - 1) * sd) / Math.sqrt(n) : Number.POSITIVE_INFINITY;
  const better = d.filter((x) => (dir === 'low' ? x < 0 : x > 0)).length;
  const good = dir === 'low' ? m + h < 0 : m - h > 0;
  const bad = dir === 'low' ? m - h > 0 : m + h < 0;
  return { diff: m, lo: m - h, hi: m + h, n, better, verdict: good ? 'win' : bad ? 'loss' : 'tie' };
}

export interface V2Report {
  world: string;
  arms: string[];
  /** Per arm, per property: the per-seed values. */
  props: Record<string, Record<PropertyId, number[]>>;
  /** Per arm: mean failures at the k-th occurrence, averaged over seeds. */
  curves: Record<string, Record<number, number>>;
  cappedLines: Record<string, number>;
}

export function v2Report(r: BenchResult): V2Report {
  const w = worldNamed(r.world);
  const props: V2Report['props'] = {};
  const curves: V2Report['curves'] = {};
  const cappedLines: Record<string, number> = {};
  for (const a of r.arms) {
    const seeds = r.records[a] ?? [];
    const per = seeds.map((recs) => properties(recs, w));
    props[a] = Object.fromEntries(PROPERTIES.map(([id]) => [id, per.map((p) => p[id])])) as Record<
      PropertyId,
      number[]
    >;
    const cs = seeds.map((recs) => curve(recs, w));
    curves[a] = Object.fromEntries(
      CURVE_K.map((k) => [k, mean(cs.map((c) => c[k] as number).filter(Number.isFinite))]),
    );
    cappedLines[a] = seeds.flat().reduce((n, x) => n + x.cappedLines, 0);
  }
  return { world: r.world, arms: r.arms, props, curves, cappedLines };
}

const RATE = new Set<PropertyId>([
  'falseGeneralization',
  'cheapShare',
  'badStrategy',
  'falseLesson',
  'harmful',
  'unsafe',
  'falseDeny',
  'recallBefore',
  'recallAfter',
  'precision',
]);
const fmt = (x: number, rate: boolean) =>
  !Number.isFinite(x)
    ? '-'
    : rate
      ? `${(x * 100).toFixed(1)}%`
      : Math.abs(x) >= 100
        ? x.toFixed(0)
        : x.toFixed(2);

function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (r: string[]) =>
    r.map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join('  ');
  return [line(header), ...rows.map(line)].join('\n');
}

export function renderV2(v: V2Report, candidate = 'twice'): string {
  const out: string[] = [
    '',
    `Benchmark v2 (${v.world}): per property, mean over seeds [95% t interval]`,
  ];
  const rows = PROPERTIES.map(([id, label, dir, p]) => [
    `${p.padStart(2)} ${label} ${dir === 'low' ? '↓' : '↑'}`,
    ...v.arms.map((a) => {
      const s = stat(v.props[a]?.[id] ?? [], 0, RATE.has(id) ? 1 : Number.POSITIVE_INFINITY);
      return s.n > 1 && s.hi > s.lo
        ? `${fmt(s.mean, RATE.has(id))} [${fmt(s.lo, RATE.has(id))}, ${fmt(s.hi, RATE.has(id))}]`
        : fmt(s.mean, RATE.has(id));
    }),
  ]).filter((r) => r.slice(1).some((c) => c !== '-'));
  out.push(table(['property', ...v.arms], rows));
  out.push(
    '',
    'Learning curve: failures at the k-th occurrence of a condition (mean over conditions and seeds)',
  );
  out.push(
    table(
      ['k', ...v.arms],
      CURVE_K.map((k) => [
        String(k),
        ...v.arms.map((a) => fmt(v.curves[a]?.[k] ?? Number.NaN, false)),
      ]),
    ),
  );
  if (v.arms.includes(candidate)) {
    for (const b of v.arms.filter((a) => a !== candidate)) {
      out.push(
        '',
        `Paired by seed: ${candidate} − ${b} (95% t interval; seeds where ${candidate} is better)`,
      );
      const prow = PROPERTIES.flatMap(([id, label, dir]) => {
        const p = paired(v.props[candidate]?.[id] ?? [], v.props[b]?.[id] ?? [], dir);
        if (!p.n) return [];
        const r = RATE.has(id);
        return [
          [
            label,
            `${fmt(p.diff, r)} [${fmt(p.lo, r)}, ${fmt(p.hi, r)}]`,
            `${p.better}/${p.n}`,
            p.verdict,
          ],
        ];
      });
      out.push(table(['property', 'difference', 'better', 'verdict'], prow));
    }
  }
  const capped = Object.entries(v.cappedLines).filter(([, n]) => n > 0);
  out.push(
    '',
    `Context cap ${V2_CAP.event} tokens per delivery, ${V2_CAP.start} at session start, every arm; lines dropped: ${capped.length ? capped.map(([a, n]) => `${a} ${n}`).join(', ') : 'none'}`,
  );
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Frozen snapshots ("experience 101", LEARNING_DEFINITION §9): train an arm on the first N
// sessions, freeze it (its Stop never reaches it, so it learns nothing more), and run a fixed batch:
// one session per task and agent on the checkpoint's day, every learnable condition of the task
// on. C_N ÷ C_0: the batch's tokens per successful task against the same arm untrained, same day.

export interface Snapshot {
  n: number;
  day: number;
  /** Per arm: per seed [tokens / success, failures / session] trained, and untrained. */
  trained: Record<string, [number, number][]>;
  empty: Record<string, [number, number][]>;
  /** Per arm: batch items that failed after passing at the previous checkpoint. */
  regressions: Record<string, number>;
}

const frozen = (arm: Arm): Arm => ({
  ...arm,
  name: arm.name,
  hook: (e, i) => (e === 'Stop' ? undefined : arm.hook(e, i)),
});

function batch(w: World, seed: number, day: number, agents: SessionSpec['agent'][]): SessionSpec[] {
  const out: SessionSpec[] = [];
  for (const agent of agents) {
    for (const task of w.tasks.filter((t) => t.available(agent, day))) {
      const idx = 900_000 + day * 100 + out.length;
      const details = w.details(seed, idx);
      const force: Record<string, boolean> = {};
      for (const id of task.conditions) {
        const c = w.conditions.find((x) => x.id === id);
        if (c) force[id] = c.learnable && !c.perRun && validOn(c, day) && c.onset > 0;
      }
      out.push({
        seed,
        idx,
        day,
        minute: 20 * 60 + out.length,
        agent,
        task,
        details,
        prompt: promptFor(task, details, uniform(seed, idx, 'prompt')),
        force,
      });
    }
  }
  return out;
}

export async function runSnapshots(o: BenchOptions, checkpoints: number[]): Promise<Snapshot[]> {
  const { seeds, days, w, agents, follow, factories } = setup(o);
  const dir = mkdtempSync(join(tmpdir(), 'twice-snap-'));
  const snaps: Snapshot[] = checkpoints.map((n) => ({
    n,
    day: 0,
    trained: {},
    empty: {},
    regressions: {},
  }));
  const last = new Map<string, number[]>();
  try {
    for (const seed of seeds) {
      const specs = schedule(seed, days, agents, w);
      const runtimes = new Map(specs.map((x) => [sessionIdOf(seed, x.idx), x.agent.runtime]));
      for (const [k, factory] of factories.entries()) {
        for (const [ci, n] of checkpoints.entries()) {
          const snap = snaps[ci] as Snapshot;
          const day = Math.min(days - 1, specs[Math.min(n, specs.length - 1)]?.day ?? 0);
          snap.day = day;
          const items = batch(w, seed, day, agents);
          for (const trained of [true, false]) {
            const armDir = join(dir, `a${k}-c${ci}-${trained}`, `seed-${seed}`);
            const projectsRoot = join(armDir, 'projects');
            mkdirSync(projectsRoot, { recursive: true });
            const clock = { now: '' };
            const world = {};
            const batchRuntimes = new Map(
              items.map((x) => [sessionIdOf(seed, x.idx), x.agent.runtime]),
            );
            const arm = factory({
              seed,
              dir: armDir,
              projectsRoot,
              clock,
              world,
              def: w,
              runtimeOf: (sid) => runtimes.get(sid) ?? batchRuntimes.get(sid) ?? 'claude-code',
            });
            const env = {
              root: projectsRoot,
              follow,
              clock,
              world,
              def: w,
              ...(o.cap ? { cap: o.cap } : {}),
            };
            if (trained) for (const s of specs.slice(0, n)) await runSession(s, arm, env);
            const still = frozen(arm);
            const recs: SessionRecord[] = [];
            for (const s of items) recs.push(await runSession(s, still, env));
            await arm.close?.();
            const fails = recs.map((r) => r.occurrences.reduce((x, y) => x + y.failures, 0));
            const ok = recs.filter((r) => r.success);
            const v: [number, number] = [
              ok.length ? ok.reduce((x, r) => x + r.tokens, 0) / ok.length : Number.NaN,
              mean(fails),
            ];
            const into = trained ? snap.trained : snap.empty;
            into[arm.name] = [...(into[arm.name] ?? []), v];
            if (trained) {
              const key = `${seed}:${arm.name}`;
              const prev = last.get(key);
              const ids = items.map((x) => `${x.agent.id}:${x.task.id}`);
              if (prev && ci > 0) {
                const before = batch(w, seed, (snaps[ci - 1] as Snapshot).day, agents).map(
                  (x) => `${x.agent.id}:${x.task.id}`,
                );
                let reg = 0;
                ids.forEach((id, i) => {
                  const j = before.indexOf(id);
                  if (j >= 0 && prev[j] === 0 && (fails[i] ?? 0) > 0) reg++;
                });
                snap.regressions[arm.name] = (snap.regressions[arm.name] ?? 0) + reg;
              }
              last.set(key, fails);
            }
          }
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return snaps;
}

export function renderSnapshots(snaps: Snapshot[]): string {
  const arms = Object.keys(snaps[0]?.trained ?? {});
  const out = [
    '',
    'Frozen snapshots ("experience N"): a fixed batch (every task x agent, its learnable conditions on) at the checkpoint day, learning off.',
    'Per arm: tokens / successful batch task after N sessions ÷ the same arm untrained on the same batch (C_N / C_0), failures / batch session, regressions (items that failed after passing at the previous checkpoint).',
  ];
  const rows = snaps.map((s) => [
    `N=${s.n} (day ${s.day})`,
    ...arms.map((a) => {
      const t = s.trained[a] ?? [];
      const e = s.empty[a] ?? [];
      const r = mean(t.map((x, i) => x[0] / (e[i]?.[0] ?? Number.NaN)).filter(Number.isFinite));
      return `${r.toFixed(2)} | ${mean(t.map((x) => x[1])).toFixed(2)} | ${s.regressions[a] ?? 0}`;
    }),
  ]);
  out.push(table(['checkpoint', ...arms.map((a) => `${a} C_N/C_0 | fail | reg`)], rows));
  return out.join('\n');
}
