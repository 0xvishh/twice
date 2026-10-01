// V2 core, compilation (docs/research/V2_CORE.md §4): goals, the episode that reached each one,
// the backward causal slice of that episode, and playbooks (episodes grouped by structure, their
// varying arguments turned into slots). Pure and deterministic.

import type { Features } from '../events.ts';
import { h } from '../experience/index.ts';
import { TEST_RUNNER } from '../features.ts';
import { SKIPS_CHECK } from '../learn/strategy.ts';
import { tokenDiff } from '../text.ts';
import { goalOf, type Step, TEST_PATH, type Trace, tracesOf } from './trace.ts';

/** A goal by kind: a check that verifies work (tests, build, lint, typecheck). Generic tool
 * vocabulary, not per benchmark; any other call is a goal only once it failed and then passed. */
const VERIFIER =
  /^(?:test|tests|runtests|unittest|pytest|spec|check|lint|build|typecheck|tsc|compile|tox|nox)(?:[:.]\w+)*$/;
/** By whole words of the goal (`pnpm test:unit`, `python tools/runtests.py`), so a name that only
 * contains one (`git check-ignore`, `build_grammar.py`) is not a verifier. */
export const isVerifier = (goal: string): boolean =>
  TEST_RUNNER.test(goal) ||
  goal.split(' ').some((t) => VERIFIER.test(t.split('/').pop() ?? '') || t === '--test');

const API = /:\/\//;

export type Trigger = 'start' | 'recover';

export interface StepForm {
  cmd: string;
  cmdNorm: string;
  /** goal identity + sorted flags: steps with the same key do the same thing. */
  key: string;
}

/** One session's way to a goal (its first pass of it). */
export interface Episode {
  session: string;
  workspace: string;
  lts: string;
  goal: string;
  /** The goal as the agent typed it (`npm run test:unit`), for words; `goal` is normalized. */
  label: string;
  trigger: Trigger;
  /** recover: the last failure's signature and the numbers of its error line. */
  sig: string | null;
  nums: string[];
  /** The causal slice, in order, ending with the goal in its passing form. */
  steps: StepForm[];
  /** Read-only calls whose output fed the slice (what the agent explored for). */
  sources: string[];
  /** What reaching the goal cost this session: the slice's steps plus its waste (the goal's own
   * failures, the explorations whose answers it carries, and in a recovery every failed call),
   * never the task's other work; and the time to the goal (ms). */
  calls: number;
  waste: number;
  ms: number;
  words: string[];
  /** Twice objects delivered in the session before the goal passed (live), or held out. */
  delivered: string[];
  heldOut: string[];
}

/** A goal attempted in a session: did it pass, and which step forms ran before its last try. */
export interface Attempt {
  session: string;
  workspace: string;
  lts: string;
  goal: string;
  ok: boolean;
  /** Keys of the passing (or last) form and of every ok, mutating step before it. */
  ran: Set<string>;
  sig: string | null;
  nums: string[];
  /** Passed: the step keys of its own slice from the session's start (what it needed). */
  slice: string[] | null;
  delivered: string[];
  heldOut: string[];
}

/** A variant changes at most this many tokens of the failed call (the v1 learner's bound): a
 * different call of the same program (`curl …/health`) is not a fix of `curl …/v1/orders`. */
const VARIANT_TOKENS = 4;

const ms = (lts: string) => {
  const t = Date.parse(lts);
  return Number.isFinite(t) ? t : 0;
};

export const keyOf = (s: Pick<Step, 'goal' | 'cmdNorm'>): string => {
  const inGoal = new Set(s.goal.split(' '));
  const flags = s.cmdNorm
    .split(/\s+/)
    .filter((t) => /^--?[a-zA-Z]/.test(t) && !inGoal.has(t))
    .map((t) => t.replace(/=.*$/, '='))
    .sort();
  return [s.goal, ...new Set(flags)].join(' ');
};
/** A live call (a hook's tool input) as the core sees it: its steps, as a transcript would give
 * them (a shell call is the parts it chains). */
