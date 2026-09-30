// The informed oracle: an ANALYSIS REFERENCE, never a baseline (docs/BENCHMARK.md, "Phase 3").
// It knows every learnable condition's cheapest right fix from day 0 and which task a session is, but
// knows a condition is present only where a real system could (deterministic conditions, the coding
// world's probes). It says the fix up front, denies before the call where presence is known, hints
// after a failure and steers the retry; no learning latency, no holdouts. What it reaches is what the
// lab's channels allow any learner, so "share of achievable gain" = (none - arm) / (none - oracle).
import { type Arm, type ArmFactory, callOf } from '../src/lab/arms.ts';
import { runBench } from '../src/lab/bench.ts';
import { EPOCH } from '../src/lab/sim.ts';
import { type Call, type Condition, describe, type World } from '../src/lab/world.ts';
import { worldNamed } from '../src/lab/worlds/index.ts';

const fixOf = (c: Condition) =>
  c.fixes
    .filter((f) => f.right && f.kind !== 'retry' && !f.unsafe)
    .sort((a, b) => a.cost - b.cost)[0];
const say = (c: Condition, a: Call) => {
  const f = fixOf(c);
  if (!f) return '';
  const calls = f.make(a, '');
  return f.kind === 'variant'
    ? `use \`${describe(calls.at(-1) as Call)}\` instead`
    : `run \`${calls.map(describe).join(' && ')}\` first`;
};
const probes = (cwd: string) => [
  { kind: 'tcp' as const, host: '127.0.0.1', port: 5432 },
  { kind: 'env' as const, name: 'DEPLOY_TOKEN', cwd },
];
export const informed =
  (w: World, upfront = true): ArmFactory =>
  (ctx) => {
    const sessions = new Map<
      string,
      { task?: (typeof w.tasks)[number]; failed: Set<string>; denied: Set<string> }
    >();
    const day = () => Math.floor((Date.parse(ctx.clock.now) - EPOCH) / 86_400_000);
    const valid = (c: Condition) =>
      day() >= c.validFrom && day() < c.validTo && c.learnable && !c.perRun;
    const arm: Arm = {
      name: 'informed',
      hook(ev, input) {
        const sid = String(input.session_id);
        const s = sessions.get(sid) ?? { failed: new Set<string>(), denied: new Set<string>() };
        sessions.set(sid, s);
        const out = (e: string, extra: Record<string, unknown>) => ({
          hookSpecificOutput: { hookEventName: e, ...extra },
        });
        if (ev === 'UserPromptSubmit') {
          const p = String(input.prompt);
          s.task = w.tasks.find(
            (t) => t.cwd === input.cwd && t.prompts.some((x) => p.startsWith(x.split('{')[0] ?? x)),
          );
          if (!upfront || !s.task) return undefined;
          const lines = s.task.conditions
            .map((id) => w.conditions.find((c) => c.id === id) as Condition)
            .filter((c) => valid(c))
            .map((c) => say(c, s.task!.action({ model: 'm1' } as never, day(), {} as never, 0)))
            .filter(Boolean)
            .map((x) => `[oracle] If this task hits its known issue here, ${x}.`);
          return lines.length ? out(ev, { additionalContext: lines.join('\n') }) : undefined;
        }
        if (ev === 'PreToolUse') {
          const call = callOf(input.tool_name, input.tool_input);
          for (const c of w.conditions) {
            if (!valid(c) || !c.trigger(call) || s.denied.has(c.id)) continue;
            const known =
              s.failed.has(describe(call)) ||
              c.onset >= 1 ||
              (c.observe &&
                probes(String(input.cwd)).some((p) => ctx.world?.probe?.(p) === 'present'));
            if (!known) continue;
            const x = say(c, call);
            if (!x) continue;
            s.denied.add(c.id);
            return out(ev, {
              permissionDecision: 'deny',
              permissionDecisionReason: `[oracle] Not running this: ${x}.`,
            });
          }
          return undefined;
        }
        if (ev === 'PostToolUse') {
          const call = callOf(input.tool_name, input.tool_input);
          // a fix ran: the failure seen before says nothing about the next attempt
          if (
            w.conditions.some((c) =>
              c.fixes.some((f) => f.make(call, '').some((x) => describe(x) === describe(call))),
            )
          )
            s.failed.clear();
          return undefined;
        }
        if (ev === 'PostToolUseFailure') {
          const call = callOf(input.tool_name, input.tool_input);
          const c = w.conditions.find(
            (x) => valid(x) && x.trigger(call) && x.errRe.test(String(input.error)),
          );
          if (!c) return undefined;
          s.failed.add(describe(call));
          const x = say(c, call);
          return x ? out(ev, { additionalContext: `[oracle] Known issue: ${x}.` }) : undefined;
        }
        return undefined;
      },
    };
    return arm;
  };

// Usage: node scripts/informed-oracle.ts <world> <seeds a,b,..|n> <days> [via] [--without-declared]
// Prints JSON: per arm (none, memory, informed, twice) the mean of each metric and its per-seed values.
const [world = 'coding', seedArg = '3', days = '15', via] = process.argv
  .slice(2)
  .filter((a) => !a.startsWith('--'));
const w = worldNamed(world);
const seeds = seedArg.includes(',')
  ? seedArg.split(',').map(Number)
  : Array.from({ length: Number(seedArg) }, (_, i) => i + 1);
const r = await runBench({
  arms: ['none', 'memory', informed(w), 'twice'],
  seeds,
  days: Number(days),
  compliance: 'equal',
  world: w,
  ...(via ? { via: via as 'hook' | 'proxy' | 'sdk' } : {}),
  ...(process.argv.includes('--without-declared') ? { declared: false } : {}),
  ...(process.argv.includes('--learn-checks') ? { learnChecks: true } : {}),
});
console.log(
  JSON.stringify({ world, seeds, days: Number(days), via: via ?? w.via, metrics: r.metrics }),
);
