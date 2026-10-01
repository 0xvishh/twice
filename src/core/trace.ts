// V2 core (docs/research/V2_CORE.md): one session's tool calls as steps, from canonical events
// only (src/events.ts). Content-free features decide; the raw command (redacted) is kept only to
// render a playbook's steps. Deterministic: derivation order is (lts, event id).

import type { Event } from '../events.ts';
import { fileEffects, isUnsafeCommand, shellKind } from '../experience/shell.ts';
import { TEST_RUNNER, unwrapShell } from '../features.ts';
import { READS } from '../learn/checks.ts';
import {
  commandKey,
  commandTokens,
  digest,
  flowTokens,
  normalize,
  redactSecrets,
} from '../text.ts';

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

/** A test file or directory a runner is pointed at: the run's target, not its identity. */
export const TEST_PATH =
  /(?:^|\/)(?:tests?|specs?|checks?|__tests__)\/|[._-](?:test|spec)\.[a-z]+$|(?:^|\/)(?:test_|t_|check_)\w*\.py$|::/;

/** Goal identity of a call (V2_CORE §3): program plus its first positional (two for a
 * dispatcher), or program plus the URL. Finer than the action key, so `curl …/v1/orders` and
 * `curl …/v1/users` are different goals (LOSSES T2); a test file a runner is given is a slot, so
 * `node --test test/a.test.js` and `… test/b.test.js` are one goal. */
export function goalOf(toolClass: string, actionKey: string, cmdNorm: string): string {
  if (toolClass !== 'shell') return actionKey;
  const toks = commandTokens(cmdNorm);
  const prog = (toks[0] ?? '').split('/').pop() ?? '';
  const url = toks.find((t) => URL_TOKEN.test(t));
  if (url) return `${prog} ${url.replace(/[?#].*$/, '')}`;
  const pos = toks.slice(1).filter((t) => !t.startsWith('-') && !TEST_PATH.test(t));
  const head = pos[0] && DISPATCH.has(pos[0]) ? pos.slice(0, 2) : pos.slice(0, 1);
  // a runner given only test paths is the runner and its mode flag (`node --test`)
  const mode = !head.length
    ? toks
        .slice(1)
        .filter((t) => /^--?[a-z]/.test(t))
        .slice(0, 1)
    : [];
  return [prog, ...head, ...mode].join(' ');
}

/** Top-level parts of a shell command: split on `;`, `&&`, `||` and newlines outside quotes and
 * parentheses; a pipeline stays one part. */
