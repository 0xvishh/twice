#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultRoot, findTranscripts, parseTranscript } from './adapters/claude-code.ts';
import { deriveIncremental, rebuild, type Stats, stats } from './knowledge/index.ts';
import { type ArmFactory, BUILTIN_ARMS } from './lab/arms.ts';
import { renderBench, runBench } from './lab/bench.ts';
import { runDemo } from './lab/demo.ts';
import {
  API,
  EXTERNAL_ARMS,
  EXTERNAL_FACTORIES,
  type ExternalArm,
  tapedClients,
} from './lab/external.ts';
import { why } from './learn/index.ts';
import { type Ledger, openLedger } from './ledger/index.ts';
import { renderJson, renderText, renderWhy } from './render.ts';
import { scan } from './scan.ts';

const HELP = `twice: find the mistakes your AI agents keep repeating

Usage: twice <command> [options]

Commands:
  scan                 report repeated failures and fixes (read-only, nothing is stored)
  ingest               backfill transcripts into the ledger ($TWICE_HOME/twice.db) and derive
  rebuild              drop everything derived and derive it again from the ledger
  stats                counts of events, sessions, episodes and incidents
  why <id>             the evidence behind a lesson, policy or fact: every number, its events
  bench                Learning Lab: no memory vs conventional memory vs Twice, same seeds
  demo                 a narrated, seeded Learning Lab run through the real pipeline (~1 s)

Everything runs locally; nothing leaves your machine, except \`bench --live\`, which sends the
lab's simulated sessions (no real data) to mem0 and Supermemory to record their answers.

Options:
  --path <dir>         transcripts root for scan and ingest (default: ~/.claude/projects)
  --min-sessions <n>   sessions a pattern must appear in (default: 3)
  --top <n>            rows per section (default: 10)
  --share              mask quotes and names so the output can be posted
  --json               machine-readable output (scan: including candidate lessons)
  --seeds <n|a,b,..>   bench: number of seeds, or a list (default: 20)
  --days <n>           bench: simulated days (default: 30)
  --compliance <c>     bench: equal | realistic (default: equal)
  --arms <a,b,..>      bench: none, memory, mem0, supermemory, oracle, twice
                       (default: none,memory,twice)
  --tapes <dir>        bench: recorded mem0/Supermemory answers (needed for those arms)
  --live               bench: record new tapes from the real APIs (MEM0_API_KEY,
                       SUPERMEMORY_API_KEY); without it, the tapes are replayed
  --tag <name>         bench --live: remote namespace tag (default: lab)
  -v, --version
  -h, --help`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    path: { type: 'string' },
    'min-sessions': { type: 'string', default: '3' },
    top: { type: 'string', default: '10' },
    share: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    seeds: { type: 'string', default: '20' },
    days: { type: 'string', default: '30' },
    compliance: { type: 'string', default: 'equal' },
    arms: { type: 'string', default: 'none,memory,twice' },
    tapes: { type: 'string' },
    live: { type: 'boolean', default: false },
    tag: { type: 'string', default: 'lab' },
    version: { type: 'boolean', short: 'v' },
    help: { type: 'boolean', short: 'h' },
  },
});

const fail = (msg: string): never => {
  console.error(`twice: ${msg}`);
  process.exit(1);
};
const int = (s: string, name: string) => {
  const x = Number(s);
  return Number.isInteger(x) && x > 0 ? x : fail(`--${name} must be a positive integer`);
};

