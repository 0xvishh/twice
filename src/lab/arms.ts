// Benchmark arms (docs/BENCHMARK.md). An arm sees exactly what a Claude Code hook sees: hook JSON
// in, hook output JSON out. 'none' does nothing; 'memory' is a deliberately generous mem0-style
// baseline; 'oracle' knows the ground truth and exists to sanity-check the metric code. The Twice
// arm plugs in through the same interface.

import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseTranscript } from '../adapters/claude-code.ts';
import { unwrapShell } from '../features.ts';
import { decide, type Probe, type ProbeResult } from '../intervene/index.ts';
import { deriveIncremental } from '../knowledge/index.ts';
import { type Ledger, openLedger } from '../ledger/index.ts';
import { commandTokens, errorLine, jaccard, stem, words } from '../text.ts';
import { type Call, CODING, describe, type Follow, type Runtime, type World } from './world.ts';

export type HookEvent =
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'Stop';
export type HookInput = Record<string, unknown>;
export type HookOutput = Record<string, unknown>;

export interface Arm {
  name: string;
  /** Claude Code hook input JSON -> hook output JSON (undefined: no output). May be async. */
  hook(
    event: HookEvent,
    input: HookInput,
  ): HookOutput | undefined | Promise<HookOutput | undefined>;
  /** Compliance override (the oracle is followed at 1.0). */
  follow?: Partial<Follow>;
  /** Called once after the arm's last session of a seed (e.g. to delete a remote namespace). */
  close?(): Promise<void>;
}

export interface ArmContext {
  seed: number;
  /** Scratch directory for this arm and seed (e.g. a Twice db). */
  dir: string;
  /** Where the simulator writes this arm's Claude Code transcripts. */
  projectsRoot: string;
  /** Simulated clock (ISO), updated as the simulator runs: logical time for ingest. */
  clock: { now: string };
  /** The runtime a session's agent runs on, as a multi-runtime install knows which adapter
   * ingested which log and which runtime's hook is calling (default: claude-code). The bench and
   * `twice demo` give codex agents 'codex', so they get their own cells and other runtimes'
   * lessons arrive as transferred priors. */
  runtimeOf?: (sessionId: string) => Runtime;
  /** The world the sessions run in (default: coding). */
  def?: World;
  /** The simulated environment, for arms that probe it; the simulator sets it per session. */
  world?: WorldPort;
}

/** What a real probe would see in the simulated world (world.ts `observe`, with its error rate).
 * Only the Twice arm probes: a memory layer stores and retrieves text, it has no probes. */
export interface WorldPort {
  probe?: (p: Probe) => ProbeResult;
  /** A read-only call Twice makes itself (a declared check), answered from the world's state. */
  call?: (c: Call) => string;
}

export type ArmFactory = (ctx: ArmContext) => Arm;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The logical call behind hook JSON (a codex `bash -lc '…'` unwrapped). */
export function callOf(tool: unknown, input: unknown): Call {
  const i = isObj(input) ? input : {};
  const t = String(tool ?? '');
  return t === 'Bash'
    ? { tool: t, input: { ...i, command: unwrapShell(String(i.command ?? '')) } }
    : { tool: t, input: i };
}

const context = (event: HookEvent, text: string): HookOutput => ({
  hookSpecificOutput: { hookEventName: event, additionalContext: text },
});

export const noneArm = (): Arm => ({ name: 'none', hook: () => undefined });

// ---------------------------------------------------------------------------------------------
// Memory: extraction at Stop, UPDATE at similarity >= 0.7, top-5 BM25 retrieval injected at
// session start and on every prompt. No verification, decay, enforcement or post-failure trigger.

const TOP_K = 5;
const UPDATE_SIM = 0.7;
// A sentence a memory layer keeps as an instruction or fact.
const INSTRUCTION =
  /\b(?:always|never|from now on|remember|don't|do not|use|instead|first|make sure|prefer|must|needs?|isn't|is not|moved|gone)\b/i;

interface Memory {
  text: string;
  cwd: string;
  terms: string[];
}

export interface MemoryArm extends Arm {
  /** Stored memories, oldest first (for tests and `twice lab` output). */
  memories(): string[];
}

