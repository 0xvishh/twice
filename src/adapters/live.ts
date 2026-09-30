// Live adapter core, shared by `twice proxy` (runtime mcp) and the SDK (runtime sdk): Twice sits in
// the call path itself, so the calls and their results are observed, not relayed by the agent.
// A call and its result become canonical events (agent-action, observed-outcome) on the proxy's or
// SDK's channel; gate() builds decide()'s input and reuses decide() unchanged, so the pre-call
// deny, the post-failure hint and the session-start brief are the hook's own decisions. The
// workspace is a declared namespace (`--workspace`), not cwd. Learning happens at end(), as at a
// hook's Stop: derive, then the snapshot.
//
// Fail open: any error leaves the call as it was (no deny, no lines) and loses only its record.

import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { Channel, Event } from '../events.ts';
import { FEAT_VER } from '../events.ts';
import { callFeatures, messageFeatures, resultFeatures } from '../features.ts';
import { writeSnapshot } from '../hook.ts';
import {
  type DeclaredProbe,
  decide,
  type Probe,
  type ProbeResult,
  realProbe,
} from '../intervene/index.ts';
import { deriveIncremental } from '../knowledge/index.ts';
import { defaultLedgerPath, type Ledger, openLedger } from '../ledger/index.ts';

/** A lock another writer holds is waited for this long, then the record is dropped (fail open). */
const BUSY_MS = 250;
const SAFE_ID = /^[\w.-]{1,128}$/;

export interface LiveOptions {
  /** Declared workspace key: lessons are per (workspace, runtime); e.g. `support-prod`. */
  workspace: string;
  runtime: 'mcp' | 'sdk';
  /** Default: $TWICE_HOME/twice.db. */
  ledgerPath?: string;
  /** An already open ledger (the lab shares one); closed by its owner, not by close(). */
  ledger?: Ledger;
  /** Where local probes look (a tool's binary, a .env file); default process.cwd(). */
  cwd?: string;
  /** The clock (ISO); default the wall clock. The lab passes its simulated one. */
  now?: () => string;
  /** Environment probes; default decide()'s real ones. */
  probe?: (p: Probe) => ProbeResult;
  /** Recorded as the event's agent, e.g. `mcp@crm`. */
  agent?: string;
  /** Checks the user declared (the caller runs them: probesFor(), then gate() with the answers). */
  declared?: DeclaredProbe[];
  /** Also the checks Twice learned here (LEARNING_MODEL §7): read-only calls the caller then
   * makes itself, so only where the operator opts in (the proxy's `--learn-checks`). */
  learnChecks?: boolean;
}

/** A learned check: what to call and what in its answer means the condition holds. */
export interface LearnedProbe extends DeclaredProbe {
  call: { tool: string; args: Record<string, unknown> };
  /** A regex over the answer text. */
  present: string;
}

const reEscape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface Gate {
  /** The call's id: pass it to result(). */
  id: string;
  /** Set when Twice denies the call: the text to return instead of running it. */
  deny?: string;
}

export interface LiveSession {
  readonly id: string;
  /** Session-start lines: user instructions, facts, proactive lessons for this workspace (only
   * those about tools named with `scope`, when given: a proxy fronts one server). */
  start(scope?: string): string[];
  /** A user message. `attested`: the host vouches the user typed it (user authority); otherwise
   * it is unattested (a candidate only). Returns prompt-time lines. */
  user(text: string, attested: boolean): string[];
  /** The declared checks that could decide this call: a lesson here is about its action and the
   * check's cause. Run them, then pass the answers to gate(). */
  probesFor(tool: string, input: Record<string, unknown>): DeclaredProbe[];
  /** Before a call runs: decide() may deny it. The call is recorded either way. `answers`: the
   * declared checks' results by id (present: the condition holds for this call). */
  gate(tool: string, input: Record<string, unknown>, answers?: Record<string, ProbeResult>): Gate;
  /** The observed result of a gated call. Returns lines to add to a failing result (a hint). */
  result(id: string, r: { ok: boolean; text: string }): string[];
  /** Session over: derive what it taught (idempotent). */
  end(): void;
}

export interface Live {
  ledger: Ledger;
  session(id: string): LiveSession;
  close(): void;
}

const hex = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** A tool as Twice keys it: `mcp__<server>__<tool>`, so MCP and SDK tools share features (tool
 * class mcp: their error text is never harness text, THREAT_MODEL) and action keys (`mcp:crm/refund`). */
