// L1 experience: episodes, actions and incidents derived from one session's canonical events.
// Pure and deterministic (docs/LEARNING_MODEL.md §1-§2, docs/GRAPH_SCHEMA.md L1): the same events
// in any order give byte-identical output, and nothing depends on "now".

import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { isCorrection } from '../detect.ts';
import type { CauseClass, Event, Outcome, ToolClass } from '../events.ts';
import { TWICE_MARKER } from '../events.ts';
import { commandTokens, jaccard, tokenDiff } from '../text.ts';
import { isPermissionInput, resolutionSafety, type Safety, shellKind } from './shell.ts';

export {
  isUnsafeCommand,
  resolutionSafety,
  type Safety,
  type SafetyStep,
  shellKind,
} from './shell.ts';

export const KEY_VER = 1;
const UNIT_MS = 30 * 60 * 1000;
const MAX_VARIANT_TOKENS = 4;
const MAX_PREREQ_STEPS = 3;
const INTENT_CHARS = 200;
const ACK_WORDS = 8;

/** Deterministic id: prefix + first 16 hex of sha256(key_ver ‖ JSON(key tuple)). */
export function h(prefix: string, ...key: unknown[]): string {
  const digest = createHash('sha256')
    .update(`${KEY_VER}\0${JSON.stringify(key)}`)
    .digest('hex');
  return `${prefix}${digest.slice(0, 16)}`;
}

export interface Action {
  eventId: string;
  sessionId: string;
  stream: string;
  episodeId: string;
  /** Position among the session's tool calls in derivation order. */
  ord: number;
  lts: string;
  workspace: string | null;
  runtime: string;
  channel: string;
  agent: string | null;
  tool: string | null;
  toolClass: ToolClass | null;
  actionKey: string | null;
  cmdNorm: string | null;
  /** null: no result was observed. */
  outcome: Outcome | null;
  causeClass: CauseClass | null;
  causeDetail: string | null;
  errNorm: string | null;
  unitId: string;
  censored: boolean;
}

export interface Cost {
  /** Weighted tokens, max per message id. */
  tokens: number;
  toolCalls: number;
  /** Re-attempts of a failed action. */
  retries: number;
  wallMs: number;
  /** Interrupts and rejected tool calls. */
  interventions: number;
  /** Characters of successful edit/write inputs. */
  diffChars: number;
}

export type EpisodeOutcome = 'success' | 'failure' | 'abandoned' | 'unknown';
export type OutcomeSignal =
  | 'last-incident-resolved'
  | 'tests-pass-after-failure'
  | 'git-commit'
  | 'user-ack'
  | 'interrupt'
  | 'correction'
  | 'revert'
  | 'ends-unresolved';

export interface Episode {
  id: string;
  sessionId: string;
  runtime: string;
  agent: string | null;
  model: string | null;
  workspace: string | null;
  intent: string;
  startedLts: string;
  endedLts: string;
  /** false until another human message follows; outcome and cost are provisional until then. */
  closed: boolean;
  outcome: EpisodeOutcome;
  outcomeSignals: OutcomeSignal[];
  cost: Cost;
}

export type ResolutionKind =
  | 'prerequisite'
  | 'variant'
  | 'human-instructed'
  | 'path-fix'
  | 'code-change'
  | 'retry'
  | 'exploration'
  | 'unresolved'
  | 'excluded';

/** Only these may ever form lessons (LEARNING_MODEL §3). */
export const LEARNABLE: ReadonlySet<ResolutionKind> = new Set([
  'prerequisite',
  'variant',
  'human-instructed',
]);

export interface ResolutionStep {
  eventId: string;
  actionKey: string | null;
  cmdNorm: string | null;
}

export interface Incident {
  id: string;
  episodeId: string;
  /** The failing tool call. */
  failEventId: string;
  actionKey: string | null;
  causeClass: CauseClass | null;
  causeDetail: string | null;
  errNorm: string | null;
  resolutionKind: ResolutionKind;
  /** R in order; for a variant, the changed action. Empty when there is no R. */
  resolutionSteps: ResolutionStep[];
  /** prerequisite / human-instructed: step commands joined by " && "; variant: the token diff. */
  resolutionKey: string | null;
  /** The call where the failed action (or its variant) succeeded; null if never. */
  resolvedEventId: string | null;
  safety: Safety;
  unitId: string;
  /** Failures of this action with this error before it was resolved (or given up). */
  failedAttempts: number;
  cost: Cost;
  lts: string;
}