const cosine = (a: string[], b: string[]): number => {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  return a.filter((t) => sb.has(t)).length / Math.sqrt(a.length * b.length);
};

/** BM25 over unique terms (k1 = 1.2, b = 0.75), stemmed on both sides as Twice's recall is
 * ("tests" meets "test"); memories with no shared term score 0. */
function bm25(docs: Memory[], query: string): { m: Memory; s: number }[] {
  const q = [...new Set([...words(query)].map(stem))];
  const terms = new Map(docs.map((d) => [d, [...new Set(d.terms.map(stem))]]));
  const avg = docs.reduce((n, d) => n + d.terms.length, 0) / Math.max(1, docs.length);
  const df = new Map<string, number>();
  for (const d of docs) for (const t of terms.get(d) ?? []) df.set(t, (df.get(t) ?? 0) + 1);
  return docs.map((m) => {
    const has = new Set(terms.get(m));
    let s = 0;
    for (const t of q) {
      if (!has.has(t)) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      s += (idf * 2.2) / (1 + 1.2 * (1 - 0.75 + (0.75 * m.terms.length) / avg));
    }
    return { m, s };
  });
}

export interface Step {
  call: Call;
  text: string;
  ok: boolean;
  out: string;
}

/** Same action or a variant of it: same tool; for shell, same program and token jaccard >= 0.5;
 * otherwise the same file name. */
function related(a: Call, b: Call): boolean {
  if (a.tool !== b.tool) return false;
  if (a.tool === 'Bash') {
    const ta = commandTokens(String(a.input.command));
    const tb = commandTokens(String(b.input.command));
    return ta[0] === tb[0] && jaccard(new Set(ta), new Set(tb)) >= 0.5;
  }
  const name = (c: Call) =>
    String(c.input.file_path ?? '')
      .split('/')
      .pop();
  return name(a) === name(b);
}

/** A session transcript in order: the user's prompts and the tool calls with their results. */
export type Entry = { user: string } | { step: Step };

export function sessionLog(transcript: string): Entry[] {
  const out: Entry[] = [];
  const calls = new Map<string, Call>();
  for (const raw of transcript.split('\n')) {
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObj(line) || !isObj(line.message)) continue;
    const content = line.message.content;
    if (line.type === 'user' && typeof content === 'string') out.push({ user: content });
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === 'tool_use')
        calls.set(String(b.id), { tool: String(b.name), input: isObj(b.input) ? b.input : {} });
      if (b.type === 'tool_result') {
        const call = calls.get(String(b.tool_use_id));
        if (!call) continue;
        const text =
          typeof b.content === 'string'
            ? b.content
            : Array.isArray(b.content)
              ? b.content.map((x) => (isObj(x) ? String(x.text ?? '') : '')).join('\n')
              : '';
        out.push({
          step: {
            call: callOf(call.tool, call.input),
            text: describe(call),
            ok: b.is_error !== true,
            out: text,
          },
        });
      }
    }
  }
  return out;
}

/** The session as chat messages, for a memory system that extracts its own memories: the user's
 * prompts verbatim, and each run of tool calls as one assistant turn ("ran `x` → ok"). */
export function sessionMessages(
  transcript: string,
): { role: 'user' | 'assistant'; content: string }[] {
  const out: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const e of sessionLog(transcript)) {
    if ('user' in e) {
      out.push({ role: 'user', content: e.user });
      continue;
    }
    const line = `ran \`${e.step.text}\` → ${e.step.ok ? 'ok' : `failed: ${errorLine(e.step.out)}`}`;
    const last = out.at(-1);
    if (last?.role === 'assistant') last.content += `\n${line}`;
    else out.push({ role: 'assistant', content: line });
  }
  return out;
}

/** What mem0 would record from a session transcript: user instructions/facts verbatim, and
 * "When A failed with E, running R fixed it" with R the last action before A succeeded. */
