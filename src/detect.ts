// Per-stream detection: failure episodes (and how the agent recovered), corrections, waste counters.

import { basename } from 'node:path';
import type { Stream, ToolCall, ToolResult } from './scan-events.ts';
import { commandKey, commandTokens, errorLine, jaccard, normalize, tokenDiff } from './text.ts';

// Only variant, prerequisite and other-tool recoveries can become lessons; the rest are task-specific.
export type RecoveryKind =
  | 'variant'
  | 'prerequisite'
  | 'other-tool'
  | 'path-fix'
  | 'rewrite'
  | 'retry'
  | 'code-change';

export interface Episode {
  sessionId: string;
  ts: string;
  cwd?: string;
  sidechain: boolean;
  tool: string;
  /** Normalized failure signature, e.g. "Bash(git checkout): fatal: ...". */
  signature: string;
  recovery?: { kind: RecoveryKind; fix: string };
  /** Cost-weighted tokens of the responses spent on this failure. An upper bound. */
  tokens: number;
  testRun: boolean;
  /** Ids of the failing call, its result, and the recovering call. */
  eventIds: string[];
}

export interface Correction {
  sessionId: string;
  ts: string;
  cwd?: string;
  eventId: string;
  text: string;
}

export interface Signals {
  sessionId: string;
  sidechain: boolean;
  episodes: Episode[];
  corrections: Correction[];
  toolCalls: number;
  errors: number;
  rejections: number;
  interrupts: number;
  /** Re-ran the exact command that had just failed. */
  blindRetries: number;
  tokens: number;
}

const LOOKAHEAD = 10;
const MAX_VARIANT_CHANGES = 4;
const DENIED =
  /denied by the Claude Code auto mode classifier|Permission for this action was denied/i;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const COST_WINDOW = 5;
const TEST_RUNNER =
  /\b(?:(?:pnpm|npm|yarn|bun)(?: run)? test|vitest|jest|pytest|go test|cargo test|node --test)\b/;
const TEST_FAILED = /\d+ (?:failed|failing)|\bFAIL\b|failures?:/i;
const CORRECTION =
  /^(?:no\b|nope\b|wrong\b|stop\b|undo\b|revert\b|don'?t\b|do not\b|never\b|always\b|why (?:did|are|is|would) you|still (?:broken|failing|not)|i (?:said|told you|already|asked)|that'?s not|not what i|please (?:don'?t|stop)|you (?:forgot|didn'?t|missed|broke))/i;

export function isCorrection(text: string): boolean {
  return CORRECTION.test(text.trim().slice(0, 300));
}

const commandOf = (c: ToolCall): string | undefined =>
  c.tool === 'Bash' && typeof c.input.command === 'string' ? c.input.command : undefined;

const isSimple = (c: string | undefined): c is string =>
  c !== undefined && c.length <= 120 && !/[\n|]|\b(?:for|while|if)\b/.test(c);

const targetOf = (c: ToolCall): string | undefined => {
  const t = c.input.file_path ?? c.input.path ?? c.input.notebook_path ?? c.input.url;
  return typeof t === 'string' ? t : undefined;
};

function related(a: ToolCall, b: ToolCall): boolean {
  if (a.tool !== b.tool) return false;
  const ca = commandOf(a);
  const cb = commandOf(b);
  if (ca !== undefined && cb !== undefined) {
    const ta = commandTokens(ca);
    const tb = commandTokens(cb);
    return ta[0] === tb[0] && jaccard(new Set(ta), new Set(tb)) >= 0.5;
  }
  const ta = targetOf(a);
  const tb = targetOf(b);
  // Same file found at another path counts: the agent guessed the path wrong.
  return ta === tb || (ta !== undefined && tb !== undefined && basename(ta) === basename(tb));
}

const READ_ONLY = /^(?:cat|head|tail|less|grep|rg|ls|find|wc|nl|stat|tree|sed|awk)$/;

/** Name a helping call by what it did: read-only shell counts as Read, other shell by its program. */
const actionOf = (c: ToolCall): string => {
  const cmd = commandOf(c);
  if (cmd === undefined) return c.tool;
  const tokens = commandTokens(cmd);
  const program = basename(tokens[0] ?? '');
  if (READ_ONLY.test(program) && !tokens.includes('-i')) return 'Read';
  return `${c.tool}(${commandKey(normalize(cmd, 200))})`;
};

export function signatureOf(call: ToolCall, result: ToolResult): string {
  const cmd = commandOf(call);
  const where = cmd === undefined ? call.tool : `${call.tool}(${commandKey(normalize(cmd, 200))})`;
  return `${where}: ${normalize(errorLine(result.text))}`;
}