export function toolName(server: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^\w.-]+/g, '_').slice(0, 64) || '_';
  return `mcp__${clean(server)}__${clean(tool)}`;
}

export function openLive(o: LiveOptions): Live {
  const ledger = o.ledger ?? openLedger(o.ledgerPath ?? defaultLedgerPath(), BUSY_MS);
  const channel: Channel = o.runtime === 'mcp' ? 'proxy' : 'sdk';
  const now = () => o.now?.() ?? new Date().toISOString();
  const cwd = o.cwd ?? process.cwd();
  const workspace = o.workspace;

  /** The declared checks, and the learned ones where the operator opted in (read per call: a
   * derivation may have learned one since). */
  const checks = (): DeclaredProbe[] => {
    if (!o.learnChecks) return o.declared ?? [];
    let rows: Record<string, unknown>[] = [];
    try {
      rows = ledger.db
        .prepare(
          `SELECT c.lesson_id, c.tool, c.args, c.field, c.value, l.action_key, l.cause_class,
           l.cause_detail FROM checks c JOIN lessons l ON l.id = c.lesson_id
           WHERE c.workspace = ? ORDER BY c.lesson_id, c.tool`,
        )
        .all(workspace);
    } catch {
      return o.declared ?? []; // nothing derived yet
    }
    const learned = rows.map((r): LearnedProbe => {
      const [field, value, tool] = [String(r.field), String(r.value), String(r.tool)];
      const server = /^mcp:([^/]+)\//.exec(String(r.action_key))?.[1] ?? '';
      return {
        id: `learned:${String(r.lesson_id)}:${tool}`,
        when: String(r.action_key),
        ...(r.cause_class ? { cause: String(r.cause_class) } : {}),
        ...(r.cause_detail ? { detail: String(r.cause_detail) } : {}),
        how: `${server}/${tool}, ${field} = ${value} (a check Twice learned here)`,
        call: { tool, args: JSON.parse(String(r.args)) as Record<string, unknown> },
        present: `"${reEscape(field)}"\\s*:\\s*"?${reEscape(value)}"?(?=[\\s,}])`,
      };
    });
    return [...(o.declared ?? []), ...learned];
  };

  const append = (events: Event[], at: string) => {
    try {
      if (events.length) ledger.append(events, { now: at });
    } catch {
      // locked past BUSY_MS or refused: the decision stands, its record is lost (fail open)
    }
  };

  return {
    ledger,
    close() {
      if (!o.ledger) ledger.close();
    },
    session(sid: string): LiveSession {
      if (!SAFE_ID.test(sid)) throw new TypeError('twice: a session id is [\\w.-]{1,128}');
      // Ids stay unique if a host reuses a session id after a restart, and across the proxies of
      // one client, which share its session.
      const tag = hex(sid, now(), o.agent ?? '').slice(0, 8);
      let seq = 0;
      const calls = new Map<string, { tool: string; input: Record<string, unknown> }>();
      const base = {
        sessionId: sid,
        stream: 'main',
        runtime: o.runtime,
        channel,
        workspace,
        sidechain: false,
        featVer: FEAT_VER,
        ...(o.agent ? { agent: o.agent } : {}),
      } as const;
      const hook = (
        event: string,
        extra: Record<string, unknown>,
        at: string,
        scope?: string,
        answers: Record<string, ProbeResult> = {},
      ) => {
        const probe = (p: Probe): ProbeResult =>
          p.kind === 'declared' ? answers[p.id] : (o.probe ?? realProbe)(p);
        const { output, events } = decide(
          ledger.db,
          { hook_event_name: event, session_id: sid, cwd, ...extra },
          {
            now: at,
            runtime: o.runtime,
            workspace,
            probe,
            ...(scope ? { scope } : {}),
            ...(o.declared?.length || o.learnChecks ? { declared: checks() } : {}),
          },
        );
        // decide() speaks as the hook; here Twice speaks on the proxy's or SDK's channel.
        const out = events.map((e) => (e.kind === 'intervention' ? { ...e, channel } : e));
        const spec = output?.hookSpecificOutput as Record<string, unknown> | undefined;
        return { spec: spec ?? {}, events: out };
      };
      const lines = (spec: Record<string, unknown>) =>
        typeof spec.additionalContext === 'string' && spec.additionalContext
          ? spec.additionalContext.split('\n')
          : [];
      let ended = false;

      return {
        id: sid,
        start(scope) {
          try {
            const at = now();
            const r = hook('SessionStart', { source: 'startup' }, at, scope);
            append(r.events, at);
            return lines(r.spec);
          } catch {
            return [];
          }
        },
        user(text, attested) {
          try {
            const at = now();
            const r = hook('UserPromptSubmit', { prompt: text }, at);
            // The prompt event decide() builds carries the user's authority: kept only when the
            // host attests it; otherwise it is the host's unattested copy (a candidate at most),
            // and "noted" would promise a policy it can't form.
            const events = r.events.map((e) =>
              e.kind !== 'user_message'
                ? e
                : attested
                  ? { ...e, channel: 'sdk-user' as const }
                  : {
                      ...e,
                      channel,
                      provenance: 'user-said-unattested' as const,
                      features: messageFeatures(text),
                    },
            );
            append(events, at);
            return lines(r.spec).filter((l) => attested || !/\bTwice: noted —/.test(l));
          } catch {
            return [];
          }
        },
        probesFor(tool, input) {
          const key = callFeatures(tool, input).actionKey;
          const mine = checks().filter((d) => d.when === key);
          if (!mine.length) return [];
          try {
            const has = ledger.db.prepare(
              `SELECT 1 FROM lesson_cells c JOIN lessons l ON l.id = c.lesson_id
               WHERE c.workspace = ? AND l.action_key = ? AND (? IS NULL OR l.cause_class = ?)
               AND (? IS NULL OR l.cause_detail = ?) LIMIT 1`,
            );
            return mine.filter((d) => {
              const [cause, detail] = [d.cause ?? null, d.detail ?? null];
              return has.get(workspace, d.when, cause, cause, detail, detail) !== undefined;
            });
          } catch {
            return []; // nothing derived yet
          }
        },
        gate(tool, input, answers = {}) {
          const id = `${tag}-${seq++}`;
          const at = now();
          calls.set(id, { tool, input });
          const call: Event = {
            ...base,
            id: `${o.runtime}:${sid}:call:${id}`,
            ts: at,
            actor: 'agent',
            kind: 'tool_call',
            provenance: 'agent-action',
            features: callFeatures(tool, input),
            payload: { input },
          };
          try {
            const r = hook(
              'PreToolUse',
              { tool_name: tool, tool_input: input, tool_use_id: id },
              at,
              undefined,
              answers,
            );
            const reason =
              r.spec.permissionDecision === 'deny' ? r.spec.permissionDecisionReason : '';
            if (typeof reason === 'string' && reason) {
              // The deny is the attempt's result: Twice's own, censored at ingest (never evidence).
              append([call, ...r.events, resultEvent(id, call, reason, false)], at);
              calls.delete(id);
              return { id, deny: reason };
            }
            append([call, ...r.events], at);
          } catch {
            append([call], at);
          }
          return { id };
        },
        result(id, r) {
          const c = calls.get(id);
          if (!c) return [];
          calls.delete(id);
          const at = now();
          const call = { features: callFeatures(c.tool, c.input) } as Event;
          const ev = resultEvent(id, call, r.text, r.ok);
          try {
            const out = hook(
              r.ok ? 'PostToolUse' : 'PostToolUseFailure',
              {
                tool_name: c.tool,
                tool_input: c.input,
                tool_use_id: id,
                ...(r.ok ? { tool_response: r.text } : { error: r.text, is_interrupt: false }),
              },
              at,
            );
            append([ev, ...out.events], at);
            return r.ok ? [] : lines(out.spec);
          } catch {
            append([ev], at);
            return [];
          }
        },
        end() {
          if (ended) return;
          ended = true;
          try {
            // Nothing waits on this but the session's own end: it may wait for the lock.
            if (!o.ledger) ledger.db.exec('PRAGMA busy_timeout = 10000');
            // As the hook's deriveNow, synchronously: the next session sees what this one taught.
            deriveIncremental(ledger);
            // The hook's PreToolUse snapshot, next to a ledger this adapter opened itself.
            if (!o.ledger) writeSnapshot(ledger.db, dirname(o.ledgerPath ?? defaultLedgerPath()));
          } catch {
            // fail open
          }
        },
      };

      function resultEvent(id: string, call: Event, text: string, ok: boolean): Event {
        return {
          ...base,
          id: `${o.runtime}:${sid}:result:${id}`,
          ts: now(),
          actor: 'tool',
          kind: 'tool_result',
          provenance: 'observed-outcome',
          refCallId: `${o.runtime}:${sid}:call:${id}`,
          features: resultFeatures(call.features, text, !ok, cwd),
          payload: { text },
        };
      }
    },
  };
}