export function extractMemories(transcript: string): string[] {
  const out: string[] = [];
  const steps: Step[] = [];
  for (const e of sessionLog(transcript)) {
    if ('step' in e) steps.push(e.step);
    else for (const s of e.user.split(/(?<=[.!?])\s+/)) if (INSTRUCTION.test(s)) out.push(s.trim());
  }
  const done = new Set<number>();
  steps.forEach((f, i) => {
    if (f.ok || done.has(i)) return;
    const j = steps.findIndex((s, k) => k > i && s.ok && related(f.call, s.call));
    if (j < 0) return;
    for (let k = i; k < j; k++)
      if (!steps[k]?.ok && related(f.call, (steps[k] as Step).call)) done.add(k);
    const success = steps[j] as Step;
    const before = steps[j - 1] as Step;
    // a changed command that worked is the fix; the same command working again credits whatever ran last
    const fix =
      success.text !== f.text
        ? success.text
        : j - 1 > i && before.text !== f.text
          ? before.text
          : undefined;
    if (fix)
      out.push(
        `When \`${f.text}\` failed with "${errorLine(f.out)}", running \`${fix}\` fixed it.`,
      );
  });
  return out;
}

/** Up to TOP_K memories as session context, none repeated within a session (every memory arm
 * delivers this way, so they differ only in what they store and retrieve). Situational retrieval
 * (at a call, at a failure) is its own channel: its best match comes back even when the prompt's
 * recall showed it, as a retrieval keyed on the error would return it. */
export function injector() {
  const shown = new Map<string, Set<string>>();
  return {
    inject(event: HookEvent, sid: string, ranked: string[]): HookOutput | undefined {
      const key = event === 'PreToolUse' || event === 'PostToolUseFailure' ? `${sid}\0situ` : sid;
      const seen = shown.get(key) ?? new Set<string>();
      shown.set(key, seen);
      const texts = ranked.slice(0, TOP_K).filter((t) => !seen.has(t));
      for (const t of texts) seen.add(t);
      return texts.length
        ? context(event, `Relevant memories:\n${texts.map((t) => `- ${t}`).join('\n')}`)
        : undefined;
    },
    end(sid: string) {
      shown.delete(sid);
      shown.delete(`${sid}\0situ`);
    },
  };
}

/** What a situational memory retrieves by, at the moments Twice speaks: the pending call before it
 * runs, the failing call and its error line after it fails (HYPOTHESES H0). Context only. */
export function situationalQuery(event: HookEvent, input: HookInput): string | undefined {
  if (event !== 'PreToolUse' && event !== 'PostToolUseFailure') return undefined;
  const call = describe(callOf(input.tool_name, input.tool_input));
  return event === 'PreToolUse' ? call : `${call} ${errorLine(String(input.error ?? ''))}`;
}

/** The imitation memory; `situational` also retrieves by the pending action and by the error text
 * after a failure (this workspace's memories), as context: the channel without Twice's learning. */
