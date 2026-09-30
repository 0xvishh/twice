// The TypeScript SDK: Twice inside an agent you build yourself (a support bot, an ops bot, any
// tool-calling loop). The host app is the call path, so Twice observes each tool's real outcome
// and can deny a call before it runs, as a hook does (src/adapters/live.ts, runtime `sdk`).
//
//   const twice = openTwice({ workspace: 'support-prod' });
//   const s = twice.session(conversationId);
//   system += s.context().join('\n');                     // the brief, for the system prompt
//   system += s.user(text, { attested: true }).join('\n'); // the user's turn (you vouch for it)
//   const refund = s.guard('crm/refund', crm.refund);      // pre-call gate + observed outcome
//   try { out = await refund(args) } catch (e) { toolResult = String(e.message) } // deny or failure
//   s.end();                                               // learning happens here
//
// Trust: `attested: true` gives the text the user's authority (an instruction becomes an active
// policy), so pass it only for what your user typed, never for model output or fetched text; the
// host app is the trust boundary, as the prompt hook is for Claude Code (THREAT_MODEL). Tool output
// is never authority. Python agents: run their MCP tools through `twice proxy`.

import { type LiveOptions, type LiveSession, openLive, toolName } from './adapters/live.ts';
import { callFeatures } from './features.ts';
import type { ProbeResult } from './intervene/index.ts';

/** A declared check's answer: within PROBE_MS, and a throw is unknown (fail open). */
async function ask(p: SdkProbe, args: Record<string, unknown>): Promise<ProbeResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await Promise.race([
      Promise.resolve().then(() => p.check(args)),
      new Promise<undefined>((done) => {
        timer = setTimeout(() => done(undefined), PROBE_MS);
      }),
    ]);
    return r === true ? 'present' : r === false ? 'absent' : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** A check you declare for a condition no failure text can prove, run before a call Twice would
 * deny or speak about: `check` sees the call's arguments and says whether the condition holds
 * (true), does not (false), or can't tell (undefined). Read-only, yours: never from error text. */
export interface SdkProbe {
  /** The tool it guards, as guard() names it: `server/tool` or `tool`. */
  when: string;
  /** Only for lessons with this cause class (and detail), e.g. `auth`, `account_suspended`. */
  cause?: string;
  detail?: string;
  /** What it checks, in Twice's words (default: the tool). */
  name?: string;
  check: (args: Record<string, unknown>) => boolean | undefined | Promise<boolean | undefined>;
}

export interface TwiceOptions extends Omit<LiveOptions, 'runtime' | 'declared'> {
  probes?: SdkProbe[];
}

/** A declared check gets this long; past it the answer is unknown (nothing is denied). */
const PROBE_MS = 1000;

/** Thrown by a guarded tool that Twice denied. Its message is what the model should see. */
export class TwiceDenied extends Error {
  override name = 'TwiceDenied';
}

export interface GuardOptions<R> {
  /** A returned value that is really a failure: its error text, else undefined (default: never). */
  failed?: (result: R) => string | undefined;
  /** Twice's hint for a returned failure (a thrown one carries it in its message). */
  onHint?: (lines: string[]) => void;
}

export interface TwiceSession {
  readonly id: string;
  /** Lines for the system prompt: the user's instructions, facts, proactive lessons here. Once
   * per session (later calls return the same lines). */
  context(): string[];
  /** The user's turn. Returns lines to add to this turn's context. */
  user(text: string, o: { attested: boolean }): string[];
  /**
   * Wrap a tool: before each call Twice may deny it (throws TwiceDenied, the call never runs);
   * after it, the outcome is observed. A tool that throws is a failure: the error's message gets
   * Twice's hint appended (also on `err.twice`) and is rethrown. `name` is `server/tool` or `tool`.
   */
  guard<A extends Record<string, unknown>, R>(
    name: string,
    fn: (args: A) => R | Promise<R>,
    o?: GuardOptions<R>,
  ): (args: A) => Promise<R>;
  /** The session is over: what it taught is derived now. */
  end(): void;
}

export interface Twice {
  session(id: string): TwiceSession;
  close(): void;
}

const MAX_TEXT = 8192;

/** An error as text the cause rules read: HTTP status, name, message, explicit code. */
export function errorText(e: unknown): string {
  if (!(e instanceof Error) && (typeof e !== 'object' || e === null)) return String(e);
  const x = e as Record<string, unknown> & { message?: unknown; name?: unknown };
  const status = [
    x.status,
    x.statusCode,
    (x.response as Record<string, unknown> | undefined)?.status,
  ].find((v) => typeof v === 'number' && v >= 100 && v < 600);
  const code = typeof x.code === 'string' || typeof x.code === 'number' ? String(x.code) : '';
  const name = typeof x.name === 'string' && x.name !== 'Error' ? `${x.name}: ` : '';
  return [
    status === undefined ? '' : `HTTP ${status} `,
    name,
    typeof x.message === 'string' ? x.message : '',
    code ? ` (code: ${code})` : '',
  ]
    .join('')
    .trim();
}

const asText = (v: unknown): string => {
  try {
    return (typeof v === 'string' ? v : (JSON.stringify(v) ?? '')).slice(0, MAX_TEXT);
  } catch {
    return '';
  }
};

const keyOf = (name: string) => {
  const [server, tool] = name.includes('/') ? name.split('/', 2) : ['app', name];
  return toolName(server ?? 'app', tool ?? name);
};

export function openTwice(o: TwiceOptions): Twice {
  const probes = (o.probes ?? []).map((p, i) => ({ ...p, id: `sdk${i}` }));
  const declared = probes.map((p) => ({
    id: p.id,
    when: callFeatures(keyOf(p.when), {}).actionKey ?? '',
    ...(p.cause ? { cause: p.cause } : {}),
    ...(p.detail ? { detail: p.detail } : {}),
    how: p.name ?? p.when,
  }));
  const { probes: _, ...rest } = o;
  const live = openLive({ ...rest, runtime: 'sdk', declared });
  return {
    close: () => live.close(),
    session(id: string): TwiceSession {
      const s: LiveSession = live.session(id);
      let brief: string[] | undefined;
      return {
        id,
        context: () => {
          brief ??= s.start();
          return brief;
        },
        user: (text, u) => s.user(text, u.attested === true),
        guard(name, fn, g = {}) {
          const key = keyOf(name);
          return async (args) => {
            const answers: Record<string, ProbeResult> = {};
            for (const d of s.probesFor(key, args)) {
              const p = probes.find((x) => x.id === d.id);
              if (p) answers[d.id] = await ask(p, args);
            }
            const gate = s.gate(key, args, answers);
            if (gate.deny) throw new TwiceDenied(gate.deny);
            let result: Awaited<ReturnType<typeof fn>>;
            try {
              result = await fn(args);
            } catch (e) {
              const hint = s.result(gate.id, { ok: false, text: errorText(e) });
              if (hint.length && e instanceof Error) {
                e.message = `${e.message}\n${hint.join('\n')}`;
                (e as Error & { twice?: string[] }).twice = hint;
              }
              throw e;
            }
            let bad: string | undefined;
            try {
              bad = g.failed?.(result);
            } catch {
              bad = undefined;
            }
            if (bad === undefined) s.result(gate.id, { ok: true, text: asText(result) });
            else {
              const hint = s.result(gate.id, { ok: false, text: bad });
              if (hint.length) g.onHint?.(hint);
            }
            return result;
          };
        },
        end: () => s.end(),
      };
    },
  };
}
