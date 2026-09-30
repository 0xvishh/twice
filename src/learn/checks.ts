// Learned checks (LEARNING_MODEL §7, learned checks): the check an operator would declare, found in
// the ledger instead. A read-only call the agents themselves made (by its name, as for a declared
// check: `crm/get_account_status`) answers with a field whose value, seen before any fix, told the
// sessions whose call then failed with S (`"license": "active"`) from those where it passed with no
// fix. Deterministic; the separation must be one chance explains at most 1% of the time
// (exposure's test). Used only where the operator opts in (the proxy then makes calls of its own).

import { type ArgObs, exposureOf } from './exposure.ts';
import type { ActionRow, Lesson } from './lessons.ts';

/** A tool that only reads, by its name (the rule declared checks use: src/proxy.ts READ_ONLY). */
export const READS =
  /(?:^|[_.-])(?:get|list|read|query|search|status|describe|find|check|health|show|view)(?:$|[_.-])/i;

export interface LearnedCheck {
  lessonId: string;
  workspace: string;
  /** The read-only tool, as its server names it (`get_account_status`). */
  tool: string;
  /** Its arguments: a value, or `{arg}`, the gated call's argument of that name. */
  args: Record<string, unknown>;
  /** The output field whose value marks the condition. */
  field: string;
  value: string;
  hits: number;
  misses: number;
}

/** Failures on the condition's side of a field that its error code names, before a check counts. */
export const NAMED_MIN = 3;

const words = (x: string) =>
  x
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);

/**
 * The field a structured error code names (`license_active`: the field `license`, the value
 * `active`; `account_suspended`: the value `suspended`), when every failure read it with one value
 * that no untreated pass had, in at least NAMED_MIN failures, and it is no constant (some read here
 * had another value). The code is the prior the permutation test otherwise has to supply: agents
 * read state mostly after a failure, so sessions that pass untreated seldom carry a read.
 */
function named(
  detail: string | null,
  list: (ArgObs & { args: Record<string, string> })[],
  reads: Record<string, string>[],
): { arg: string; op: '='; value: string; hits: number; misses: number } | null {
  const code = new Set(words(detail ?? ''));
  const hits = list.filter((o) => o.hit);
  const misses = list.filter((o) => !o.hit);
  if (!code.size || hits.length < NAMED_MIN) return null;
  const fields = [...new Set(hits.flatMap((o) => Object.keys(o.args)))].sort();
  for (const f of fields) {
    const values = new Set(hits.map((o) => o.args[f]));
    const [v] = [...values];
    if (values.size !== 1 || v === undefined) continue;
    if (misses.some((o) => o.args[f] === v)) continue;
    if (!reads.some((r) => r[f] !== undefined && r[f] !== v)) continue;
    if (!code.has(f.toLowerCase()) && !words(v).some((t) => code.has(t))) continue;
    return { arg: f, op: '=', value: v, hits: hits.length, misses: misses.length };
  }
  return null;
}

/** Top-level scalar fields of a JSON object output, as strings. */
export function fieldsOf(text: string): Record<string, string> | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean') {
      out[k] = String(x);
    }
  }
  return out;
}

interface Call {
  row: ActionRow;
  input: Record<string, unknown> | null;
  output: string | null;
}

/**
 * The learned checks of MCP lessons. `calls`: every action with its input and (for a result) its
 * output text, in stream order per session. `failS`/`isR`: the lesson's matcher.
 */
export function checksOf(
  lessons: { l: Lesson; failS: (x: ActionRow) => boolean; isR: (x: ActionRow) => boolean }[],
  sessions: Map<string, Call[]>,
): LearnedCheck[] {
  const out: LearnedCheck[] = [];
  for (const { l, failS, isR } of lessons) {
    const mcp = /^mcp:([^/]+)\//.exec(l.actionKey);
    if (!mcp) continue;
    const server = mcp[1] as string;
    // per (workspace, read-only tool): one observation per session
    const obs = new Map<string, (ArgObs & { args: Record<string, string> })[]>();
    const argsSeen = new Map<string, Record<string, unknown>[]>();
    /** Every read of each tool here, whatever the session: does a field ever vary? */
    const reads = new Map<string, Record<string, string>[]>();
    for (const calls of sessions.values()) {
      const ws = calls[0]?.row.workspace ?? '';
      for (const c of calls) {
        const key = c.row.actionKey ?? '';
        if (!key.startsWith(`mcp:${server}/`) || c.output === null) continue;
        const f = fieldsOf(c.output);
        const k = JSON.stringify([ws, key.slice(server.length + 5)]);
        if (f) reads.set(k, [...(reads.get(k) ?? []), f]);
      }
      const tried = calls.filter((c) => c.row.actionKey === l.actionKey && !c.row.censored);
      if (!tried.length) continue;
      const failed = tried.some((c) => failS(c.row));
      const rAt = calls.findIndex((c) => isR(c.row));
      const passedUntreated = tried.some(
        (c) => c.row.outcome === 'ok' && (rAt < 0 || calls.indexOf(c) < rAt),
      );
      if (!failed && !passedUntreated) continue;
      const before = rAt < 0 ? calls : calls.slice(0, rAt);
      for (const c of before) {
        const key = c.row.actionKey ?? '';
        const tool = key.startsWith(`mcp:${server}/`) ? key.slice(server.length + 5) : '';
        if (!tool || key === l.actionKey || !READS.test(tool) || c.row.outcome !== 'ok') continue;
        const fields = c.output === null ? null : fieldsOf(c.output);
        if (!fields) continue;
        const k = JSON.stringify([ws, tool]);
        const list = obs.get(k) ?? [];
        if (!list.length) obs.set(k, list);
        list.push({ hit: failed, args: fields });
        // a value that is the gated call's own argument of that name becomes `{name}`
        const a = tried[0]?.input ?? {};
        const templ = Object.fromEntries(
          Object.entries(c.input ?? {}).map(([n, v]) => [
            n,
            a[n] !== undefined && a[n] === v ? `{${n}}` : v,
          ]),
        );
        argsSeen.set(k, [...(argsSeen.get(k) ?? []), templ]);
        break; // the first read before any fix: the state the call met
      }
    }
    for (const [k, list] of [...obs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const exposure = exposureOf(list);
      const x = exposure?.op === '=' ? exposure : named(l.causeDetail, list, reads.get(k) ?? []);
      if (!x) continue;
      const [workspace, tool] = JSON.parse(k) as [string, string];
      // arguments: the same template every time it was called
      const seen = (argsSeen.get(k) ?? []).map((a) => JSON.stringify(a));
      if (new Set(seen).size > 1) continue;
      out.push({
        lessonId: l.id,
        workspace,
        tool,
        args: JSON.parse(seen[0] ?? '{}') as Record<string, unknown>,
        field: x.arg,
        value: x.value,
        hits: x.hits,
        misses: x.misses,
      });
    }
  }
  return out;
}
