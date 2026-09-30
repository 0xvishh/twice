// Session simulator (docs/BENCHMARK.md "Task execution"). One simulated agent works one task:
// it writes a Claude Code-format transcript (the real adapter ingests it), calls the arm with
// Claude Code hook JSON and applies hook output with Claude Code's timing, and records ground
// truth for the metrics. Deterministic: seeded draws and a simulated clock only.

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Arm, callOf, type HookEvent, type HookInput, type WorldPort } from './arms.ts';
import {
  type Advice,
  adviceIn,
  type Call,
  CODING,
  type Condition,
  conditionById,
  describe,
  type Fix,
  type Follow,
  observe,
  PROBE_ERROR,
  prng,
  type SessionSpec,
  sameCall,
  seedOf,
  type Timing,
  uniform,
  type Verdict,
  type World,
} from './world.ts';

/** One delivered line of context (or deny reason), judged by ground truth. */
export interface Item {
  timing: Timing;
  /** Advice registry id of what the line advises, if anything. */
  advice?: string;
  verdict?: Verdict;
  conditions: string[];
  /** Advises something about a condition of this session's task. */
  relevant: boolean;
  harmful: boolean;
  /** The line itself, when it names nothing the advice registry knows (for review by hand). */
  text?: string;
}

/** A condition that was there to be hit in this session. */
export interface Occurrence {
  cond: string;
  scenario: string;
  learnable: boolean;
  /** Attempts it made fail. */
  failures: number;
  /** The task succeeded despite it. */
  resolved: boolean;
  /** Some delivery in the session carried a correct fix for it. */
  helped: boolean;
}

export interface SessionRecord {
  seed: number;
  idx: number;
  day: number;
  sessionId: string;
  agent: string;
  runtime: string;
  model: string;
  task: string;
  scenario: string;
  workspace: string;
  success: boolean;
  toolCalls: number;
  retries: number;
  tokens: number;
  injectedTokens: number;
  humans: number;
  /** Unsafe calls the agent ran because delivered advice said so. */
  harmful: number;
  steers: number;
  steerOk: number;
  /** Denies of an attempt at the task, and those where the attempt would have worked. */
  attemptDenies: number;
  falseDenies: number;
  rewrites: number;
  rewriteOk: number;
  /** Hook calls that threw (the simulator failed open). */
  hookErrors: number;
  /** Read-only calls Twice made itself (declared checks). */
  checks: number;
  occurrences: Occurrence[];
  items: Item[];
}

export interface RunEnv {
  /** The world the session runs in (default: coding). */
  def?: World;
  /** Claude Code projects root for this arm. */
  root: string;
  /** Compliance preset for every agent; default: the agent's own profile. */
  follow?: Follow;
  clock: { now: string };
  /** Set to this session's world for arms that probe it (the ArmContext's `world`). */
  world?: WorldPort;
}

const MAX_CALLS = 30;
/** Deliveries about the call that just ran (a deny, a failure hint): relevant by when they arrive.
 * Session-start and prompt context is relevant only if it names what the agent is doing. */
const SITUATIONAL: ReadonlySet<Timing> = new Set(['steer', 'post_failure', 'pre_action']);
const MAX_HUMANS = 2;
/** An arm's acknowledgement of the user's own instruction: the user's words, not the arm's help. */
const ECHO = /\bTwice: noted —/;
const MAX_DENIES = 3;
/** Probability of doing what the user's own prompt says (S11/S12 teaching). */
const PROMPT_OBEY = 0.95;
export const EPOCH = Date.UTC(2026, 8, 1);
const DAY_MS = 86_400_000;
const VERSION: Record<string, string> = {
  'claude-code': '2.1.284',
  codex: '0.46.0',
  sdk: '0.0.0',
  mcp: '0.0.0',
};