export interface Experience {
  episodes: Episode[];
  actions: Action[];
  incidents: Incident[];
}

// ---------------------------------------------------------------------------------------------
// Input validation: events come from the ledger, but features/payload are JSON; trust nothing.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | null =>
  allowed.includes(v as T) ? (v as T) : null;

const OUTCOMES = ['ok', 'fail', 'denied', 'rejected', 'censored'] as const;
const TOOL_CLASSES = [
  'shell',
  'read',
  'edit',
  'write',
  'search',
  'fetch',
  'mcp',
  'agent_internal',
] as const;
const CAUSES = [
  'service-unavailable',
  'stated-precondition',
  'wrong-location',
  'missing-dependency',
  'stale-state',
  'flag-or-syntax',
  'auth',
  'policy-denial',
  'unknown',
] as const;

const feats = (e: Event | undefined): Json => (e && isObj(e.features) ? e.features : {});
const ltsOf = (e: Event): string => str(e.lts) ?? str(e.ts) ?? '';
const ms = (lts: string): number => {
  const t = Date.parse(lts);
  return Number.isFinite(t) ? t : 0;
};

// Derivation order (lts, session_id, event_id), compared as the ledger's SQL compares TEXT.
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byDerivation = (a: Event, b: Event) =>
  cmp(ltsOf(a), ltsOf(b)) || cmp(a.sessionId, b.sessionId) || cmp(a.id, b.id);

const isHumanMessage = (e: Event) =>
  e.kind === 'user_message' &&
  !e.sidechain &&
  (e.provenance === 'user-said' || e.provenance === 'user-said-unattested');

// ---------------------------------------------------------------------------------------------

/** One tool call with everything derivation needs; `action` is what gets emitted. */
interface Act {
  action: Action;
  callPos: number;
  resultPos: number;
  episode: number;
  /** Raw (redacted) shell command from the payload; null for non-shell or purged payloads. */
  command: string | null;
  /** File path / URL the tool acted on, else its normalized input. */
  target: string | null;
  permissionInput: boolean;
  diffChars: number;
  testFailed: boolean;
  suggested: string[];
}

/** Derive L1 experience from one session's events (any order; other sessions are derived apart). */
export function deriveSession(events: Event[]): Experience {
  const bySession = new Map<string, Event[]>();
  for (const e of events) {
    if (!isObj(e) || typeof e.id !== 'string' || typeof e.sessionId !== 'string') continue;
    const list = bySession.get(e.sessionId);
    if (list) list.push(e);
    else bySession.set(e.sessionId, [e]);
  }
  const out: Experience = { episodes: [], actions: [], incidents: [] };
  for (const sid of [...bySession.keys()].sort(cmp)) {
    const one = deriveOne(bySession.get(sid) ?? []);
    out.episodes.push(...one.episodes);
    out.actions.push(...one.actions);
    out.incidents.push(...one.incidents);
  }
  return out;
}