if (values.version) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(pkg.version);
} else if (
  values.help ||
  !['scan', 'ingest', 'rebuild', 'stats', 'why', 'bench', 'demo'].includes(positionals[0] ?? '')
) {
  console.log(HELP);
  if (!values.help && positionals.length) process.exitCode = 1;
} else if (positionals[0] === 'demo') {
  console.log(await runDemo());
} else if (positionals[0] === 'bench') {
  const seeds = values.seeds.includes(',')
    ? values.seeds.split(',').map((x) => int(x.trim(), 'seeds'))
    : int(values.seeds, 'seeds');
  const compliance = values.compliance;
  if (compliance !== 'equal' && compliance !== 'realistic') {
    fail('--compliance must be equal or realistic');
  }
  const days = int(values.days, 'days');
  const names = values.arms.split(',').map((x) => x.trim());
  const external = names.filter((a): a is ExternalArm =>
    (EXTERNAL_ARMS as readonly string[]).includes(a),
  );
  for (const a of names) {
    if (!BUILTIN_ARMS[a] && !external.includes(a as ExternalArm)) fail(`unknown arm ${a}`);
  }
  // A recording's settings are kept next to its tapes: a replay must run the same sessions.
  const run = { seeds, days, compliance, tag: values.tag };
  let tag = values.tag;
  if (external.length) {
    const dir = values.tapes ?? fail(`--tapes <dir> is needed for ${external.join(', ')}`);
    const meta = join(dir, 'run.json');
    if (values.live) {
      for (const a of external) {
        const env = API[a].env;
        if (!process.env[env]) fail(`recording ${a} needs ${env} in the environment`);
        if (existsSync(join(dir, a)))
          fail(`${join(dir, a)} exists: record to a new --tapes directory`);
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(meta, `${JSON.stringify(run, null, 2)}\n`);
    } else {
      const rec = existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')) : undefined;
      if (!rec) fail(`no recording in ${dir}: record one with --live`);
      const { tag: t, ...want } = rec;
      const { tag: _, ...got } = run;
      if (JSON.stringify(want) !== JSON.stringify(got)) {
        fail(
          `${dir} was recorded with ${JSON.stringify(want)}; this run is ${JSON.stringify(got)}`,
        );
      }
      tag = t;
    }
  }
  const http = values.tapes
    ? tapedClients(values.tapes, values.live ? 'record' : 'replay')
    : undefined;
  const arms = names.map((a): string | ArmFactory =>
    http && external.includes(a as ExternalArm)
      ? EXTERNAL_FACTORIES[a as ExternalArm]({ tag, http })
      : a,
  );
  const result = await runBench({
    arms,
    seeds,
    days,
    compliance: compliance as 'equal' | 'realistic',
  });
  if (values.tapes && external.length) {
    // lines no fix or instruction in the world matches: review them by hand for paraphrases
    for (const a of external) {
      const counts = new Map<string, number>();
      for (const r of (result.records[a] ?? []).flat())
        for (const x of r.items) if (x.text) counts.set(x.text, (counts.get(x.text) ?? 0) + 1);
      const lines = [...counts].sort((x, y) => y[1] - x[1]).map(([t, n]) => `${n}\t${t}`);
      writeFileSync(join(values.tapes, `unrecognized-${a}.txt`), `${lines.join('\n')}\n`);
    }
  }
  const { records: _, ...summary } = result;
  console.log(values.json ? JSON.stringify(summary, null, 2) : renderBench(result));
} else if (positionals[0] === 'why') {
  const id = positionals[1] ?? fail('usage: twice why <id>');
  const ledger = openLedger();
  try {
    const w = why(ledger.db, id, new Date().toISOString());
    if (w.kind === 'unknown') fail(`no lesson, policy or fact with id ${id}`);
    console.log(values.json ? JSON.stringify(w, null, 2) : renderWhy(w));
  } finally {
    ledger.close();
  }
} else if (positionals[0] !== 'scan') {
  const ledger = openLedger();
  try {
    if (positionals[0] === 'ingest') {
      const root = values.path ?? defaultRoot();
      const { files, added } = await ingest(ledger, root).catch((e) =>
        (e as NodeJS.ErrnoException).code === 'ENOENT'
          ? fail(`no transcripts found at ${root}`)
          : Promise.reject(e),
      );
      const derived = deriveIncremental(ledger);
      console.log(
        `ingested ${added} new events from ${files} transcripts; re-derived ${derived} sessions`,
      );
    } else if (positionals[0] === 'rebuild') {
      console.log(`rebuilt ${rebuild(ledger)} sessions`);
    }
    console.log(renderStats(stats(ledger)));
  } finally {
    ledger.close();
  }
} else {
  const root = values.path ?? defaultRoot();
  try {
    const result = await scan({ root, minSessions: int(values['min-sessions'], 'min-sessions') });
    console.log(
      values.json
        ? renderJson(result)
        : renderText(result, { share: values.share, top: int(values.top, 'top') }),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') fail(`no transcripts found at ${root}`);
    throw e;
  }
}

/** Backfill: one transaction per transcript file; the ledger dedupes by canonical id. */
async function ingest(ledger: Ledger, root: string): Promise<{ files: number; added: number }> {
  const seen = new Set<string>();
  const files = await findTranscripts(root);
  const now = new Date().toISOString();
  let added = 0;
  // ponytail: re-reads every transcript on each run; skip unchanged files by size/mtime once slow.
  for (const file of files) {
    added += ledger.append(parseTranscript(file, await readFile(file, 'utf8'), seen).events, {
      now,
    });
  }
  return { files: files.length, added };
}

function renderStats(s: Stats): string {
  const list = (r: Record<string, number>) =>
    Object.entries(r)
      .map(([k, n]) => `${k} ${n}`)
      .join(', ') || 'none';
  return [
    `events ${s.events}, sessions ${s.sessions}, episodes ${s.episodes}, incidents ${s.incidents}`,
    `incidents by resolution: ${list(s.byResolution)}`,
    `incidents by safety: ${list(s.bySafety)}`,
  ].join('\n');
}
