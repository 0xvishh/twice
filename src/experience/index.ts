// L1 experience: episodes, actions and incidents derived from one session's canonical events.
// Pure and deterministic (docs/LEARNING_MODEL.md §1-§2, docs/GRAPH_SCHEMA.md L1): the same events
// in any order give byte-identical output, and nothing depends on "now".

import { createHash } from 'node:crypto';
import {
  type CauseClass,
  type Event,
  OBSERVED_KINDS,
  type Outcome,
  type ToolClass,
  UNPLACED_LTS,
} from '../events.ts';
import { TEST_RUNNER } from '../features.ts';
import { commandTokens, contentTokens, digest, jaccard, tokenDiff } from '../text.ts';
import { ANY_FILE, resolutionSafety, type Safety, shellKind, tokensIn } from './shell.ts';

export {
  appearsIn,
  fileEffects,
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
  'conflict',
  'check-failed',
  'policy-denial',
  'unknown',
] as const;

const feats = (e: Event | undefined): Json => (e && isObj(e.features) ? e.features : {});
const ltsOf = (e: Event): string => str(e.lts) ?? str(e.ts) ?? '';
const ms = (lts: string): number => {
  const t = Date.parse(lts);
  return Number.isFinite(t) ? t : 0;
};
/** Independence unit: workspace x 30-minute bucket of logical time (LEARNING_MODEL). */
export const unitOf = (workspace: string | null, lts: string): string =>
  h('unit-', workspace, Math.floor(ms(lts) / UNIT_MS));

// Derivation order (lts, session_id, event_id), compared as the ledger's SQL compares TEXT.
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byDerivation = (a: Event, b: Event) =>
  cmp(ltsOf(a), ltsOf(b)) || cmp(a.sessionId, b.sessionId) || cmp(a.id, b.id);

// Subagent prompts and Twice's own text (censored at ingest) never open an episode.
const isHumanMessage = (e: Event) =>
  e.kind === 'user_message' &&
  !e.sidechain &&
  e.stream === 'main' &&
  feats(e).outcome !== 'censored' &&
  (e.provenance === 'user-said' || e.provenance === 'user-said-unattested');

// ---------------------------------------------------------------------------------------------

/**
 * One tool call with everything derivation needs; `action` is what gets emitted. Built from
 * frozen features only, never the payload, so a purge can't change it (GRAPH_SCHEMA rule 6).
 */
interface Act {
  action: Action;
  callPos: number;
  resultPos: number;
  episode: number;
  /** Digest of the exact input: same action. */
  inputHash: string | null;
  /** Digest of the input's basename (non-shell): related action. */
  targetHash: string | null;
  inputTokens: string[];
  unsafe: boolean;
  /** Wrote under the Claude projects dir or $TWICE_HOME. */
  tampered: boolean;
  writes: string[];
  runs: string[];
  diffChars: number;
  testFailed: boolean;
  /** Digest stream of the result text, for read-suggested checks. */
  seen: string | null;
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
  const sorted = [...input].sort(byDerivation).filter((e) => !seen.has(e.id) && seen.add(e.id));
  // A session with a transcript is observed only by it: another channel's tool result or message
  // in the same session id is a forgery (GRAPH_SCHEMA: the transcript is the only writer). An
  // event whose ts can't be placed is skipped.
  const transcript = sorted.some((e) => e.channel === 'transcript-backfill');
  const evs = sorted.filter(
    (e) =>
      ltsOf(e) !== UNPLACED_LTS &&
      (!transcript ||
        !OBSERVED_KINDS.has(e.kind) ||
        e.channel === 'transcript-backfill' ||
        (e.kind === 'user_message' &&
          (e.channel === 'hook-user-prompt' || e.channel === 'cli-tty'))),
  );
  const sessionId = evs[0]?.sessionId ?? '';

