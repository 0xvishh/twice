#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { defaultRoot, findTranscripts, parseTranscript } from './adapters/claude-code.ts';
import { deriveIncremental, rebuild, type Stats, stats } from './knowledge/index.ts';
import { renderBench, runBench } from './lab/bench.ts';
import { type Why, why } from './learn/index.ts';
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
  why <id>             the evidence behind a lesson, policy or fact: every number, its events
  bench                Learning Lab: no memory vs conventional memory vs Twice, same seeds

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
  !['scan', 'ingest', 'rebuild', 'stats', 'why', 'bench'].includes(positionals[0] ?? '')
) {
  console.log(HELP);
  if (!values.help && positionals.length) process.exitCode = 1;
} else if (positionals[0] === 'bench') {
  const seeds = values.seeds.includes(',')
    ? values.seeds.split(',').map((x) => int(x.trim(), 'seeds'))
    : int(values.seeds, 'seeds');
  const compliance = values.compliance;
  if (compliance !== 'equal' && compliance !== 'realistic') {
    fail('--compliance must be equal or realistic');
  }
  const result = await runBench({
    arms: ['none', 'memory', 'twice'],
    seeds,
    days: int(values.days, 'days'),
    compliance: compliance as 'equal' | 'realistic',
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

// ---------------------------------------------------------------------------------------------
// `twice why`: the glass box. Every section of learn.why, compact; every number names its events.

function n2(x: number): string {
  return Number.isInteger(x) ? String(x) : x.toFixed(2);
}

function kv(r: Record<string, unknown>, keys: string[]): string {
  return keys
    .filter((k) => r[k] !== null && r[k] !== undefined && r[k] !== '')
    .map((k) => `${k} ${String(r[k])}`)
    .join(' · ');
}

function renderWhy(w: Why): string {
  const out: string[] = [];
  const MAX = 20;
  const section = (title: string, lines: string[]) => {
    const more = lines.length > MAX ? [`… ${lines.length - MAX} earlier (--json for all)`] : [];
    out.push(
      '',
      `${title}${lines.length ? '' : ': none'}`,
      ...[...more, ...lines.slice(-MAX)].map((l) => `  ${l}`),
    );
  };
  if (w.lesson) {
    const l = w.lesson;
    out.push(
      `lesson ${l.id} (${l.safety}${l.safety === 'unsafe' ? ': never delivered' : ''}, key_ver ${l.keyVer})`,
      `  ${l.text}`,
      `  when ${l.actionKey} fails with ${l.causeClass ?? 'unknown'}${l.causeDetail ? ` ${l.causeDetail}` : ''}; ${l.resolutionKind}: ${l.resolutionKey}`,
    );
    section(
      'cells (workspace · runtime)',
      w.cells.flatMap(({ cell: c, effective, heldOut: t, necessity, baseRate }) => [
        `${c.workspace} · ${c.runtime}: ${effective}${effective !== c.state ? ` (stored ${c.state})` : ''} · ${c.level}@${c.at}${c.approved ? ' · approved' : ''}`,
        `  held-out a/b/c/d ${t.a}/${t.b}/${t.c}/${t.d}: ${t.pass ? 'PASS' : `not yet (${t.reason})`} · lift ${n2(t.lift)} · z ${n2(t.z)} · p_t ${n2(t.pt)} · p_u ${n2(t.pu)}${t.pooled ? ' (pooled prior)' : ''}`,
        `  all trials a/b/c/d ${c.a}/${c.b}/${c.c}/${c.d} · belief ${n2(c.alpha / (c.alpha + c.beta))} (alpha ${n2(c.alpha)}, beta ${n2(c.beta)}) · necessity ${necessity === null ? '-' : n2(necessity)} · base rate ${baseRate === null ? '-' : `${n2(baseRate)} (${c.baseRateHits}/${c.baseRateN})`} · units ${c.units}`,
        `  delivered: followed ${c.followedSuccess} ok / ${c.followedFailure} failed · ignored ${c.ignoredSuccess} ok / ${c.ignoredFailure} failed`,
        `  ${kv(c as unknown as Record<string, unknown>, ['formedLts', 'stateSinceLts', 'lastEvidenceLts', 'evidenceCutoffLts'])}`,
      ]),
    );
    section(
      'incidents (fail -> R -> success; the first independent ones formed it)',
      w.incidents.map(
        (i) =>
          `${i.lts} ${i.failEventId} -> [${i.stepEventIds.join(', ')}] -> ${i.resolvedEventId ?? '-'} · unit ${i.unitId} · ${i.safety}`,
      ),
    );
  } else if (w.policy) {
    const p = w.policy;
    out.push(
      `policy ${p.id}: "${p.text}"`,
      `  ${kv(p as unknown as Record<string, unknown>, ['state', 'level', 'at', 'polarity', 'authority', 'verification', 'workspace', 'subjectKey', 'sourceEventId', 'stateSinceLts'])}`,
    );
  } else if (w.fact) {
    const f = w.fact;
    out.push(
      `fact ${f.id}: ${f.subjectText} = ${f.value}`,
      `  ${kv(f as unknown as Record<string, unknown>, ['state', 'kind', 'authority', 'workspace', 'sourceEventId', 'validFromLts', 'validToLts', 'supersededBy'])}`,
    );
  }
  section(
    'deliveries (at · level · mode -> what the agent did)',
    w.deliveries.map(
      (d) =>
        `${d.event_id}: ${d.at} · ${d.level} · ${d.mode}${d.probe ? ` · probe ${d.probe}` : ''} -> ${d.compliance ?? '-'}${d.outcome ? `, ${d.outcome}` : ''}`,
    ),
  );
  section(
    'evidence',
    w.evidence.map(
      (e) => `${e.lts} ${e.dimension} ${e.event_id}${e.unit_id ? ` · unit ${e.unit_id}` : ''}`,
    ),
  );
  section(
    'history',
    w.history.map(
      (x) =>
        `${x.lts} ${x.action} ${x.from_state ?? '-'} -> ${x.to_state ?? '-'}: ${x.reason} (${x.event_id})`,
    ),
  );
  section(
    'relations',
    w.relations.map((r) => `${r.src} ${r.type} ${r.dst} (${r.event_id})`),
  );
  section('would invalidate it', w.invalidation);
  return out.join('\n');
}