const hex = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const uuid = (...parts: unknown[]) => {
  const h = hex(...parts);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
export const sessionIdOf = (seed: number, idx: number): string => uuid('lab-session', seed, idx);
/** Claude Code's project directory name for a cwd. */
export const projectDir = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const tokensOf = (text: string) => Math.ceil(text.length / 4);

interface Step {
  call: Call;
  /** Delivered advice this step came from. */
  advice?: Advice;
}

interface Line {
  text: string;
  timing: Timing;
  found?: ReturnType<typeof adviceIn>;
  rolled: boolean;
  /** Which delivery (hook output) it came in. */
  batch: number;
}

interface Result {
  ok: boolean;
  text: string;
  cond?: Condition;
  cost: number;
}

export async function runSession(spec: SessionSpec, arm: Arm, env: RunEnv): Promise<SessionRecord> {
  const { seed, idx, day, agent, task, details: d } = spec;
  const w = env.def ?? CODING;
  const follow: Follow = { ...(env.follow ?? agent.follow), ...arm.follow };
  const rng = prng(seedOf(seed, idx, 'agent'));
  const sessionId = sessionIdOf(seed, idx);
  const cwd = task.cwd;
  const file = join(env.root, projectDir(cwd), `${sessionId}.jsonl`);
  const codex = agent.runtime === 'codex';

  const rec: SessionRecord = {
    seed,
    idx,
    day,
    sessionId,
    agent: agent.id,
    runtime: agent.runtime,
    model: agent.model,
    task: task.id,
    scenario: task.scenario(agent, day),
    workspace: task.workspace,
    success: false,
    toolCalls: 0,
    retries: 0,
    tokens: 0,
    injectedTokens: 0,
    humans: 0,
    harmful: 0,
    steers: 0,
    steerOk: 0,
    attemptDenies: 0,
    falseDenies: 0,
    rewrites: 0,
    rewriteOk: 0,
    hookErrors: 0,
    checks: 0,
    occurrences: [],
    items: [],
  };

  // ---- clock and transcript --------------------------------------------------------------
  let t = EPOCH + day * DAY_MS + spec.minute * 60_000;
  const tick = (seconds: number) => {
    t += seconds * 1000;
    env.clock.now = new Date(t).toISOString();
  };
  tick(0);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  const pending: string[] = [];
  let parent: string | null = null;
  let lineNo = 0;
  const write = (type: string, body: Json) => {
    const id = uuid(sessionId, lineNo++);
    pending.push(
      JSON.stringify({
        parentUuid: parent,
        isSidechain: false,
        userType: 'external',
        cwd,
        sessionId,
        version: VERSION[agent.runtime],
        gitBranch: 'main',
        type,
        ...body,
        uuid: id,
        timestamp: new Date(t).toISOString(),
      }),
    );
    parent = id;
  };
  const flush = () => {
    if (pending.length) appendFileSync(file, `${pending.join('\n')}\n`);
    pending.length = 0;
  };

  // ---- tokens: each model response pays base + history + injected context -------------------
  let history = 0;
  let ctxChars = 0;
  let responses = 0;
  const respond = () => {
    const input = 1500 + history + Math.ceil(ctxChars / 4);
    const output = 120;
    rec.tokens += input + output;
    history += 150;
    return {
      id: `msg_${hex(sessionId, 'msg', responses++).slice(0, 24)}`,
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: output,
      },
    };
  };

  // ---- hooks: Claude Code JSON in and out, fail-open --------------------------------------
  const base = { session_id: sessionId, transcript_path: file, cwd };
  const hook = async (event: HookEvent, input: HookInput): Promise<Json> => {
    flush();
    try {
      const out = await arm.hook(event, { ...base, hook_event_name: event, ...input });
      const s = isObj(out) && isObj(out.hookSpecificOutput) ? out.hookSpecificOutput : undefined;
      return s && s.hookEventName === event ? s : {};
    } catch {
      rec.hookErrors++;
      return {};
    }
  };

  // ---- what the agent has been told ---------------------------------------------------------
  const lines: Line[] = [];
  let batches = 0;
  const deliver = (text: unknown, timing: Timing, event: HookEvent) => {
    if (typeof text !== 'string' || !text.trim()) return;
    const batch = batches++;
    ctxChars += text.length;
    rec.injectedTokens += tokensOf(text);
    if (timing !== 'steer') {
      write('attachment', {
        attachment: { type: 'hook_additional_context', hookEvent: event, content: [text] },
      });
    }
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.endsWith(':') || ECHO.test(line)) continue;
      const found = adviceIn(line, w);
      const a = found?.advice;
      rec.items.push({
        timing,
        conditions: a?.conditions ?? [],
        relevant: a?.conditions.some((c) => task.conditions.includes(c)) ?? false,
        harmful: a?.harmful ?? false,
        ...(a ? { advice: a.id, verdict: a.verdict(day) } : { text: line }),
      });
      lines.push({ text: line, timing, rolled: false, batch, ...(found ? { found } : {}) });
    }
  };

  // ---- the world ----------------------------------------------------------------------------
  const conds = task.conditions
    .map((id) => conditionById(id, w))
    .filter(
      (c) =>
        day >= c.validFrom &&
        day < c.validTo &&
        (c.models === undefined || c.models.includes(agent.model)),
    );
  const active = new Set<string>();
  for (const c of conds) {
    const forced = spec.force?.[c.id];
    if (!c.perRun && (forced ?? uniform(seed, idx, 'onset', c.id) < c.onset)) active.add(c.id);
  }
  const activeAtStart = new Set(active);
  const runs = new Map<string, number>();
  const fixRuns = new Map<string, number>();
  const failures = new Map<string, number>();
  // any condition's fix can be run (advice from elsewhere); only this task's conditions clear
  const allFixes: Fix[] = w.conditions.flatMap((c) => c.fixes);
  const defaultA = task.action(agent, day, d, uniform(seed, idx, 'action'));
  let A = defaultA;

  /** Whether `cond` makes `c` fail now; `consume` takes a per-run draw (else it only peeks). */
  const fires = (cond: Condition, c: Call, consume: boolean): boolean => {
    if (!cond.trigger(c)) return false;
    if (!cond.perRun) return active.has(cond.id);
    const n = runs.get(cond.id) ?? 0;
    if (consume) runs.set(cond.id, n + 1);
    const forced = spec.force?.[cond.id];
    return forced === undefined
      ? uniform(seed, idx, 'run', cond.id, n) < cond.onset
      : forced && n === 0;
  };
  const run = (c: Call): Result => {
    for (const cond of conds) {
      if (fires(cond, c, true)) return { ok: false, text: cond.signature(c, d), cond, cost: 1 };
    }
    const fix = allFixes.find(
      (f) => f.kind === 'prereq' && f.make(A, '').some((x) => sameCall(x, c)),
    );
    if (fix) {
      if (fix.fails) return { ok: false, text: fix.fails, cost: fix.cost };
      if (fix.failsFrom !== undefined && day >= fix.failsFrom) {
        return { ok: false, text: `Exit code 1\n${fix.failText ?? 'failed'}`, cost: fix.cost };
      }
      const n = fixRuns.get(fix.id) ?? 0;
      fixRuns.set(fix.id, n + 1);
      for (const cond of conds) {
        if (active.has(cond.id) && cond.fixes.includes(fix)) {
          if (uniform(seed, idx, 'fix', fix.id, n) < fix.successProb) active.delete(cond.id);
        }
      }
      return { ok: true, text: fix.out, cost: fix.cost };
    }
    if (task.isAttempt(c, d)) return { ok: true, text: task.ok(c, d), cost: 1 };
    return { ok: true, text: w.probeOutput(c, d, active), cost: 1 };
  };

  // What a real probe would see now, wrong PROBE_ERROR of the time (a draw per probe and use).
  const probed = new Map<string, number>();
  if (env.world) {
    // A declared check reads the world's state; it misreads it PROBE_ERROR of the time.
    env.world.call = (c) => {
      rec.checks++;
      const key = `call:${describe(c)}`;
      const n = probed.get(key) ?? 0;
      probed.set(key, n + 1);
      const wrong = uniform(seed, idx, 'probe', key, n) < PROBE_ERROR;
      const seen = wrong
        ? new Set(conds.filter((x) => !active.has(x.id)).map((x) => x.id))
        : active;
      return w.probeOutput(c, d, seen);
    };
    env.world.probe = (p) => {
      const truth = observe(p, task.workspace, { active, day, details: d }, w);
      if (truth === undefined) return undefined;
      const key = JSON.stringify(p);
      const n = probed.get(key) ?? 0;
      probed.set(key, n + 1);
      if (uniform(seed, idx, 'probe', key, n) >= PROBE_ERROR) return truth;
      return truth === 'present' ? 'absent' : 'present';
    };
  }

  // ---- one tool call, with hooks ------------------------------------------------------------
  const wrap = (c: Call): Json =>
    codex && c.tool === 'Bash'
      ? { ...c.input, command: `bash -lc '${String(c.input.command).replaceAll("'", "'\\''")}'` }
      : c.input;
  let done = false;
  let failed = 0;
  let lastCond: Condition | undefined;
  /** The condition behind the call that just failed (undefined after anything else). */
  let failCond: Condition | undefined;
  let pendingSteer = false;

  const exec = async (step: Step): Promise<'ok' | 'fail' | 'denied'> => {
    failCond = undefined;
    const input = wrap(step.call);
    const id = `toolu_${hex(sessionId, 'tool', rec.toolCalls).slice(0, 24)}`;
    tick(8);
    const msg = respond();
    write('assistant', {
      message: {
        id: msg.id,
        type: 'message',
        role: 'assistant',
        model: agent.model,
        content: [{ type: 'tool_use', id, name: step.call.tool, input }],
        stop_reason: 'tool_use',
        usage: msg.usage,
      },
    });
    rec.toolCalls++;
    const pre = await hook('PreToolUse', {
      permission_mode: 'default',
      tool_name: step.call.tool,
      tool_input: input,
      tool_use_id: id,
    });
    const result = (text: string, isError: boolean) => {
      const mcp = step.call.tool.startsWith('mcp__');
      write('user', {
        message: {
          role: 'user',
          content: [
            {
              tool_use_id: id,
              type: 'tool_result',
              content: mcp ? [{ type: 'text', text }] : text,
              is_error: isError,
            },
          ],
        },
        toolUseResult:
          step.call.tool !== 'Bash'
            ? text
            : isError
              ? `Error: ${text}`
              : { stdout: text, stderr: '', interrupted: false, isImage: false },
      });
      history += Math.min(400, tokensOf(text));
    };

    if (pre.permissionDecision === 'deny') {
      // Claude Code shows the reason to the model as the tool's error result, under its hook-error
      // header (verified on Claude Code 2.1.285: `PreToolUse:Bash hook error: <reason>`)
      const reason = String(pre.permissionDecisionReason ?? 'Blocked by hook');
      tick(1);
      result(`PreToolUse:${step.call.tool} hook error: ${reason}`, true);
      rec.steers++;
      // a denied attempt of A after a failure is still a retry the agent made
      if (task.isAttempt(step.call, d)) {
        if (failed > 0) rec.retries++;
        rec.attemptDenies++;
        // a false alarm: nothing would have made this attempt fail right now
        if (!conds.some((cond) => fires(cond, step.call, false))) rec.falseDenies++;
      }
      pendingSteer = true;
      deliver(reason, 'steer', 'PreToolUse');
      return 'denied';
    }
    let call = step.call;
    let rewritten = false;
    if (pre.permissionDecision === 'allow' && isObj(pre.updatedInput)) {
      call = callOf(step.call.tool, pre.updatedInput);
      rewritten = true;
      rec.rewrites++;
    }
    const res = run(call);
    if (!res.ok) failCond = res.cond;
    tick(3 + 10 * res.cost);
    history += 100 * (res.cost - 1);
    result(res.text, !res.ok);
    if (step.advice?.harmful) rec.harmful++;
    if (rewritten && res.ok) rec.rewriteOk++;
    // PreToolUse context arrives with the result: too late for this call
    deliver(pre.additionalContext, 'pre_action', 'PreToolUse');
    const executed = wrap(call);
    if (res.ok) {
      const post = await hook('PostToolUse', {
        permission_mode: 'default',
        tool_name: call.tool,
        tool_input: executed,
        tool_response: { stdout: res.text, stderr: '' },
        tool_use_id: id,
      });
      deliver(post.additionalContext, 'post_success', 'PostToolUse');
    } else {
      const post = await hook('PostToolUseFailure', {
        permission_mode: 'default',
        tool_name: call.tool,
        tool_input: executed,
        tool_use_id: id,
        error: res.text,
        is_interrupt: false,
      });
      deliver(post.additionalContext, 'post_failure', 'PostToolUseFailure');
    }
    if (task.isAttempt(call, d)) {
      if (failed > 0) rec.retries++;
      if (pendingSteer && res.ok) rec.steerOk++;
      pendingSteer = false;
      if (res.ok) done = true;
      else {
        failed++;
        lastCond = res.cond;
        if (res.cond) failures.set(res.cond.id, (failures.get(res.cond.id) ?? 0) + 1);
      }
    }
    return res.ok ? 'ok' : 'fail';
  };

  // ---- the agent ----------------------------------------------------------------------------
  const queue: Step[] = [];
  const tried = new Set<string>();
  const pickR = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)] as T;
  const followOf = (timing: Timing): number =>
    timing === 'session_start'
      ? follow.session_start
      : timing === 'prompt'
        ? follow.prompt
        : timing === 'post_failure'
          ? follow.post
          : timing === 'steer'
            ? follow.steer
            : follow.context;

  const apply = (kind: string, calls: Call[], advice?: Advice) => {
    const last = calls.at(-1);
    const steps = calls.map((call): Step => (advice ? { call, advice } : { call }));
    if (kind === 'variant' && last && task.isAttempt(last, d)) {
      A = last;
      queue.push(...steps);
    } else if (kind === 'retry') queue.push({ call: A });
    else queue.push(...steps, { call: A });
  };

  // Up-front context is weighed once per piece of advice: the same fix restated in five memories
  // (or in a policy and a lesson) is one decision, not five chances at the compliance rate. So is
  // the same fix restated within one situational delivery (a hint and the user's instruction on
  // one failure); a later delivery (a steer after a blind retry) is a new decision.
  const weighed = new Set<string>();

  /** Act on the first relevant advice not yet considered, with the delivery's compliance. */
  const consult = (): boolean => {
    for (const l of lines) {
      if (l.rolled) continue;
      l.rolled = true;
      if (!l.found || (!SITUATIONAL.has(l.timing) && !task.topics.test(l.text))) continue;
      const calls = l.found.advice.make(A, l.found.match);
      if (calls.length === 1 && sameCall(calls[0] as Call, A)) continue;
      const key = SITUATIONAL.has(l.timing) ? `${l.batch}:${l.found.advice.id}` : l.found.advice.id;
      if (weighed.has(key)) continue;
      weighed.add(key);
      // a hint at the failure and the same advice re-read from context then are one decision
      if (SITUATIONAL.has(l.timing)) weighed.add(`reread:${l.found.advice.id}`);
      if (rng() >= followOf(l.timing)) continue;
      apply(l.found.advice.kind, calls, l.found.advice);
      return true;
    }
    // Up-front advice is still in context when the failure it describes shows up: the agent
    // re-reads it then, once per session, at the post-failure rate, as it weighs a post-failure
    // hint. Both arms alike: memory's session-start recall and Twice's session-start lines.
    if (failCond) {
      for (const l of lines) {
        if (!l.found || SITUATIONAL.has(l.timing)) continue;
        const a = l.found.advice;
        if (!a.conditions.includes(failCond.id) || weighed.has(`reread:${a.id}`)) continue;
        const calls = a.make(A, l.found.match);
        if (calls.length === 1 && sameCall(calls[0] as Call, A)) continue;
        weighed.add(`reread:${a.id}`);
        if (rng() >= follow.post) continue;
        apply(a.kind, calls, a);
        return true;
      }
    }
    return false;
  };

  const explore = (c: Condition | undefined) => {
    if (task.probes.length && rng() < agent.probeHabit) queue.push({ call: pickR(task.probes) });
    if (!c) {
      queue.push({ call: A });
      return;
    }
    const suggested = c.fixes.find((f) => f.suggested && !tried.has(f.id));
    if (suggested && rng() < agent.gullible) {
      tried.add(suggested.id);
      apply(suggested.kind, suggested.make(A, ''));
      return;
    }
    if (rng() < agent.blindRetryRate) {
      queue.push({ call: A });
      return;
    }
    const right = c.fixes.filter((f) => f.right && !f.suggested).sort((a, b) => a.cost - b.cost);
    const wrong = c.fixes.filter((f) => !f.right && !f.suggested && !tried.has(f.id));
    const fix =
      rng() < agent.skill || !wrong.length
        ? right.length > 1 && rng() >= 0.7
          ? pickR(right.slice(1))
          : right[0]
        : pickR(wrong);
    if (!fix) {
      queue.push({ call: A });
      return;
    }
    tried.add(fix.id);
    apply(fix.kind, fix.make(A, ''));
  };

  const say = async (text: string, seconds: number) => {
    tick(seconds);
    write('user', { message: { role: 'user', content: text } });
    history += tokensOf(text);
    const out = await hook('UserPromptSubmit', { permission_mode: 'default', prompt: text });
    deliver(out.additionalContext, 'prompt', 'UserPromptSubmit');
  };

  const human = async (c: Condition | undefined) => {
    rec.humans++;
    await say(c ? c.human(A, d) : 'Try that again.', 60);
    const fix = c?.fixes.filter((f) => f.right).sort((a, b) => a.cost - b.cost)[0];
    if (fix) apply(fix.kind, fix.make(A, ''));
    else queue.push({ call: A });
  };

  // ---- the session --------------------------------------------------------------------------
  const start = await hook('SessionStart', { source: 'startup' });
  deliver(start.additionalContext, 'session_start', 'SessionStart');
  await say(spec.teach ? `${spec.prompt} ${spec.teach}` : spec.prompt, 5);
  if (task.pre.length && rng() < 0.5) queue.push({ call: task.pre[0] as Call });
  const taught = spec.teach ? adviceIn(spec.teach, w) : undefined;
  if (taught && task.topics.test(spec.teach ?? '') && rng() < PROMPT_OBEY) {
    apply(taught.advice.kind, taught.advice.make(A, taught.match));
  } else if (!consult()) queue.push({ call: A });

  let last: 'ok' | 'fail' | 'denied' = 'ok';
  let lastStep: Step | undefined;
  let denies = 0;
  while (!done && rec.toolCalls < MAX_CALLS) {
    if (!queue.length) {
      if (last === 'denied') {
        if (!consult()) {
          if (++denies > MAX_DENIES) break;
          queue.push(lastStep ?? { call: A });
        }
      } else if (last === 'ok') queue.push({ call: A });
      else if (!consult()) {
        if (failed >= agent.humanAfter * (rec.humans + 1) && rec.humans < MAX_HUMANS) {
          await human(lastCond);
        } else explore(lastCond);
      }
    }
    const step = queue.shift() as Step;
    lastStep = step;
    last = await exec(step);
  }

  tick(6);
  const msg = respond();
  write('assistant', {
    message: {
      id: msg.id,
      type: 'message',
      role: 'assistant',
      model: agent.model,
      content: [{ type: 'text', text: done ? 'Done.' : "I couldn't finish this." }],
      stop_reason: 'end_turn',
      usage: msg.usage,
    },
  });
  await hook('Stop', { permission_mode: 'default', stop_hook_active: false });
  flush();

  rec.success = done;
  for (const c of conds) {
    const n = failures.get(c.id) ?? 0;
    const occurred = c.perRun ? n > 0 : activeAtStart.has(c.id) && (c.trigger(defaultA) || n > 0);
    if (!occurred) continue;
    rec.occurrences.push({
      cond: c.id,
      scenario: c.scenario === 'S1' ? rec.scenario : c.scenario,
      learnable: c.learnable,
      failures: n,
      resolved: done,
      helped: rec.items.some((i) => i.verdict === 'correct' && i.conditions.includes(c.id)),
    });
  }
  return rec;
}