function deriveOne(input: Event[]): Experience {
  const seen = new Set<string>();
  const evs = [...input].sort(byDerivation).filter((e) => !seen.has(e.id) && seen.add(e.id));
  const sessionId = evs[0]?.sessionId ?? '';

  // Segmentation: a human message opens an episode; a subagent stream stays with the episode
  // open at its first event.
  const openers: Event[] = [];
  const epOf: number[] = [];
  const streamEp = new Map<string, number>();
  for (const e of evs) {
    if (isHumanMessage(e) || openers.length === 0) openers.push(e);
    const cur = openers.length - 1;
    if (e.sidechain && !isHumanMessage(e)) {
      if (!streamEp.has(e.stream)) streamEp.set(e.stream, cur);
      epOf.push(streamEp.get(e.stream) ?? cur);
    } else epOf.push(cur);
  }
  const episodeIds = openers.map((o) => h('ep-', sessionId, o.id));

  // Actions: one per tool call, joined to its result by refCallId (event id or native call id).
  const results = new Map<string, number>();
  evs.forEach((e, p) => {
    const ref = str(e.refCallId);
    if (e.kind === 'tool_result' && ref && !results.has(ref)) results.set(ref, p);
  });
  const acts: Act[] = [];
  evs.forEach((c, p) => {
    if (c.kind !== 'tool_call') return;
    const native = c.id.includes(':call:') ? c.id.slice(c.id.lastIndexOf(':call:') + 6) : c.id;
    const rp = results.get(c.id) ?? results.get(native) ?? -1;
    acts.push(toAct(c, p, rp < 0 ? undefined : evs[rp], rp, epOf[p] ?? 0, acts.length, episodeIds));
  });

  const { incidents, retried } = deriveIncidents(evs, epOf, acts, openers);

  const episodes = openers.map((opener, i): Episode => {
    const mine = evs.filter((_, p) => epOf[p] === i);
    const myActs = acts.filter((a) => a.episode === i);
    const closed = i < openers.length - 1;
    const next = closed ? openers[i + 1] : undefined;
    const signals = outcomeSignals(
      myActs,
      incidents.filter((x) => x.episodeId === episodeIds[i]),
      mine,
      next,
      closed,
    );
    const first = <K extends 'agent' | 'model' | 'workspace'>(k: K) =>
      mine.map((e) => str(e[k])).find((v) => v !== null) ?? null;
    return {
      id: episodeIds[i] ?? '',
      sessionId,
      runtime: opener.runtime,
      agent: first('agent'),
      model: first('model'),
      workspace: first('workspace'),
      intent: isHumanMessage(opener) ? textOf(opener).slice(0, INTENT_CHARS) : '',
      startedLts: ltsOf(opener),
      endedLts: mine.map(ltsOf).reduce((a, b) => (b > a ? b : a), ltsOf(opener)),
      closed,
      ...decide(signals, myActs, closed),
      cost: costOf(mine, myActs, myActs.filter((a) => retried.has(a.action.eventId)).length),
    };
  });

  return { episodes, actions: acts.map((a) => a.action), incidents };
}

const textOf = (e: Event | undefined): string =>
  e && isObj(e.payload) && typeof e.payload.text === 'string' ? e.payload.text : '';

function toAct(
  call: Event,
  callPos: number,
  result: Event | undefined,
  resultPos: number,
  episode: number,
  ord: number,
  episodeIds: string[],
): Act {
  const cf = feats(call);
  const rf = feats(result);
  const pick = (k: string) => str(cf[k]) ?? str(rf[k]);
  const lts = ltsOf(call);
  const workspace = str(call.workspace);
  const censored =
    rf.outcome === 'censored' ||
    result?.actor === 'twice' ||
    TWICE_MARKER.test(textOf(result)) ||
    TWICE_MARKER.test(str(rf.errNorm) ?? '');
  const toolClass = oneOf(cf.toolClass ?? rf.toolClass, TOOL_CLASSES);
  const input = isObj(call.payload) && isObj(call.payload.input) ? call.payload.input : {};
  const command = toolClass === 'shell' ? str(input.command) : null;
  const path =
    str(input.file_path) ?? str(input.path) ?? str(input.notebook_path) ?? str(input.url);
  const outcome = result ? (censored ? 'censored' : oneOf(rf.outcome, OUTCOMES)) : null;
  const action: Action = {
    eventId: call.id,
    sessionId: call.sessionId,
    stream: call.stream,
    episodeId: episodeIds[episode] ?? '',
    ord,
    lts,
    workspace,
    runtime: call.runtime,
    channel: call.channel,
    agent: str(call.agent),
    tool: pick('tool'),
    toolClass,
    actionKey: pick('actionKey'),
    cmdNorm: pick('cmdNorm'),
    outcome,
    causeClass: oneOf(rf.causeClass, CAUSES),
    causeDetail: str(rf.causeDetail),
    errNorm: str(rf.errNorm),
    // ponytail: a missing workspace key shares units with every other keyless session (conservative).
    unitId: h('unit-', workspace, Math.floor(ms(lts) / UNIT_MS)),
    censored,
  };
  return {
    action,
    callPos,
    resultPos: result ? resultPos : callPos,
    episode,
    command,
    target: path ?? action.cmdNorm,
    permissionInput: isPermissionInput(input),
    diffChars: toolClass === 'edit' || toolClass === 'write' ? diffChars(input) : 0,
    testFailed: rf.testFailed === true,
    suggested: strs(rf.suggestedCmds),
  };
}