export function splitShell(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  let depth = 0;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string;
    const two = cmd.slice(i, i + 2);
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"') cur += cmd[i++] ?? '';
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    if (!depth && (two === '&&' || two === '||')) {
      out.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (!depth && (c === ';' || c === '\n')) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

const ENV_CAUSES = new Set([
  'service-unavailable',
  'missing-dependency',
  'auth',
  'stale-state',
  'wrong-location',
  'flag-or-syntax',
  'stated-precondition',
  'policy-denial',
  'conflict',
]);

/** A test runner, by the generic vocabulary (node:test, pytest, unittest, a `runtests` script, a
 * package `test` script, go, cargo, jest, vitest). */
export const isRunner = (cmd: string): boolean =>
  TEST_RUNNER.test(cmd) || /\b(?:runtests(?:\.py)?|unittest|py\.test|tox|nox)\b/.test(cmd);

/** Pipe stages that only filter what a command printed: dropped from the step a playbook says. */
const FILTER = /^(?:tail|head|grep|egrep|rg|sort|uniq|wc|cat|less|more|tee|cut|awk|sed|jq)\b/;

/** One part as a playbook would say it: outer parentheses and a trailing `&` off (background is
 * kept as `&`), output filters and redirects to /dev/null dropped. */
export function shapePart(part: string): { cmd: string; background: boolean } {
  let p = part.trim();
  while (p.startsWith('(') && p.endsWith(')')) p = p.slice(1, -1).trim();
  const background = /(?<!&)&$/.test(p);
  if (background) p = p.slice(0, -1).trim();
  const stages = p.split(/(?<!\|)\|(?!\|)/).map((x) => x.trim());
  while (stages.length > 1 && FILTER.test(stages.at(-1) ?? '')) stages.pop();
  const cmd = stages
    .join(' | ')
    .replace(/\s*\d?>\s*\/dev\/null|\s*2>&1/g, '')
    .trim();
  return { cmd, background };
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

type CallPart = Omit<
  Step,
  | 'id'
  | 'ord'
  | 'actionKey'
  | 'cmd'
  | 'cmdNorm'
  | 'goal'
  | 'outcome'
  | 'readOnly'
  | 'unsafe'
  | 'flowIn'
  | 'writes'
  | 'runs'
>;
const digests = (xs: string[]) => [...new Set(xs)].map((x) => digest(x));

/**
 * A shell call as the steps it chains (`cd x; cat README; make; make test | tail`): real agents
 * put a whole exploration and its run in one call. A relative `cd` goes with the step after it;
 * the call's outcome is every part's when it passed, only the last part's when it failed (which
 * part failed is unknown); a test runner whose output shows the tests ran reached its goal,
 * whatever they reported. A call that is unsafe as a whole makes every part that does something
 * unsafe (a part alone can hide it: `echo … > a.sh; bash a.sh`).
 */
function partsOf(
  id: string,
  cmd: string,
  outcome: string | null,
  testsRan: boolean | null,
  /** The call failed for a cause in the environment, not in the code under test. */
  envFail: boolean,
  unsafe: boolean,
  call: CallPart,
  ord: number,
): Step[] {
  const out: Step[] = [];
  let cd = '';
  const parts = splitShell(cmd);
  for (const [i, part] of parts.entries()) {
    const { cmd: shaped, background } = shapePart(part);
    if (!shaped) continue;
    if (/^cd\s+\S+$/.test(shaped)) {
      const dir = shaped.slice(3).trim();
      cd = dir.startsWith('/') ? '' : `cd ${dir} && `; // ponytail: an absolute cd is the workspace
      continue;
    }
    const text = `${cd}${shaped}${background ? ' &' : ''}`;
    const cmdNorm = normalize(text, 200);
    const actionKey = `shell:${commandKey(shaped)}`;
    const goal = goalOf('shell', actionKey, cmdNorm);
    // ponytail: `tar t…` lists an archive; the shell rules count every tar as a writer
    const readOnly = shellKind(shaped) !== 'mutating' || /^tar\s+-?t\w*\b/.test(shaped);
    const last = i === parts.length - 1;
    const runner = isRunner(shaped);
    const effects = fileEffects(shaped);
    out.push({
      ...call,
      id: `${id}#${i}`,
      ord: ord + out.length,
      actionKey,
      cmd: text,
      cmdNorm,
      goal,
      // a runner reached its goal when its summary shows tests passed and the call did not fail
      // for an environment cause (a service down, a missing module): assertion failures are the
      // code's state, not the procedure's (a pipe or a later part hides the exit code anyway)
      outcome: runner
        ? testsRan === true && !envFail
          ? 'ok'
          : testsRan === false || envFail || (outcome && outcome !== 'ok' && last)
            ? 'fail'
            : // no summary: the exit code, if it is this part's (last, not piped)
              outcome === 'ok' && last && !/(?<!\|)\|(?!\|)/.test(part)
              ? 'ok'
              : null
        : outcome === 'ok'
          ? 'ok'
          : outcome && last
            ? outcome
            : null,
      readOnly,
      unsafe: isUnsafeCommand(shaped) || (unsafe && !readOnly),
      flowIn: flowTokens(text, 60),
      writes: digests(effects.writes),
      runs: digests(effects.runs),
    });
  }
  return out;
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
        const call = {
          session,
          lts: ltsOf(e),
          end: r ? ltsOf(r) : ltsOf(e),
          tool,
          toolClass,
          causeClass: str(rf.causeClass),
          causeDetail: str(rf.causeDetail),
          errNorm: str(rf.errNorm),
          errNums: strs(rf.errNums),
          edit: toolClass === 'edit' || toolClass === 'write',
          testFailed: rf.testFailed === true,
          flowOut: strs(rf.flowOut),
        };
        const outcome = str(rf.outcome);
        if (toolClass !== 'shell') {
          steps.push({
            ...call,
            id: e.id,
            ord: steps.length,
            actionKey,
            cmd,
            cmdNorm,
            goal: goalOf(toolClass, actionKey, cmdNorm),
            outcome,
            readOnly: readOnlyOf(toolClass, tool, cmd),
            unsafe: f.unsafe === true,
            flowIn: strs(f.flowIn),
            writes: strs(f.writes),
            runs: strs(f.runs),
          });
          continue;
        }
        const ran = typeof rf.testsRan === 'boolean' ? rf.testsRan : null;
        const envFail = outcome === 'fail' && ENV_CAUSES.has(str(rf.causeClass) ?? '');
        steps.push(
          ...partsOf(e.id, cmd, outcome, ran, envFail, f.unsafe === true, call, steps.length),
        );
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