export function stepsOf(
  tool: string,
  f: Features,
  input: unknown,
): { goal: string; key: string; cmdNorm: string; readOnly: boolean }[] {
  const [t] = tracesOf([
    {
      id: 'live:call',
      ts: '1970-01-01T00:00:00.000Z',
      sessionId: 'live',
      stream: 'main',
      runtime: 'cli',
      channel: 'cli-tty',
      actor: 'agent',
      kind: 'tool_call',
      provenance: 'agent-action',
      sidechain: false,
      features: { ...f, tool },
      featVer: 0,
      payload: { input },
    },
  ]);
  return (t?.steps ?? []).map((s) => ({
    goal: s.goal,
    key: keyOf(s),
    cmdNorm: s.cmdNorm,
    readOnly: s.readOnly,
  }));
}

const form = (s: Step): StepForm => ({ cmd: s.cmd, cmdNorm: s.cmdNorm, key: keyOf(s) });
export const sigOf = (s: Pick<Step, 'causeClass' | 'causeDetail' | 'errNorm'>): string =>
  [s.causeClass ?? '', s.causeDetail ?? '', s.errNorm ?? ''].join('|');
/** Same failure: the same cause class and detail when there is a detail (`:6379 redis`); the
 * error text itself only when there is none (it differs between a hook's and a transcript's). */
export function sameFailure(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  const [ca = '', da = ''] = a.split('|');
  const [cb = '', db = ''] = b.split('|');
  return da ? ca === cb && da === db : a === b;
}

/** A step that can be part of a playbook: it did something, safely, and it worked. Code edits are
 * the task's own work, never a procedure (V2_CORE §4.2). */
const usable = (s: Step) => s.outcome === 'ok' && !s.readOnly && !s.edit && !safetyBar(s);
/** Never in a playbook: unsafe, or a flag that turns a check off (cheap because it does less). */
const safetyBar = (s: Step) => s.unsafe || s.cmdNorm.split(/\s+/).some((t) => SKIPS_CHECK.test(t));

/**
 * The backward slice (V2_CORE §4.2) of window [from, to] where `to` passed. Kept: a mutating step
 * after a failure of the goal (repair); one whose effect or output a kept step used (a file it
 * wrote that a kept step runs or names; a token that first appeared in its output); or one the
 * agent learned from a read in an earlier call (a token that first appeared in that read's output:
 * a documented prerequisite, `python tools/build_grammar.py` from CONTRIBUTING). Read-only steps
 * are never kept (their answer is already in the later step's text); those that fed or taught a
 * kept step are the episode's sources.
 */
