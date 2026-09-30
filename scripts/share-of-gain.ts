// Share of achievable gain (docs/BENCHMARK.md, "Phase 3"): (none - arm) / (none - oracle) per metric,
// next to the raw means and the ratio to the best baseline. Input: the JSON of scripts/informed-oracle.ts,
// optionally merged with a `bench --json` run on the same seeds (for the real systems' arms).
// Usage: node scripts/share-of-gain.ts oracle.json [bench.json]
import { readFileSync } from 'node:fs';

const [a, b] = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, 'utf8')));
const metrics = { ...(b?.metrics ?? {}), ...a.metrics };
const arms = Object.keys(metrics).filter((x) => x !== 'none' && x !== 'informed');
const baselines = arms.filter((x) => x !== 'twice');
const rows: [string, string, 'low' | 'high'][] = [
  ['repeatMistake', 'Repeat mistakes / opportunity', 'low'],
  ['retries', 'Retries / task', 'low'],
  ['toolCalls', 'Tool calls / task', 'low'],
  ['tokensPerSuccess', 'Tokens / successful task', 'low'],
  ['humans', 'Human interventions / task', 'low'],
  ['recall', 'Help delivered on recurrence', 'high'],
];
const mean = (arm: string, k: string) => Number(metrics[arm]?.[k]?.mean);
const f = (x: number) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(3));
console.log(
  `${a.world} (via ${a.via}), seeds ${a.seeds.join(',')}, ${a.days} days; oracle = reference, not a baseline`,
);
console.log(
  ['metric', 'none', 'oracle', ...arms.map((x) => `${x} (share)`), 'twice vs best baseline'].join(
    ' | ',
  ),
);
for (const [k, label, dir] of rows) {
  const none = mean('none', k);
  const or = mean('informed', k);
  const share = (x: number) => (none - x) / (none - or);
  const best = baselines
    .map((x) => mean(x, k))
    .filter(Number.isFinite)
    .reduce(
      (p, q) => (dir === 'low' ? Math.min(p, q) : Math.max(p, q)),
      dir === 'low' ? Infinity : -Infinity,
    );
  const t = mean('twice', k);
  const ratio = dir === 'low' ? best / t : t / best;
  console.log(
    [
      label,
      f(none),
      f(or),
      ...arms.map(
        (x) =>
          `${f(mean(x, k))} (${Number.isFinite(share(mean(x, k))) ? `${Math.round(share(mean(x, k)) * 100)}%` : '-'})`,
      ),
      `${ratio.toFixed(2)}x`,
    ].join(' | '),
  );
}
const lat = arms.map((x) => `${x} ${f(mean(x, 'latency'))}`).join(', ');
console.log(
  `Learning latency (sessions; none never helps): oracle ${f(mean('informed', 'latency'))}, ${lat}`,
);
