import { styleText } from 'node:util';
import type { ScanResult } from './mine.ts';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const bold = (s: string) => (color ? styleText('bold', s) : s);
const dim = (s: string) => (color ? styleText('dim', s) : s);
const n = (x: number) => x.toLocaleString('en-US');
const k = (x: number) => new Intl.NumberFormat('en', { notation: 'compact' }).format(x);
const plural = (x: number, word: string) => `${n(x)} ${word}${x === 1 ? '' : 's'}`;
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : '0%');

/** Share mode: mask quoted text and anything that looks like a file, repo or package name. */
const mask = (s: string) =>
  s.replace(/(['"`]).*?\1/g, '<q>').replace(/[\w-]*[./][\w./-]*[\w-]/g, '<name>');

export function renderText(r: ScanResult, opts: { share: boolean; top: number }): string {
  const t = r.totals;
  const m = opts.share ? mask : (s: string) => s;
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
    say(`  ${i + 1}. ${bold(plural(x.sessions, 'session'))}  ${m(x.signature)}`);
    const also = x.alternatives.map((a) => `${m(a.fix)} (${a.sessions})`).join(', ');
    say(`     fix it found: ${m(x.fix)}${also ? dim(`   also: ${also}`) : ''}`);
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
      `  ${String(f.sessions).padStart(8)}  ${String(f.occurrences).padStart(5)}  ${pct(f.recovered, f.occurrences).padStart(9)}  ${k(f.tokens).padStart(7)}  ${m(f.signature)}`,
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