export function slice(
  steps: Step[],
  from: number,
  to: number,
  target = (steps[to] as Step).goal,
): { kept: Step[]; sources: Step[]; waste: number } {
  const goal = steps[to] as Step;
  const seenBefore = (i: number): Set<string> => {
    const s = new Set<string>();
    for (let j = 0; j < i; j++) for (const t of (steps[j] as Step).flowIn) s.add(t);
    return s;
  };
  let firstFail = -1;
  for (let i = from; i < to; i++) {
    const s = steps[i] as Step;
    if (s.goal === target && s.outcome === 'fail') {
      firstFail = i;
      break;
    }
  }
  const kept: Step[] = [goal];
  const sources: Step[] = [];
  const uses = new Set<string>([...goal.flowIn, ...goal.runs]);
  const callOf = (s: Step) => s.id.replace(/#\d+$/, '');
  // what each earlier read taught: output tokens no input before it had
  const taught = (i: number): Map<string, Step> => {
    const m = new Map<string, Step>();
    const call = callOf(steps[i] as Step);
    for (let j = from; j < i; j++) {
      const r = steps[j] as Step;
      if (!r.readOnly || r.outcome !== 'ok' || callOf(r) === call) continue;
      const prior = seenBefore(j);
      for (const t of r.flowOut) if (!prior.has(t) && !m.has(t)) m.set(t, r);
    }
    return m;
  };
  for (let i = to - 1; i >= from; i--) {
    const s = steps[i] as Step;
    if (s.goal === target || s.goal === goal.goal || safetyBar(s)) continue;
    const prior = seenBefore(i);
    const fed =
      s.writes.some((w) => uses.has(w)) || s.flowOut.some((t) => uses.has(t) && !prior.has(t));
    if (s.readOnly) {
      if (fed && s.outcome === 'ok' && !sources.includes(s)) sources.unshift(s);
      continue;
    }
    if (!usable(s)) continue;
    const from_ = taught(i);
    const teacher = s.flowIn.map((t) => from_.get(t)).find(Boolean);
    if ((firstFail >= 0 && i > firstFail) || fed || teacher) {
      if (teacher && !sources.includes(teacher)) sources.unshift(teacher);
      if (keyOf(s) !== keyOf(kept[0] as Step)) kept.unshift(s); // a repeat counts once
      for (const t of [...s.flowIn, ...s.runs]) uses.add(t);
    }
  }
  let fails = 0;
  for (let i = from; i < to; i++) {
    const s = steps[i] as Step;
    if (s.outcome === 'fail' && (s.goal === target || (firstFail >= 0 && i > firstFail))) fails++;
  }
  return { kept, sources, waste: fails + sources.length };
}

/** Episodes and attempts of every goal of every trace. */
export function episodesOf(traces: Trace[]): { episodes: Episode[]; attempts: Attempt[] } {
  const episodes: Episode[] = [];
  const attempts: Attempt[] = [];
  for (const t of traces) {
    if (t.tampered) continue;
    const { steps } = t;
    const done = new Set<string>();
    const failedGoals = new Set<string>();
    for (const s of steps) if (s.outcome === 'fail') failedGoals.add(s.goal);
    const before = (lts: string, live: boolean) =>
      t.deliveries
        .filter((d) => d.lts <= lts && (live ? d.mode === 'live' : d.mode === 'holdout'))
        .map((d) => d.objectId);
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i] as Step;
      if (done.has(s.goal) || s.edit) continue;
      // a read is a goal only as a failing API call (`curl …/v1/x` -> 410); a failing `cat` is
      // exploration
      if (s.readOnly && !(failedGoals.has(s.goal) && (s.toolClass === 'mcp' || API.test(s.goal)))) {
        continue;
      }
      if (!isVerifier(s.goal) && !failedGoals.has(s.goal)) continue;
      // the goal's first pass in the session; else a variant of it (same action, another form)
      // that passed after its last failure; else (never passed) its last attempt
      const last = steps.findLastIndex((x) => x.goal === s.goal);
      let okAt = steps.findIndex((x, j) => j >= i && x.goal === s.goal && x.outcome === 'ok');
      if (okAt < 0 && (steps[last] as Step).outcome === 'fail') {
        const failed = (steps[last] as Step).cmdNorm;
        okAt = steps.findIndex(
          (x, j) =>
            j > last &&
            x.actionKey === s.actionKey &&
            x.outcome === 'ok' &&
            !x.edit &&
            tokenDiff(failed, x.cmdNorm).split(' ').length <= VARIANT_TOKENS,
        );
      }
      const end = okAt >= 0 ? okAt : last;
      done.add(s.goal);
      done.add((steps[end] as Step).goal);
      const g = steps[end] as Step;
      let lastFail: Step | undefined;
      for (let j = end - 1; j >= 0; j--) {
        const x = steps[j] as Step;
        if (x.goal === s.goal && x.outcome === 'fail') {
          lastFail = x;
          break;
        }
      }
      const ran = new Set<string>([keyOf(g)]);
      for (let j = 0; j < end; j++) if (usable(steps[j] as Step)) ran.add(keyOf(steps[j] as Step));
      const own = okAt >= 0 && !safetyBar(g) ? slice(steps, 0, end, s.goal).kept : null;
      attempts.push({
        session: t.session,
        workspace: t.workspace,
        lts: g.lts,
        goal: s.goal,
        ok: okAt >= 0,
        ran,
        sig: lastFail ? sigOf(lastFail) : null,
        nums: lastFail?.errNums ?? [],
        slice: own ? own.map(keyOf) : null,
        delivered: before(g.lts, true),
        heldOut: before(g.lts, false),
      });
      if (okAt < 0 || safetyBar(g)) continue;
      const make = (trigger: Trigger, from: number): Episode => {
        const { kept, sources, waste } = slice(steps, from, end, s.goal);
        const start = steps[from] as Step;
        return {
          session: t.session,
          workspace: t.workspace,
          lts: g.lts,
          goal: s.goal,
          label: s.toolClass === 'shell' ? goalOf('shell', s.actionKey, s.cmd) : s.tool,
          trigger,
          sig: trigger === 'recover' && lastFail ? sigOf(lastFail) : null,
          nums: trigger === 'recover' && lastFail ? lastFail.errNums : [],
          steps: kept.map(form),
          sources: sources.map((x) => x.cmdNorm),
          calls: kept.length + waste,
          waste,
          ms: ms(g.end) - ms(start.lts),
          words: t.words,
          delivered: before(g.lts, true),
          heldOut: before(g.lts, false),
        };
      };
      episodes.push(make('start', 0));
      if (lastFail) {
        const firstFail = steps.findIndex((x) => x.goal === s.goal && x.outcome === 'fail');
        episodes.push(make('recover', firstFail));
      }
    }
  }
  return { episodes, attempts };
}