  // Segmentation: a human message opens an episode; a subagent stream stays with the episode
  // open at its first event.
  // With a transcript, its copy of a prompt opens the episode: the live hook's attested copy of the
  // same prompt (kept for authority, src/learn) must not open a second one.
  const opens = (e: Event) =>
    isHumanMessage(e) && (!transcript || e.channel === 'transcript-backfill');
  const openers: Event[] = [];
  const epOf: number[] = [];
  const streamEp = new Map<string, number>();
  for (const e of evs) {
    if (opens(e) || openers.length === 0) openers.push(e);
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
  // Censoring is decided at ingest from Twice's own output shape (features.outcomeOf).
  const censored = rf.outcome === 'censored' || result?.actor === 'twice';
  const toolClass = oneOf(cf.toolClass ?? rf.toolClass, TOOL_CLASSES);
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
    unitId: unitOf(workspace, lts),
    censored,
  };
  const diff = cf.diffChars;
  return {
    action,
    callPos,
    resultPos: result ? resultPos : callPos,
    episode,
    inputHash: str(cf.inputHash),
    targetHash: str(cf.targetHash),
    inputTokens: strs(cf.inputTokens),
    unsafe: cf.unsafe === true,
    tampered: cf.tampered === true,
    writes: strs(cf.writes),
    runs: strs(cf.runs),
    diffChars: typeof diff === 'number' && Number.isFinite(diff) && diff > 0 ? diff : 0,
    testFailed: rf.testFailed === true,
    seen: str(rf.textTokens),
  };
}

// ---------------------------------------------------------------------------------------------
// Incidents (LEARNING_MODEL §2).

const cmdOf = (a: Act): string => a.action.cmdNorm ?? '';

/** detect.ts related(), over canonical actions: same program and token jaccard >= 0.5 for shell;
 * the same target file (basename) otherwise. */
function related(a: Act, b: Act): boolean {
  if (a.action.toolClass !== b.action.toolClass || a.action.tool !== b.action.tool) return false;
  if (a.action.toolClass === 'shell') {
    const ta = commandTokens(cmdOf(a));
    const tb = commandTokens(cmdOf(b));
    return ta[0] === tb[0] && jaccard(new Set(ta), new Set(tb)) >= 0.5;
  }
  if (a.targetHash !== null || b.targetHash !== null) return a.targetHash === b.targetHash;
  // An MCP call with other arguments is the same tool asked differently (its variant or retry).
  return a.action.toolClass === 'mcp' || a.action.cmdNorm === b.action.cmdNorm;
}

/** The change from a to b as a variant sees it: shell tokens, or an MCP call's `key=value`
 * arguments (normalized at ingest: ids masked, digits kept, so `v1` -> `v2` is a change); '' for
 * anything else (a different file: a path-fix). */
function variantDiff(a: Act, b: Act): string | null {
  if (a.action.toolClass === 'shell') return diffOf(a, b);
  if (a.action.toolClass !== 'mcp') return '';
  const ta = cmdOf(a).split(' ').slice(1);
  const tb = cmdOf(b).split(' ').slice(1);
  return [
    ...tb.filter((t) => !ta.includes(t)).map((t) => `+${t}`),
    ...ta.filter((t) => !tb.includes(t)).map((t) => `-${t}`),
  ].join(' ');
}

/** Segments of a list (`x && y; z`) that run something; a `cd` only moves. */
const parts = (cmd: string) =>
  cmd.split(/&&|;|\|\|/).filter((p) => p.trim() !== '' && !/^\s*cd\s/.test(p));

/** The change from a to b in tokens ('' = same up to paths and numbers), over every segment; an
 * added env assignment or sudo is a change. null: a segment was added or dropped, which no token
 * diff shows (`x && y` -> `x --flag`). */
function diffOf(a: Act, b: Act): string | null {
  const pa = parts(cmdOf(a));
  const pb = parts(cmdOf(b));
  if (pa.length !== pb.length) return null;
  return pa
    .map((p, i) => tokenDiff(p, pb[i] ?? '', true))
    .filter(Boolean)
    .join(' ');
}

/** A token diff that removes an operand (a non-flag token) and adds none. */
function dropsOperand(diff: string): boolean {
  const operand = (sign: string) =>
    diff.split(' ').some((t) => t[0] === sign && t.length > 1 && t[1] !== '-');
  return operand('-') && !operand('+');
}

/** Same action: identical (unwrapped) command for shell, paths included; same target otherwise. */
function same(a: Act, b: Act): boolean {
  if (a.action.toolClass !== b.action.toolClass || a.action.tool !== b.action.tool) return false;
  if (a.inputHash !== null || b.inputHash !== null) return a.inputHash === b.inputHash;
  return a.action.cmdNorm === b.action.cmdNorm;
}

/** Counts as a step of R. Probes, sleeps and agent-internal bookkeeping never do. */
function mutating(x: Act, failed: Act): boolean {
  switch (x.action.toolClass) {
    case 'shell':
      return shellKind(cmdOf(x)) === 'mutating';
    case 'edit':
    case 'write':
      return true;
    case 'mcp':
      // ponytail: read-only by name until the adapter records the tool's readOnlyHint.
      return !MCP_PROBE.test(/^mcp__.+?__(.+)$/.exec(x.action.tool ?? '')?.[1] ?? '');
    case 'read':
    case 'search':
      // "Read it first": the harness precondition is satisfied by reading.
      return failed.action.causeClass === 'stated-precondition';
    default:
      return false;
  }
}

