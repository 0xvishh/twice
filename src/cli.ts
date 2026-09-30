#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { defaultRoot, findTranscripts, parseTranscript } from './adapters/claude-code.ts';
import { installCommand } from './install.ts';
import { deriveIncremental, rebuild, type Stats, stats } from './knowledge/index.ts';
import { renderBench, runBench } from './lab/bench.ts';
import { runDemo } from './lab/demo.ts';
import { COMPLIANCE } from './lab/world.ts';
import { why } from './learn/index.ts';
import { type Ledger, openLedger } from './ledger/index.ts';
import { renderJson, renderText, renderWhy } from './render.ts';
import { renderReport, report } from './report.ts';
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
  install              add Twice's hooks to Claude Code (~/.claude/settings.json); needs pnpm build
  uninstall            remove Twice's hooks from Claude Code's settings
  report               real compliance: what agents did with what Twice told them

Everything runs locally; nothing leaves your machine.

Options:
  --path <dir>         transcripts root for scan and ingest (default: ~/.claude/projects)
  --min-sessions <n>   sessions a pattern must appear in (default: 3)
  --top <n>            rows per section (default: 10)
  --share              mask quotes and names so the output can be posted
  --json               machine-readable output (scan: including candidate lessons)
  --seeds <n|a,b,..>   bench: number of seeds, or a list (default: 20)
  --days <n>           bench: simulated days (default: 30)
  --compliance <c>     bench: equal | realistic (default: equal)
  --steer <p>          bench: override how often agents follow a deny (preset: 0.95)
  --settings <file>    install/uninstall: the Claude Code settings file to change
  --dry-run            install/uninstall: print what would change, write nothing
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
    steer: { type: 'string' },
    settings: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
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
  ![
    'scan',
    'ingest',
    'rebuild',
    'stats',
    'why',
    'bench',
    'demo',
    'install',
    'uninstall',
    'report',
  ].includes(positionals[0] ?? '')
) {
  console.log(HELP);
  if (!values.help && positionals.length) process.exitCode = 1;
} else if (positionals[0] === 'install' || positionals[0] === 'uninstall') {
  try {
    console.log(
      installCommand(positionals[0], {
        dryRun: values['dry-run'],
        ...(values.settings ? { settings: values.settings } : {}),
      }),
    );
  } catch (e) {
    fail((e as Error).message);
  }
} else if (positionals[0] === 'report') {
  const ledger = openLedger();
  try {
    deriveIncremental(ledger);
    const r = report(ledger.db);
    console.log(values.json ? JSON.stringify(r, null, 2) : renderReport(r));
  } finally {
    ledger.close();
  }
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
  const preset = compliance as 'equal' | 'realistic';
  const steer = values.steer === undefined ? undefined : Number(values.steer);
  if (steer !== undefined && !(steer >= 0 && steer <= 1)) fail('--steer must be in [0, 1]');
  const result = await runBench({
    arms: ['none', 'memory', 'twice'],
    seeds,
    days: int(values.days, 'days'),
    compliance: steer === undefined ? preset : { ...COMPLIANCE[preset], steer },
  });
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