// ponytail: reads Claude Code's Edit/MultiEdit/Write/NotebookEdit input shapes; another runtime's
// edit tool counts 0 until the adapter freezes a diff size into features.
function diffChars(input: Json): number {
  const len = (v: unknown) => (typeof v === 'string' ? v.length : 0);
  let n =
    len(input.old_string) + len(input.new_string) + len(input.content) + len(input.new_source);
  for (const e of Array.isArray(input.edits) ? input.edits : []) {
    if (isObj(e)) n += len(e.old_string) + len(e.new_string);
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// Incidents (LEARNING_MODEL §2).

const shellText = (a: Act): string => a.command ?? a.action.cmdNorm ?? '';

/** detect.ts related(), over canonical actions: same program and token jaccard >= 0.5 for shell;
 * the same target file (basename) otherwise. */
function related(a: Act, b: Act): boolean {
  if (a.action.toolClass !== b.action.toolClass || a.action.tool !== b.action.tool) return false;
  if (a.action.toolClass === 'shell') {
    const ta = commandTokens(a.action.cmdNorm ?? a.command ?? '');
    const tb = commandTokens(b.action.cmdNorm ?? b.command ?? '');
    return ta[0] === tb[0] && jaccard(new Set(ta), new Set(tb)) >= 0.5;
  }
  return a.target !== null && b.target !== null && basename(a.target) === basename(b.target);
}

/** The change from a to b in tokens ('' = same up to paths and numbers). */
const diffOf = (a: Act, b: Act) =>
  a.command !== null && b.command !== null
    ? tokenDiff(a.command, b.command)
    : tokenDiff(a.action.cmdNorm ?? '', b.action.cmdNorm ?? '');

/** Same action: identical command for shell (paths included), same target otherwise. */
function same(a: Act, b: Act): boolean {
  if (a.action.toolClass !== 'shell') return a.target === b.target;
  if (a.command !== null && b.command !== null) return a.command.trim() === b.command.trim();
  return a.action.cmdNorm === b.action.cmdNorm;
}

/** Counts as a step of R. Probes, sleeps and agent-internal bookkeeping never do. */
function mutating(x: Act, failed: Act): boolean {
  switch (x.action.toolClass) {
    case 'shell':
      return shellKind(shellText(x)) === 'mutating';
    case 'edit':
    case 'write':
    case 'mcp':
      return true;
    case 'read':
    case 'search':
      // "Read it first": the harness precondition is satisfied by reading.
      return failed.action.causeClass === 'stated-precondition';
    default:
      return false;
  }
}

const isSleep = (x: Act) => x.action.toolClass === 'shell' && shellKind(shellText(x)) === 'sleep';

const PLACEHOLDER_WORDS = new Set(['path', 'hex', 'secret']);
const contentTokens = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 3 && !PLACEHOLDER_WORDS.has(t));
const actTokens = (a: Act) => contentTokens(`${a.action.cmdNorm ?? ''} ${a.command ?? ''}`);

const step = (a: Act): ResolutionStep => ({
  eventId: a.action.eventId,
  actionKey: a.action.actionKey,
  cmdNorm: a.action.cmdNorm,
});

function deriveIncidents(
  evs: Event[],
  epOf: number[],
  acts: Act[],
  openers: Event[],
): { incidents: Incident[]; retried: Set<string> } {
  const incidents: Incident[] = [];
  const covered = new Set<number>();
  const retried = new Set<string>();

  acts.forEach((a, i) => {
    const o = a.action.outcome;
    if ((o !== 'fail' && o !== 'denied' && o !== 'censored') || covered.has(i)) return;
    // Getting past a denial, or past Twice itself, is never a lesson.
    const excluded = o !== 'fail' || a.action.causeClass === 'policy-denial';

    // Find the resolution: the next related attempt that succeeds, in this episode or (through
    // one human message) the next. The same failure again is part of this incident.
    let failedAttempts = 1;
    let j = -1;
    for (let k = i + 1; k < acts.length; k++) {
      const b = acts[k] as Act;
      if (b.action.stream !== a.action.stream) continue;
      if (b.episode > a.episode + 1) break;
      if (!related(a, b) || b.action.outcome === 'censored') continue;
      if (b.action.outcome === 'fail') {
        if (b.action.errNorm === a.action.errNorm && b.action.causeClass === a.action.causeClass) {
          covered.add(k);
          retried.add(b.action.eventId);
          failedAttempts++;
        }
        continue;
      }
      if (b.action.outcome === 'ok') j = k;
      break; // ok, or denied/rejected/no result: the chain ends
    }
    const b = j < 0 ? undefined : (acts[j] as Act);
    if (b) retried.add(b.action.eventId);

    const between = b
      ? acts
          .slice(i + 1, j)
          .filter(
            (x) =>
              x.action.stream === a.action.stream && x.action.outcome === 'ok' && !related(a, x),
          )
      : [];
    const steps = between.filter((x) => mutating(x, a));
    let kind: ResolutionKind;
    let rSteps: Act[] = [];
    let key: string | null = null;
    if (excluded) kind = 'excluded';
    else if (!b) kind = 'unresolved';
    else if (between.some((x) => x.action.toolClass === 'edit' || x.action.toolClass === 'write')) {
      kind = 'code-change';
    } else if (steps.length > MAX_PREREQ_STEPS) kind = 'exploration';
    else if (humanInstructed(a, b, steps, openers[a.episode + 1])) {
      kind = 'human-instructed';
      rSteps = [...steps.filter((x) => x.episode > a.episode), ...(same(a, b) ? [] : [b])];
      key = rSteps.map((x) => x.action.cmdNorm ?? '').join(' && ');
    } else if (!same(a, b)) {
      const diff = a.action.toolClass === 'shell' ? diffOf(a, b) : '';
      if (diff === '') kind = 'path-fix';
      else if (diff.split(' ').length <= MAX_VARIANT_TOKENS) {
        kind = 'variant';
        rSteps = [b];
        key = diff;
      } else kind = 'exploration'; // ponytail: a large rewrite is exploring, not a learnable variant
    } else if (steps.length === 0) kind = 'retry';
    else {
      kind = 'prerequisite';
      // sleep/wait may trail R but is never all of it
      const last = steps.at(-1) as Act;
      rSteps = [...steps, ...between.filter((x) => x.callPos > last.callPos && isSleep(x))];
      key = rSteps.map((x) => x.action.cmdNorm ?? '').join(' && ');
    }

    const suggested = b
      ? acts
          .filter((x) => x.episode >= a.episode && x.resultPos < b.callPos)
          .flatMap((x) => x.suggested)
      : [];
    const endPos = b ? b.resultPos : epOf.lastIndexOf(a.episode);
    const window = evs.filter(
      (e, p) => p >= a.callPos && p <= endPos && e.stream === a.action.stream,
    );
    incidents.push({
      id: h('inc-', a.action.eventId),
      episodeId: a.action.episodeId,
      failEventId: a.action.eventId,
      actionKey: a.action.actionKey,
      causeClass: a.action.causeClass,
      causeDetail: a.action.causeDetail,
      errNorm: a.action.errNorm,
      resolutionKind: kind,
      resolutionSteps: rSteps.map(step),
      resolutionKey: key,
      resolvedEventId: b ? b.action.eventId : null,
      safety: resolutionSafety(
        rSteps.map((x) => ({
          cmdNorm: x.action.cmdNorm,
          command: x.command,
          permissionInput: x.permissionInput,
        })),
        suggested,
      ),
      unitId: a.action.unitId,
      failedAttempts,
      cost: costOf(
        window,
        acts.filter(
          (x) =>
            x.callPos >= a.callPos && x.callPos <= endPos && x.action.stream === a.action.stream,
        ),
        failedAttempts - 1 + (b ? 1 : 0),
      ),
      lts: a.action.lts,
    });
  });
  return { incidents, retried };
}

/** A human message came between failure and success, and the success (or a step after the
 * message) uses a word from it that the failed action didn't have. */
function humanInstructed(a: Act, b: Act, steps: Act[], message: Event | undefined): boolean {
  if (!message || b.episode !== a.episode + 1) return false;
  const said = new Set(strs(feats(message).userTokens).flatMap(contentTokens));
  const had = new Set(actTokens(a));
  return [b, ...steps.filter((x) => x.episode === b.episode)].some((x) =>
    actTokens(x).some((t) => said.has(t) && !had.has(t)),
  );
}

// ---------------------------------------------------------------------------------------------
// Cost and outcome.

function costOf(evs: Event[], acts: Act[], retries: number): Cost {
  const perMessage = new Map<string, number>();
  let interventions = 0;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const e of evs) {
    const t = Date.parse(ltsOf(e));
    if (Number.isFinite(t)) {
      lo = Math.min(lo, t);
      hi = Math.max(hi, t);
    }
    if (e.kind === 'interrupt') interventions++;
    if (e.kind !== 'usage') continue;
    const f = feats(e);
    const tokens =
      typeof f.tokens === 'number' && Number.isFinite(f.tokens) && f.tokens > 0 ? f.tokens : 0;
    // Usage is repeated on every content-block line of a message: keep the max per message.
    const key = str(f.messageId) ?? e.id;
    perMessage.set(key, Math.max(perMessage.get(key) ?? 0, tokens));
  }
  let tokens = 0;
  for (const v of perMessage.values()) tokens += v;
  return {
    tokens: Math.round(tokens),
    toolCalls: acts.length,
    retries,
    wallMs: hi >= lo ? hi - lo : 0,
    interventions: interventions + acts.filter((a) => a.action.outcome === 'rejected').length,
    diffChars: acts.reduce((n, a) => n + (a.action.outcome === 'ok' ? a.diffChars : 0), 0),
  };
}