const MCP_PROBE =
  /(?:^|_)(?:get|list|read|query|search|snapshot|screenshot|describe|status|find)(?:_|$)/i;

const isSleep = (x: Act) => x.action.toolClass === 'shell' && shellKind(cmdOf(x)) === 'sleep';

/** Digested content tokens of an action, comparable with a message's userTokens. */
const actTokens = (a: Act): string[] =>
  a.inputTokens.length ? a.inputTokens : contentTokens(cmdOf(a)).map((t) => digest(t));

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
  // A session that wrote to its own transcript or the Twice db is not evidence (THREAT_MODEL.md).
  const tampered = acts.some((x) => x.tampered);
  // Twice's delivered interventions, once: treatedByTwice runs per incident.
  const ivs = evs.flatMap((e, p) =>
    e.kind === 'intervention' && !(isObj(e.payload) && QUIET.has(String(e.payload.mode)))
      ? [{ p, ref: str(e.refCallId) ?? '' }]
      : [],
  );

  acts.forEach((a, i) => {
    const o = a.action.outcome;
    if ((o !== 'fail' && o !== 'denied' && o !== 'censored') || covered.has(i)) return;
    // Getting past a denial, or past Twice itself, is never a lesson.
    const excluded = o !== 'fail' || a.action.causeClass === 'policy-denial' || tampered;
    // Attempts of A: same stream, this episode or (through one human message) the next.
    const inReach = (b: Act) => b.action.stream === a.action.stream && b.episode <= a.episode + 1;

    // Find the resolution: the next related attempt that succeeds. The same failure again is
    // part of this incident.
    let failedAttempts = 1;
    let lastFail = i;
    // A itself failing another way after the last same failure: S was gone by then, so steps
    // from there on answer that other failure, not S.
    let otherFail = -1;
    let j = -1;
    for (let k = i + 1; k < acts.length; k++) {
      const b = acts[k] as Act;
      if (b.action.stream !== a.action.stream) continue;
      if (b.episode > a.episode + 1) break;
      if (!related(a, b) || b.action.outcome === 'censored') continue;
      if (b.action.outcome === 'fail') {
        // The same failure again is this incident only inside its episode; in the next one it
        // starts its own.
        if (
          b.episode === a.episode &&
          b.action.errNorm === a.action.errNorm &&
          b.action.causeClass === a.action.causeClass
        ) {
          covered.add(k);
          retried.add(b.action.eventId);
          failedAttempts++;
          lastFail = k;
          otherFail = -1;
        } else if (otherFail < 0 && same(a, b)) otherFail = k;
        continue;
      }
      // Probes are never resolutions: `pnpm build --help` or `npm view x` succeeding says
      // nothing about `pnpm build` or `npm install x`.
      if (
        b.action.outcome === 'ok' &&
        a.action.toolClass === 'shell' &&
        !same(a, b) &&
        shellKind(cmdOf(b)) !== 'mutating' &&
        shellKind(cmdOf(a)) === 'mutating'
      ) {
        continue;
      }
      // A related success that isn't A (`npm run db:up` for `npm run test`) is a step, not the
      // resolution, when A itself succeeds later: that is a prerequisite, not a variant.
      if (
        b.action.outcome === 'ok' &&
        !same(a, b) &&
        laterSame(
          acts,
          k + 1,
          a.episode + 1,
          (x) => inReach(x) && x.action.outcome === 'ok' && same(a, x),
        )
      ) {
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
            (x) => x.action.stream === a.action.stream && x.action.outcome === 'ok' && !same(a, x),
          )
      : [];
    // A step before the last failure of A was tried and A still failed the same way: refuted, it
    // is not R (`pnpm install`, fail, `docker compose up -d`, ok: R is the compose step alone).
    // A step after A failed another way fixed that failure (`docker compose up -d`, A fails with
    // a registry timeout, `pnpm store prune`, ok: R is the compose step alone).
    const cut = otherFail < 0 ? Number.POSITIVE_INFINITY : (acts[otherFail] as Act).callPos;
    const steps = between.filter(
      (x) => mutating(x, a) && x.callPos > (acts[lastFail] as Act).callPos && x.callPos < cut,
    );
    let kind: ResolutionKind;
    let rSteps: Act[] = [];
    let key: string | null = null;
    let diff: string | null = null;
    if (excluded || (b && treatedByTwice(ivs, acts, i, j))) kind = 'excluded';
    else if (!b) kind = 'unresolved';
    else if (between.some((x) => x.action.toolClass === 'edit' || x.action.toolClass === 'write')) {
      kind = 'code-change';
    } else if (steps.length > MAX_PREREQ_STEPS) kind = 'exploration';
    else if (humanInstructed(a, b, steps, openers[a.episode + 1])) {
      // The user named the fix and the outcome confirmed it. When it has a prerequisite's shape
      // (steps, then the same A) or a small variant's (A changed by a few tokens, nothing before
      // it), it is that kind, with the same identity as the fix found without help; anything
      // else stays human-instructed.
      const d = same(a, b) || steps.length ? null : variantDiff(a, b);
      if (same(a, b) && steps.length > 0) {
        kind = 'prerequisite';
        rSteps = steps;
      } else if (d && !dropsOperand(d) && d.split(' ').length <= MAX_VARIANT_TOKENS) {
        kind = 'variant';
        rSteps = [b];
        diff = d;
        key = d;
      } else {
        kind = 'human-instructed';
        rSteps = [...steps.filter((x) => x.episode > a.episode), ...(same(a, b) ? [] : [b])];
      }
      if (kind !== 'variant') key = rSteps.map((x) => x.action.cmdNorm ?? '').join(' && ');
    } else if (b.episode !== a.episode) {
      kind = 'unresolved'; // only a human instruction may bridge a user message
    } else if (!same(a, b)) {
      diff = variantDiff(a, b);
      // After mutating steps the change isn't shown to be the fix (it may be the steps), and a
      // dropped or added segment is a change no token diff shows: neither is a clean variant.
      // So is a success that drops what A operates on without a replacement (`pnpm jest
      // --clearCache` after `pnpm jest src/auth`): another command, not A changed.
      if (steps.length > 0 || diff === null || dropsOperand(diff)) kind = 'exploration';
      else if (diff === '') kind = 'path-fix';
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
      rSteps = [
        ...steps,
        ...between.filter((x) => x.callPos > last.callPos && x.callPos < cut && isSleep(x)),
      ];
      key = rSteps.map((x) => x.action.cmdNorm ?? '').join(' && ');
    }

    // Earlier in the episode, before the step: tool output that could have suggested it, and
    // files written (executing one of those is remote execution, LEARNING_MODEL §2).
    const earlier = (x: Act) =>
      acts.filter((y) => y.episode >= a.episode && y.resultPos < x.callPos);
    const seen = b ? earlier(b).flatMap((x) => (x.seen === null ? [] : [x.seen])) : [];
    const endPos = b ? b.resultPos : epOf.lastIndexOf(a.episode);
    const window = evs.slice(a.callPos, endPos + 1).filter((e) => e.stream === a.action.stream);
    let safety = resolutionSafety(
      rSteps.map((x) => {
        const written = new Set(earlier(x).flatMap((y) => y.writes));
        return {
          cmdNorm: x.action.cmdNorm,
          unsafe:
            x.unsafe ||
            x.runs.some((r) => written.has(r)) ||
            (x.runs.length > 0 && written.has(ANY)),
          shell: x.action.toolClass === 'shell',
        };
      }),
      seen,
    );
    // A variant's lesson is its added tokens: output that printed them taught it.
    const added = kind === 'variant' ? (diff ?? '').split(' ').filter((t) => t[0] === '+') : [];
    const taught = added.map((t) => t.slice(1));
    if (safety === 'safe' && tokensIn(taught, seen)) safety = 'read-suggested';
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
      safety,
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

const ANY = digest(ANY_FILE);
const QUIET = new Set(['shadow', 'holdout', 'probe-absent']);

/** Twice acted inside the chain from failure i to resolution j: a censored attempt, or one of its
 * interventions on a call of the chain or between them. Following Twice's own hint is not new
 * evidence for it (THREAT_MODEL "Twice confirms itself"). */
function treatedByTwice(
  ivs: { p: number; ref: string }[],
  acts: Act[],
  i: number,
  j: number,
): boolean {
  const a = acts[i] as Act;
  const b = acts[j] as Act;
  const chain = acts.slice(i, j + 1).filter((x) => x.action.stream === a.action.stream);
  if (chain.some((x) => x.action.censored)) return true;
  const calls = new Set(chain.map((x) => x.action.eventId));
  // Shadow, holdout and probe-absent interventions delivered nothing: they don't treat the chain.
  // ponytail: mode is read from the payload (Twice's own event, not user text); a purged
  // intervention reads as live, the conservative side. Freeze it into features if that matters.
  return ivs.some(({ p, ref }) => (p >= a.callPos && p <= b.resultPos) || calls.has(ref));
}

/** Some act from `from` on, up to episode `last`, matches (acts are in episode order). */
function laterSame(acts: Act[], from: number, last: number, ok: (x: Act) => boolean): boolean {
  for (let k = from; k < acts.length && (acts[k] as Act).episode <= last; k++) {
    if (ok(acts[k] as Act)) return true;
  }
  return false;
}

/** A human message came between failure and success, and the success (or a step after the
 * message) uses a word from it that the failed action didn't have. */
function humanInstructed(a: Act, b: Act, steps: Act[], message: Event | undefined): boolean {
  if (!message || b.episode !== a.episode + 1) return false;
  const said = new Set(strs(feats(message).userTokens));
  const had = new Set(actTokens(a));
  return [b, ...steps.filter((x) => x.episode === b.episode)].some((x) =>
    actTokens(x).some((t) => said.has(t) && !had.has(t)),
  );
}

// ---------------------------------------------------------------------------------------------
// Cost and outcome.

// Incident windows overlap (an unresolved one runs to the episode's end): parse each ts once.
const parsed = new WeakMap<Event, number>();
function msOf(e: Event): number {
  let t = parsed.get(e);
  if (t === undefined) {
    t = Date.parse(ltsOf(e));
    parsed.set(e, t);
  }
  return t;
}

function costOf(evs: Event[], acts: Act[], retries: number): Cost {
  const perMessage = new Map<string, number>();
  // One human act can show up as a rejected result and an interrupt line (Claude Code writes
  // both): between two tool calls, count the larger of the two, not their sum.
  let interventions = 0;
  let rejected = 0;
  let interrupts = 0;
  const settle = () => {
    interventions += Math.max(rejected, interrupts);
    rejected = 0;
    interrupts = 0;
  };
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const e of evs) {
    const t = msOf(e);
    if (Number.isFinite(t)) {
      lo = Math.min(lo, t);
      hi = Math.max(hi, t);
    }
    if (e.kind === 'tool_call' || e.kind === 'user_message') settle();
    if (e.kind === 'interrupt') interrupts++;
    if (e.kind === 'tool_result' && feats(e).outcome === 'rejected') rejected++;
    if (e.kind !== 'usage') continue;
    const f = feats(e);
    const tokens =
      typeof f.tokens === 'number' && Number.isFinite(f.tokens) && f.tokens > 0 ? f.tokens : 0;
    // Usage is repeated on every content-block line of a message: keep the max per message.
    const key = str(f.messageId) ?? e.id;
    perMessage.set(key, Math.max(perMessage.get(key) ?? 0, tokens));
  }
  settle();
  let tokens = 0;
  for (const v of perMessage.values()) tokens += v;
  return {
    tokens: Math.round(tokens),
    toolCalls: acts.length,
    retries,
    wallMs: hi >= lo ? hi - lo : 0,
    interventions,
    diffChars: acts.reduce((n, a) => n + (a.action.outcome === 'ok' ? a.diffChars : 0), 0),
  };
}

const GIT_COMMIT = /\bgit\s+(?:-\S+\s+)*commit\b/;
const REVERT =
  /\bgit\s+(?:revert\b|reset\s+(?:\S+\s+)*--hard\b|checkout\s+(?:\S+\s+)?--\s|restore\s+(?!--staged))/;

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
    if (a.action.toolClass !== 'shell' || !TEST_RUNNER.test(cmdOf(a))) continue;
    if (a.action.outcome === 'fail' || a.testFailed) testFailed = true;
    else if (a.action.outcome === 'ok' && testFailed) testsPass = true;
  }
  if (testsPass) signals.push('tests-pass-after-failure');
  const shellOk = acts.filter((a) => a.action.toolClass === 'shell' && a.action.outcome === 'ok');
  if (shellOk.some((a) => GIT_COMMIT.test(cmdOf(a)))) signals.push('git-commit');
  // Frozen at ingest (features.messageFeatures), so a purge of the reply can't flip the outcome.
  const reply = feats(next);
  if (reply.ack === true) signals.push('user-ack');
  if (evs.some((e) => e.kind === 'interrupt')) signals.push('interrupt');
  if (reply.correction === true) signals.push('correction');
  if (shellOk.some((a) => REVERT.test(cmdOf(a)))) signals.push('revert');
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