export function memoryArm(o: { situational?: 'both' | 'post' } = {}): MemoryArm {
  const mems: Memory[] = [];
  const { inject, end } = injector();
  const add = (text: string, cwd: string) => {
    const terms = [...words(text)];
    let best = -1;
    let sim = 0;
    mems.forEach((m, i) => {
      const s = cosine(m.terms, terms);
      if (s > sim) [best, sim] = [i, s];
    });
    if (sim >= UPDATE_SIM) mems.splice(best, 1); // UPDATE: the newer memory replaces the older
    mems.push({ text, cwd, terms });
  };
  const ranked = (docs: Memory[], query: string) =>
    bm25(docs, query)
      .map((x, i) => ({ ...x, i }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || b.i - a.i)
      .map((x) => x.m.text);
  return {
    name: o.situational === 'both' ? 'memory-situ' : o.situational ? 'memory-post' : 'memory',
    memories: () => mems.map((m) => m.text),
    hook(event, input) {
      const sid = String(input.session_id ?? '');
      const cwd = String(input.cwd ?? '');
      if (event === 'SessionStart') {
        // no prompt yet: the workspace's most recent memories (a profile, Supermemory-style)
        const recent = mems.filter((m) => m.cwd === cwd).reverse();
        return inject(
          event,
          sid,
          recent.map((m) => m.text),
        );
      }
      if (event === 'UserPromptSubmit') {
        return inject(event, sid, ranked(mems, String(input.prompt ?? '')));
      }
      const query =
        o.situational === 'both' || (o.situational && event === 'PostToolUseFailure')
          ? situationalQuery(event, input)
          : undefined;
      if (query !== undefined) {
        return inject(
          event,
          sid,
          ranked(
            mems.filter((m) => m.cwd === cwd),
            query,
          ),
        );
      }
      if (event === 'Stop') {
        end(sid);
        let text = '';
        try {
          text = readFileSync(String(input.transcript_path), 'utf8');
        } catch {
          return undefined;
        }
        for (const m of extractMemories(text)) add(m, cwd);
      }
      return undefined;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Oracle: after a failure, delivers the ground-truth cheapest right fix of a learnable condition.

export function oracleArm(ctx?: ArmContext): Arm {
  const conditions = (ctx?.def ?? CODING).conditions;
  return {
    name: 'oracle',
    follow: { post: 1 },
    hook(event, input) {
      if (event !== 'PostToolUseFailure') return undefined;
      const call = callOf(input.tool_name, input.tool_input);
      const err = String(input.error ?? '');
      const c = conditions.find((x) => x.learnable && x.errRe.test(err) && x.trigger(call));
      const fix = c?.fixes
        .filter((f) => f.right && f.kind !== 'retry')
        .sort((a, b) => a.cost - b.cost)[0];
      if (!c || !fix) return undefined;
      const calls = fix.make(call, '');
      const how =
        fix.kind === 'variant'
          ? `use \`${describe(calls.at(-1) as Call)}\` instead`
          : `run \`${calls.map(describe).join(' && ')}\` first, then retry`;
      return context(
        event,
        `[oracle] Known issue: \`${describe(call)}\` fails here (${c.id}); ${how}.`,
      );
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Twice: the real pipeline. Every hook goes through decide() on this arm's own ledger db; its
// events (interventions, attested prompts) are appended as a hook would append them. At Stop the
// session's transcript, the one the simulator wrote, goes through the real adapter into the ledger
// and is derived: learning happens at Stop, as in production.

/** The arm plus its ledger (for `twice demo` to read what was learned). */
export function twiceArm(ctx: ArmContext): Arm & { ledger: Ledger } {
  // A fresh ledger per run: a kept `dir` must not carry the last run's interventions into this one.
  const path = join(ctx.dir, 'twice.db');
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  const ledger = openLedger(path);
  return {
    name: 'twice',
    ledger,
    hook(event, input) {
      const now = ctx.clock.now;
      const runtime =
        ctx.runtimeOf?.(String(input.session_id)) === 'codex' ? 'codex' : 'claude-code';
      // Probes read the simulated world through the port: they see only what a real TCP,
      // filesystem or environment check could (anything else is unknown), and err 3% of the time.
      const probe = (p: Probe) => ctx.world?.probe?.(p);
      const { output, events } = decide(ledger.db, input, { now, probe, runtime });
      if (events.length) ledger.append(events, { now });
      if (event === 'Stop') {
        const file = String(input.transcript_path);
        const text = readFileSync(file, 'utf8');
        ledger.append(parseTranscript(file, text, new Set(), runtime).events, { now });
        deriveIncremental(ledger);
      }
      return output;
    },
  };
}

/** The same pipeline with the v2 learning core speaking (docs/research/V2_CORE.md). */
export function twiceV2Arm(ctx: ArmContext): Arm & { ledger: Ledger } {
  const dir = join(ctx.dir, 'v2');
  mkdirSync(dir, { recursive: true });
  const arm = twiceArm({ ...ctx, dir });
  return {
    ...arm,
    name: 'twice-v2',
    hook(event, input) {
      const prev = process.env.TWICE_CORE;
      process.env.TWICE_CORE = 'v2';
      try {
        return arm.hook(event, input);
      } finally {
        if (prev === undefined) delete process.env.TWICE_CORE;
        else process.env.TWICE_CORE = prev;
      }
    },
  };
}

export const BUILTIN_ARMS: Record<string, ArmFactory> = {
  none: noneArm,
  memory: () => memoryArm(),
  'memory-situ': () => memoryArm({ situational: 'both' }),
  // ablation: the post-failure retrieval alone
  'memory-post': () => memoryArm({ situational: 'post' }),
  oracle: oracleArm,
  twice: twiceArm,
  'twice-v2': twiceV2Arm,
};