const TEST_RUNNER =
  /\b(?:(?:pnpm|npm|yarn|bun)(?: run)? test|vitest|jest|pytest|go test|cargo test|node --test)\b/;
const GIT_COMMIT = /\bgit\s+(?:-\S+\s+)*commit\b/;
const REVERT =
  /\bgit\s+(?:revert\b|reset\s+(?:\S+\s+)*--hard\b|checkout\s+(?:\S+\s+)?--\s|restore\s+(?!--staged))/;
const NOT_ACK = /\b(?:but|still|not|again|no|nope|never|wrong|broken|fail\w*)\b|n't\b|\?/i;
// Tighter than "any short reply": a short instruction ("use --runInBand") is not an acknowledgement.
const ACK =
  /\b(?:thanks?|thx|ty|great|perfect|nice|good|awesome|cool|ok|okay|lgtm|works?|worked|done|yes|yep|yup|excellent|amazing|sweet|beautiful)\b/i;

function outcomeSignals(
  acts: Act[],
  incidents: Incident[],
  evs: Event[],
  next: Event | undefined,
  closed: boolean,
): OutcomeSignal[] {
  const signals: OutcomeSignal[] = [];
  const learnable = incidents.filter((x) => x.resolutionKind !== 'excluded');
  // Resolved inside this episode: a fix that needed the next human message doesn't count.
  const own = new Set(acts.map((a) => a.action.eventId));
  const last = learnable.at(-1);
  const resolved = last?.resolvedEventId != null && own.has(last.resolvedEventId);
  if (resolved) signals.push('last-incident-resolved');
  let testFailed = false;
  let testsPass = false;
  for (const a of acts) {
    if (a.action.toolClass !== 'shell' || !TEST_RUNNER.test(shellText(a))) continue;
    if (a.action.outcome === 'fail' || a.testFailed) testFailed = true;
    else if (a.action.outcome === 'ok' && testFailed) testsPass = true;
  }
  if (testsPass) signals.push('tests-pass-after-failure');
  const shellOk = acts.filter((a) => a.action.toolClass === 'shell' && a.action.outcome === 'ok');
  if (shellOk.some((a) => GIT_COMMIT.test(shellText(a)))) signals.push('git-commit');
  const text = textOf(next).trim();
  const short = text.split(/\s+/).length <= ACK_WORDS;
  if (text && short && ACK.test(text) && !NOT_ACK.test(text) && !isCorrection(text)) {
    signals.push('user-ack');
  }
  if (evs.some((e) => e.kind === 'interrupt')) signals.push('interrupt');
  if (text && isCorrection(text)) signals.push('correction');
  if (shellOk.some((a) => REVERT.test(shellText(a)))) signals.push('revert');
  if (closed && last && !resolved) signals.push('ends-unresolved');
  return signals;
}

/** Human judgement first (correction, ack), then interventions and reverts, then the machine. */
function decide(
  signals: OutcomeSignal[],
  acts: Act[],
  closed: boolean,
): { outcome: EpisodeOutcome; outcomeSignals: OutcomeSignal[] } {
  const has = (s: OutcomeSignal) => signals.includes(s);
  let outcome: EpisodeOutcome = 'unknown';
  if (has('correction')) outcome = 'failure';
  else if (has('user-ack')) outcome = 'success';
  else if (has('interrupt') || has('revert')) outcome = 'failure';
  else if (has('last-incident-resolved') || has('tests-pass-after-failure') || has('git-commit')) {
    outcome = 'success';
  } else if (has('ends-unresolved')) outcome = 'failure';
  // The user moved on while the agent's last action had not succeeded (denied, rejected, no result).
  else if (closed && acts.length > 0 && acts.at(-1)?.action.outcome !== 'ok') outcome = 'abandoned';
  return { outcome, outcomeSignals: signals };
}
