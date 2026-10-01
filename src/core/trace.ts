// V2 core (docs/research/V2_CORE.md): one session's tool calls as steps, from canonical events
// only (src/events.ts). Content-free features decide; the raw command (redacted) is kept only to
// render a playbook's steps. Deterministic: derivation order is (lts, event id).

import type { Event } from '../events.ts';
import { shellKind } from '../experience/shell.ts';
import { unwrapShell } from '../features.ts';
import { READS } from '../learn/checks.ts';
import { commandTokens, normalize, redactSecrets } from '../text.ts';

export interface Step {
  /** The call's event id. */
  id: string;
  session: string;
  lts: string;
  /** The result's lts (the call's own when none was seen). */
  end: string;
  /** Position among the session's calls. */
  ord: number;
  tool: string;
  toolClass: string;
  actionKey: string;
  /** As typed (redacted), for rendering; the normalized form for comparing. */
  cmd: string;
  cmdNorm: string;
  /** Identity at target granularity (V2_CORE §3): `python runtests.py`, `curl <url>`, an MCP tool. */
  goal: string;
  outcome: string | null;
  causeClass: string | null;
  causeDetail: string | null;
  errNorm: string | null;
  errNums: string[];
  readOnly: boolean;
  edit: boolean;
  unsafe: boolean;
  testFailed: boolean;
  flowIn: string[];
  flowOut: string[];
  writes: string[];
  runs: string[];
}

export interface Delivery {
  objectId: string;
  lts: string;
  at: string;
  mode: string;
}