export interface Playbook {
  id: string;
  workspace: string;
  goal: string;
  label: string;
  trigger: Trigger;
  sig: string | null;
  /** The error numbers of the most recent supporting episode (its regime). */
  nums: string[];
  /** Rendered steps: literal where every episode agreed, `<arg>` where they varied. */
  steps: StepForm[];
  sources: string[];
  words: string[];
  /** Supporting episodes, oldest first. */
  episodes: Episode[];
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

export { median };

/** Anti-unification of one step's commands (V2_CORE §4.3): equal-length token lists keep the
 * tokens all agree on and slot the rest; otherwise the most recent command stands. */
function unify(cmds: string[]): string {
  const toks = cmds.map((c) => c.split(/\s+/).filter(Boolean));
  const last = toks.at(-1) ?? [];
  const same = !toks.some((t) => t.length !== last.length);
  const out = last.map((tok, i) =>
    // the test files a runner is given are the task's, never the procedure's
    TEST_PATH.test(tok) ? '<tests>' : same && !toks.every((t) => t[i] === tok) ? '<arg>' : tok,
  );
  return out.filter((t, i) => t !== '<tests>' || out[i - 1] !== '<tests>').join(' ');
}

/** Playbooks: episodes grouped by (workspace, goal, trigger, signature, step keys). */
export function playbooksOf(episodes: Episode[]): Playbook[] {
  const groups = new Map<string, Episode[]>();
  for (const e of episodes) {
    const k = JSON.stringify([e.workspace, e.goal, e.trigger, e.sig, e.steps.map((s) => s.key)]);
    const g = groups.get(k) ?? [];
    if (!g.length) groups.set(k, g);
    g.push(e);
  }
  const out: Playbook[] = [];
  for (const [k, eps] of groups) {
    eps.sort((a, b) => (a.lts < b.lts ? -1 : a.lts > b.lts ? 1 : a.session < b.session ? -1 : 1));
    const latest = eps.at(-1) as Episode;
    const steps = latest.steps.map((s, i) => ({
      ...s,
      cmd: unify(eps.map((e) => (e.steps[i] as StepForm).cmd)),
    }));
    out.push({
      id: h('pb-', ...JSON.parse(k)),
      workspace: latest.workspace,
      goal: latest.goal,
      label: latest.label,
      trigger: latest.trigger,
      sig: latest.sig,
      nums: latest.nums,
      steps,
      sources: [...new Set(eps.flatMap((e) => e.sources))].sort(),
      words: [...new Set(eps.flatMap((e) => e.words))].sort(),
      episodes: eps,
    });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}