export function detect(stream: Stream): Signals {
  const { events } = stream;
  const results = new Map<string, ToolResult>();
  const position = new Map<string, number>();
  events.forEach((e, i) => {
    position.set(e.id, i);
    if (e.kind === 'tool_result') results.set(e.callId, e);
  });
  const calls = events.filter((e): e is ToolCall => e.kind === 'tool_call');
  const usageAfter = (from: number, to: number, max: number) => {
    let sum = 0;
    let n = 0;
    for (let i = from; i < events.length && i <= to && n < max; i++) {
      const e = events[i];
      if (e?.kind === 'usage') {
        sum += e.tokens;
        n++;
      }
    }
    return Math.round(sum);
  };

  const signals: Signals = {
    sessionId: events[0]?.sessionId ?? stream.file,
    sidechain: events[0]?.sidechain ?? false,
    episodes: [],
    corrections: [],
    toolCalls: calls.length,
    errors: 0,
    rejections: 0,
    interrupts: 0,
    blindRetries: 0,
    tokens: Math.round(events.reduce((s, e) => s + (e.kind === 'usage' ? e.tokens : 0), 0)),
  };

  for (const e of events) {
    if (e.kind === 'interrupt') signals.interrupts++;
    if (e.kind === 'tool_result' && e.outcome === 'rejected') signals.rejections++;
    if (e.kind === 'user_text' && isCorrection(e.text)) {
      const c: Correction = { sessionId: e.sessionId, ts: e.ts, eventId: e.id, text: e.text };
      if (e.env.cwd) c.cwd = e.env.cwd;
      signals.corrections.push(c);
    }
  }

  const covered = new Set<number>();
  calls.forEach((call, i) => {
    const result = results.get(call.callId);
    if (result?.outcome !== 'error') return;
    signals.errors++;
    const cmd = commandOf(call);
    const prev = calls
      .slice(Math.max(0, i - 6), i)
      .filter((c) => commandOf(c) === cmd && results.get(c.callId)?.outcome === 'error');
    if (cmd !== undefined && prev.length) signals.blindRetries++;
    if (covered.has(i)) return; // part of an earlier episode's retry chain

    const signature = signatureOf(call, result);
    const denied = DENIED.test(result.text);
    let recovery: Episode['recovery'];
    let end = events.length;
    const ids = [call.id, result.id];
    // Learned rules may only narrow what an agent can do: how it got past a denial is never a lesson.
    for (let j = i + 1; !denied && j < Math.min(calls.length, i + 1 + LOOKAHEAD); j++) {
      const next = calls[j] as ToolCall;
      if (!related(call, next)) continue;
      const r = results.get(next.callId);
      if (r?.outcome === 'error') {
        if (signatureOf(next, r) === signature) covered.add(j);
        continue;
      }
      if (r?.outcome !== 'ok') break;
      recovery = recoveryOf(call, next, calls.slice(i + 1, j), results);
      end = position.get(next.id) ?? end;
      ids.push(next.id);
      break;
    }

    const episode: Episode = {
      sessionId: call.sessionId,
      ts: call.ts,
      sidechain: call.sidechain,
      tool: call.tool,
      signature,
      // Recovered: the responses until the fix (max 5). Not recovered: only the response to the error.
      tokens: usageAfter(position.get(call.id) ?? 0, end, recovery ? COST_WINDOW : 1),
      testRun: cmd !== undefined && TEST_RUNNER.test(cmd) && TEST_FAILED.test(result.text),
      eventIds: ids,
    };
    if (call.env.cwd) episode.cwd = call.env.cwd;
    if (recovery) episode.recovery = recovery;
    signals.episodes.push(episode);
  });
  return signals;
}

function recoveryOf(
  failed: ToolCall,
  succeeded: ToolCall,
  between: ToolCall[],
  results: Map<string, ToolResult>,
): Episode['recovery'] {
  const a = commandOf(failed);
  const b = commandOf(succeeded);
  const diff = a !== undefined && b !== undefined ? tokenDiff(a, b) : '';
  if (diff) {
    // A small, specific change is a learnable fix; rewriting the whole command is not.
    return diff.split(' ').length <= MAX_VARIANT_CHANGES
      ? { kind: 'variant', fix: diff }
      : { kind: 'rewrite', fix: 'rewrote the command' };
  }
  const helped = between.filter(
    (c) => results.get(c.callId)?.outcome === 'ok' && !related(failed, c),
  );
  if (a !== undefined) {
    if (helped.some((c) => EDIT_TOOLS.has(c.tool))) {
      return { kind: 'code-change', fix: 'changed code' };
    }
    // Precision over recall: only the exact same command succeeding after one simple setup step.
    const setup = helped.map(commandOf).findLast(isSimple);
    return a.trim() === b?.trim() && setup
      ? { kind: 'prerequisite', fix: `run first: ${normalize(setup, 80)}` }
      : { kind: 'retry', fix: 'retry' };
  }
  const ta = targetOf(failed);
  const tb = targetOf(succeeded);
  if (ta !== undefined && tb !== undefined && ta !== tb) return { kind: 'path-fix', fix: 'path' };
  if (!helped.length) return { kind: 'retry', fix: 'retry' };
  // The last helping action is the one that unblocked it; earlier ones are usually exploration.
  return { kind: 'other-tool', fix: `${actionOf(helped.at(-1) as ToolCall)} first` };
}