export interface Trace {
  session: string;
  workspace: string;
  runtime: string;
  start: string;
  /** Digested content words of the session's attested user messages (intent). */
  words: string[];
  steps: Step[];
  /** Weighted tokens of the session (max per message id). */
  tokens: number;
  deliveries: Delivery[];
  /** A call wrote under the transcripts or $TWICE_HOME (THREAT_MODEL): never learned from. */
  tampered: boolean;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const ltsOf = (e: Event) => str(e.lts) ?? str(e.ts) ?? '';

const URL_TOKEN = /^[a-z][a-z\d+.-]*:\/\//i;
/** A first positional that dispatches to the real target (`npm run build`, `docker compose up`). */
const DISPATCH = new Set(['run', 'exec', 'run-script', 'x', 'compose', 'workspace']);

/** Goal identity of a call (V2_CORE §3): program plus its first positional (two for a
 * dispatcher), or program plus the URL. Finer than the action key, so `curl …/v1/invoices` and
 * `curl …/v1/rates` are different goals (LOSSES T2). */
export function goalOf(toolClass: string, actionKey: string, cmdNorm: string): string {
  if (toolClass !== 'shell') return actionKey;
  const toks = commandTokens(cmdNorm);
  const prog = (toks[0] ?? '').split('/').pop() ?? '';
  const url = toks.find((t) => URL_TOKEN.test(t));
  if (url) return `${prog} ${url.replace(/[?#].*$/, '')}`;
  const pos = toks.slice(1).filter((t) => !t.startsWith('-'));
  const head = pos[0] && DISPATCH.has(pos[0]) ? pos.slice(0, 2) : pos.slice(0, 1);
  return [prog, ...head].join(' ');
}

export function readOnlyOf(toolClass: string, tool: string, cmd: string): boolean {
  if (toolClass === 'read' || toolClass === 'search' || toolClass === 'fetch') return true;
  if (toolClass === 'shell') return shellKind(cmd) !== 'mutating';
  if (toolClass === 'mcp') return READS.test(tool.replace(/^mcp__.+?__/, ''));
  return toolClass === 'agent_internal';
}

/** The input as an agent would type it again: a shell command, or tool + JSON arguments. */
export function rendered(tool: string, toolClass: string, input: unknown): string {
  if (!isObj(input)) return tool;
  if (toolClass === 'shell') return unwrapShell(redactSecrets(String(input.command ?? '')));
  return redactSecrets(`${tool} ${JSON.stringify(input)}`).slice(0, 400);
}

/** Traces of every session in `events` (any order, any workspaces). */
export function tracesOf(events: Event[]): Trace[] {
  const bySession = new Map<string, Event[]>();
  for (const e of events) {
    if (e.sidechain) continue; // ponytail: subagent streams are their own work, not this session's
    const list = bySession.get(e.sessionId) ?? [];
    if (!list.length) bySession.set(e.sessionId, list);
    list.push(e);
  }
  const out: Trace[] = [];
  for (const [session, list] of bySession) {
    list.sort((a, b) =>
      ltsOf(a) < ltsOf(b) ? -1 : ltsOf(a) > ltsOf(b) ? 1 : a.id < b.id ? -1 : 1,
    );
    const results = new Map<string, Event>();
    for (const e of list) {
      if (e.kind !== 'tool_result' || !e.refCallId) continue;
      results.set(e.refCallId, e);
      results.set(`${session}\0${e.refCallId}`, e);
    }
    const steps: Step[] = [];
    const words = new Set<string>();
    const usage = new Map<string, number>();
    const deliveries: Delivery[] = [];
    let workspace = '';
    let runtime = '';
    let tampered = false;
    for (const e of list) {
      workspace ||= e.workspace ?? '';
      runtime ||= e.runtime;
      const f = isObj(e.features) ? (e.features as Json) : {};
      if (e.kind === 'user_message' && e.provenance === 'user-said' && f.outcome !== 'censored') {
        for (const w of strs(f.userTokens)) words.add(w);
      } else if (e.kind === 'usage') {
        const id = str(f.messageId) ?? e.id;
        const t = typeof f.tokens === 'number' ? f.tokens : 0;
        usage.set(id, Math.max(usage.get(id) ?? 0, t));
      } else if (e.kind === 'intervention' && isObj(e.payload)) {
        const objectId = str(e.payload.objectId);
        if (objectId) {
          deliveries.push({
            objectId,
            lts: ltsOf(e),
            at: str(e.payload.at) ?? '',
            mode: str(e.payload.mode) ?? 'live',
          });
        }
      } else if (e.kind === 'tool_call') {
        const toolClass = str(f.toolClass);
        const actionKey = str(f.actionKey);
        if (f.tampered === true) tampered = true;
        if (!toolClass || !actionKey) continue;
        const native = e.id.lastIndexOf(':call:');
        const r =
          results.get(e.id) ??
          (native >= 0 ? results.get(`${session}\0${e.id.slice(native + 6)}`) : undefined);
        const rf = r && isObj(r.features) ? (r.features as Json) : {};
        const tool = str(f.tool) ?? actionKey;
        const cmd = rendered(tool, toolClass, isObj(e.payload) ? e.payload.input : null);
        const cmdNorm = str(f.cmdNorm) ?? normalize(cmd, 200);
        steps.push({
          id: e.id,
          session,
          lts: ltsOf(e),
          end: r ? ltsOf(r) : ltsOf(e),
          ord: steps.length,
          tool,
          toolClass,
          actionKey,
          cmd,
          cmdNorm,
          goal: goalOf(toolClass, actionKey, cmdNorm),
          outcome: str(rf.outcome),
          causeClass: str(rf.causeClass),
          causeDetail: str(rf.causeDetail),
          errNorm: str(rf.errNorm),
          errNums: strs(rf.errNums),
          readOnly: readOnlyOf(toolClass, tool, cmd),
          edit: toolClass === 'edit' || toolClass === 'write',
          unsafe: f.unsafe === true,
          testFailed: rf.testFailed === true,
          flowIn: strs(f.flowIn),
          flowOut: strs(rf.flowOut),
          writes: strs(f.writes),
          runs: strs(f.runs),
        });
      }
    }
    let tokens = 0;
    for (const t of usage.values()) tokens += t;
    out.push({
      session,
      workspace,
      runtime,
      start: list[0] ? ltsOf(list[0]) : '',
      words: [...words].sort(),
      steps,
      tokens,
      deliveries,
      tampered,
    });
  }
  return out.sort((a, b) =>
    a.start < b.start ? -1 : a.start > b.start ? 1 : a.session < b.session ? -1 : 1,
  );
}
