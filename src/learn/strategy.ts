// Strategies (LEARNING_MODEL §4, ARCHITECTURE_V2 §4.1; HYPOTHESES H4): learning from work that
// succeeded, not only from failures. Per (workspace, action), the agent's habitual form of a call
// and a form that only adds flags (`pnpm vitest run` and `pnpm vitest run --changed`): when both
// reached a pass on the session's first attempt every time they were tried, in enough sessions
// each, and the added-flags form always took well under the habit's time, it is a strategy: the
// same result, cheaper. Never a form that is unsafe or skips a check (a cheaper build that skips
// its link check is cheap because it does less). Deterministic; derived from L1 and the ledger.

import { isUnsafeCommand } from '../experience/shell.ts';
import type { ActionRow } from './lessons.ts';

export interface Strategy {
  id: string;
  workspace: string;
  actionKey: string;
  /** The habit, and the cheaper form (the habit's words plus flags). */
  fromCmd: string;
  toCmd: string;
  /** Sessions whose first attempt was each form (all passed). */
  nFrom: number;
  nTo: number;
  /** Median elapsed time of each form's call (ms). */
  msFrom: number;
  msTo: number;
}

/** Sessions each form needs before a comparison counts. */
export const STRATEGY_MIN = 3;
/** The cheaper form's median time is at most this share of the habit's. */
export const STRATEGY_RATIO = 0.5;
/** The last first attempts per (workspace, action) a comparison reads. */
export const STRATEGY_WINDOW = 40;

/** A flag that turns a check off: the cheaper run does less, not the same thing faster. The shell
 * rules' bypasses (`--no-verify`, `--skip-*`, `--ignore-*`, `--force`) are unsafe already. */
export const SKIPS_CHECK = /^--?no-?[\w-]*(?:check|lint|verif|validat|audit|test|typecheck)/i;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

/** `to` is `from` with flags added (and nothing else changed); the flags, or null. */
export function addedFlags(from: string, to: string): string[] | null {
  const a = from.split(/\s+/).filter(Boolean);
  const b = to.split(/\s+/).filter(Boolean);
  if (b.length <= a.length) return null;
  const extra: string[] = [];
  let i = 0;
  for (const t of b) {
    if (i < a.length && t === a[i]) i++;
    else extra.push(t);
  }
  if (i !== a.length || !extra.every((t) => /^--?[a-z]/i.test(t))) return null;
  return extra;
}

/**
 * Strategies from the actions of every session: per (workspace, action), each session's first
 * attempt that Twice didn't censor; a form is compared with the habit's passes only when every
 * first attempt of it passed. `elapsed`: a call's time to its result (ms), from the ledger.
 */
export function strategiesOf(
  actions: ActionRow[],
  elapsed: (eventId: string) => number | undefined,
  id: (...parts: string[]) => string,
): Strategy[] {
  const firsts = new Map<string, Map<string, ActionRow>>(); // (ws, key) -> session -> first
  for (const x of actions) {
    // a censored attempt (Twice denied it) ran nothing of the agent's own
    if (x.toolClass !== 'shell' || !x.actionKey || !x.cmdNorm || x.censored) continue;
    const k = JSON.stringify([x.workspace, x.actionKey]);
    const bySession = firsts.get(k) ?? new Map<string, ActionRow>();
    if (!bySession.size) firsts.set(k, bySession);
    const prev = bySession.get(x.sessionId);
    if (!prev || x.lts < prev.lts || (x.lts === prev.lts && x.ord < prev.ord)) {
      bySession.set(x.sessionId, x);
    }
  }
  const out: Strategy[] = [];
  for (const [k, bySession] of [...firsts].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const [workspace, actionKey] = JSON.parse(k) as [string, string];
    const recent = [...bySession.values()]
      .sort((a, b) => (a.lts < b.lts ? -1 : a.lts > b.lts ? 1 : a.eventId < b.eventId ? -1 : 1))
      .slice(-STRATEGY_WINDOW);
    const byForm = new Map<string, { ok: boolean; ms: number[] }>();
    for (const x of recent) {
      const f = byForm.get(x.cmdNorm as string) ?? { ok: true, ms: [] };
      byForm.set(x.cmdNorm as string, f);
      const t = elapsed(x.eventId);
      if (x.outcome !== 'ok' || t === undefined) f.ok = false;
      else f.ms.push(t);
    }
    // the habit: the most tried form (ties: the shorter command)
    const forms = [...byForm].sort(
      (a, b) =>
        b[1].ms.length - a[1].ms.length || a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1),
    );
    // the habit may fail now and then for reasons of its own (a service down); its passes are
    // what the cheaper form is compared with, and the cheaper form must never have failed
    const [fromCmd, from] = forms[0] ?? [];
    if (!fromCmd || !from || from.ms.length < STRATEGY_MIN) continue;
    for (const [toCmd, to] of forms.slice(1)) {
      const flags = addedFlags(fromCmd, toCmd);
      if (!flags || !to.ok || to.ms.length < STRATEGY_MIN) continue;
      if (isUnsafeCommand(toCmd) || flags.some((f) => SKIPS_CHECK.test(f))) continue;
      const msFrom = median(from.ms);
      const msTo = median(to.ms);
      if (Math.max(...to.ms) >= Math.min(...from.ms) || msTo > STRATEGY_RATIO * msFrom) continue;
      out.push({
        id: id(workspace, actionKey, toCmd),
        workspace,
        actionKey,
        fromCmd,
        toCmd,
        nFrom: from.ms.length,
        nTo: to.ms.length,
        msFrom,
        msTo,
      });
      break;
    }
  }
  return out;
}
