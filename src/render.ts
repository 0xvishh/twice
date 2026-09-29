import { styleText } from 'node:util';
import type { Why } from './learn/index.ts';
import type { ScanResult } from './mine.ts';
import { maskFix, maskSignature } from './text.ts';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const bold = (s: string) => (color ? styleText('bold', s) : s);
const dim = (s: string) => (color ? styleText('dim', s) : s);
const n = (x: number) => x.toLocaleString('en-US');
const k = (x: number) => new Intl.NumberFormat('en', { notation: 'compact' }).format(x);
const plural = (x: number, word: string) => `${n(x)} ${word}${x === 1 ? '' : 's'}`;
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : '0%');

export function renderText(r: ScanResult, opts: { share: boolean; top: number }): string {
  const t = r.totals;
  const sig = opts.share ? maskSignature : (s: string) => s;
  const fix = (f: { kind: string; fix: string }) => (opts.share ? maskFix(f.kind, f.fix) : f.fix);
  const out: string[] = [];
  const say = (s = '') => out.push(s);

  say(
    `${bold('twice scan')} · ${plural(t.sessions, 'session')} (${plural(t.subagentStreams, 'subagent transcript')}) · ${n(t.toolCalls)} tool calls · ${n(t.errors)} errors (${pct(t.errors, t.toolCalls)})`,
  );
  if (opts.share) say(dim('shareable view: quotes and names are masked. Check before posting.'));

  say();
  say(bold('REDISCOVERED FIXES') + dim('  your agent worked out the same fix again and again'));
  if (!r.rediscoveries.length) say(dim('  none yet'));
  r.rediscoveries.slice(0, opts.top).forEach((x, i) => {
    say(`  ${i + 1}. ${bold(plural(x.sessions, 'session'))}  ${sig(x.signature)}`);
    const also = x.alternatives.map((a) => `${fix(a)} (${a.sessions})`).join(', ');
    say(`     fix it found: ${fix(x)}${also ? dim(`   also: ${also}`) : ''}`);
    say(dim(`     ~${k(x.tokens)} tokens spent getting there (upper bound)`));
  });

  say();
  say(bold('SAID TWICE') + dim('  you corrected the same thing more than once'));
  if (!r.saidTwice.length) say(dim('  none yet'));
  r.saidTwice.slice(0, opts.top).forEach((x, i) => {
    const quote = opts.share ? `<${x.text.split(/\s+/).length} words>` : `"${x.text}"`;
    say(`  ${i + 1}. ${bold(`${x.occurrences}×`)} in ${plural(x.sessions, 'session')}  ${quote}`);
  });

  say();
  say(bold('REPEATED FAILURES'));
  if (!r.failures.length) say(dim('  none yet'));
  else say(dim('  sessions  times  recovered  tokens*  signature'));
  for (const f of r.failures.slice(0, opts.top)) {
    say(
      `  ${String(f.sessions).padStart(8)}  ${String(f.occurrences).padStart(5)}  ${pct(f.recovered, f.occurrences).padStart(9)}  ${k(f.tokens).padStart(7)}  ${sig(f.signature)}`,
    );
  }

  say();
  say(bold('WASTE'));
  say(`  ${n(t.blindRetries)} blind retries (re-ran the exact command that had just failed)`);
  say(
    `  ${n(t.interrupts)} interrupts · ${n(t.rejections)} rejected tool calls · ${n(t.corrections)} corrections`,
  );
  say(`  ~${k(t.failureTokens)} of ${k(t.tokens)} tokens* were spent inside failure episodes`);
  say(
    dim(
      '  * cost-weighted upper bound: cache reads at 10%; 1 response per unrecovered failure, up to 5 until a fix; useful work in those turns counts too',
    ),
  );

  say();
  say(
    `${bold(plural(r.lessons.length, 'candidate lesson'))} proposed from this. Nothing is enforced. Details: twice scan --json`,
  );
  return out.join('\n');
}

/** JSON for tools and `twice why`: full lessons, clipped evidence text. */
export function renderJson(r: ScanResult): string {
  return JSON.stringify(
    {
      totals: r.totals,
      lessons: r.lessons,
      rediscoveries: r.rediscoveries.map(({ episodes, ...x }) => ({
        ...x,
        eventIds: episodes.flatMap((e) => e.eventIds),
      })),
      saidTwice: r.saidTwice.map(({ corrections, ...x }) => ({
        ...x,
        examples: corrections.slice(0, 5).map((c) => c.text.slice(0, 300)),
      })),
      failures: r.failures,
    },
    null,
    2,
  );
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

export function renderWhy(w: Why): string {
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
