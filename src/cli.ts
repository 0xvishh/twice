#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { defaultRoot, findTranscripts, parseTranscript } from './adapters/claude-code.ts';
import { deriveIncremental, rebuild, type Stats, stats } from './knowledge/index.ts';
import { type Ledger, openLedger } from './ledger/index.ts';
import { renderJson, renderText } from './render.ts';
import { scan } from './scan.ts';

const HELP = `twice: find the mistakes your AI agents keep repeating

Usage: twice <command> [options]

Commands:
  scan                 report repeated failures and fixes (read-only, nothing is stored)
  ingest               backfill transcripts into the ledger ($TWICE_HOME/twice.db) and derive
  rebuild              drop everything derived and derive it again from the ledger
  stats                counts of events, sessions, episodes and incidents

Everything runs locally; nothing leaves your machine.

Options:
  --path <dir>         transcripts root for scan and ingest (default: ~/.claude/projects)
  --min-sessions <n>   sessions a pattern must appear in (default: 3)
  --top <n>            rows per section (default: 10)
  --share              mask quotes and names so the output can be posted
  --json               machine-readable output, including candidate lessons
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
} else if (values.help || !['scan', 'ingest', 'rebuild', 'stats'].includes(positionals[0] ?? '')) {
  console.log(HELP);
  if (!values.help && positionals.length) process.exitCode = 1;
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
