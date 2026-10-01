// tau2-bench sidecar (docs/BENCHMARK.md "Benchmark v2", tau2 pilot): serves one Learning Lab arm
// over HTTP to scripts/tau2-twice.py, whose tau2 agent sends it the hook events a Claude Code or
// SDK host would (session start, the user's turns, each tool call before and after). The arm is the
// lab's own (none, memory, memory-situ, mem0-local through its tape, Twice through the SDK), so it
// learns exactly as in the lab. Tools are named `mcp__<domain>__<tool>`; the sidecar writes each
// session as a Claude Code transcript, which the memory arms read at Stop. `frozen`: Stop is not
// passed on, so the arm learns nothing (the snapshot evaluation).
//
//   node src/lab/tau2.ts --arm twice --port 8790 --dir <scratch> [--tapes <dir> --live]

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { type Arm, BUILTIN_ARMS, type HookEvent } from './arms.ts';
import { EXTERNAL_FACTORIES, type ExternalArm, tapedClients } from './external.ts';
import { twiceSdkArm } from './live-arms.ts';

const { values } = parseArgs({
  options: {
    arm: { type: 'string', default: 'none' },
    port: { type: 'string', default: '8790' },
    dir: { type: 'string', default: '/tmp/twice-tau2' },
    tapes: { type: 'string' },
    live: { type: 'boolean', default: false },
    order: { type: 'string', default: '1' },
  },
});

const order = Number(values.order);
const clock = { now: new Date(0).toISOString() };
const armDir = join(values.dir, values.arm, `order-${order}`);
const projectsRoot = join(armDir, 'projects');
mkdirSync(projectsRoot, { recursive: true });
const ctx = { seed: order, dir: armDir, projectsRoot, clock };
const name = values.arm;
const arm: Arm =
  name === 'twice'
    ? twiceSdkArm(ctx)
    : name in EXTERNAL_FACTORIES
      ? EXTERNAL_FACTORIES[name as ExternalArm]({
          tag: 'tau2',
          http: tapedClients(values.tapes ?? 'lab-tapes-tau2', values.live ? 'resume' : 'replay'),
        })(ctx)
      : ((BUILTIN_ARMS[name] ?? BUILTIN_ARMS.none)?.(ctx) as Arm);

type Json = Record<string, unknown>;
const lines = new Map<string, number>();
/** The session as a Claude Code transcript (what memoryArm and the external arms read). */
function record(sid: string, event: HookEvent, input: Json): string {
  const file = join(projectsRoot, `${sid}.jsonl`);
  const n = lines.get(sid) ?? 0;
  if (!n) writeFileSync(file, '');
  const put = (type: string, message: Json) => {
    lines.set(sid, (lines.get(sid) ?? 0) + 1);
    appendFileSync(
      file,
      `${JSON.stringify({ type, sessionId: sid, timestamp: clock.now, message })}\n`,
    );
  };
  if (event === 'UserPromptSubmit') put('user', { role: 'user', content: String(input.prompt) });
  if (event === 'PreToolUse')
    put('assistant', {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: input.tool_use_id, name: input.tool_name, input: input.tool_input },
      ],
    });
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    const text =
      event === 'PostToolUseFailure'
        ? String(input.error ?? '')
        : String((input.tool_response as Json | undefined)?.stdout ?? '');
    put('user', {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: input.tool_use_id,
          content: text,
          is_error: event === 'PostToolUseFailure',
        },
      ],
    });
  }
  lines.set(sid, Math.max(1, lines.get(sid) ?? 0));
  return file;
}

let queue = Promise.resolve();
createServer((req, res) => {
  let body = '';
  req.on('data', (b) => {
    body += b;
  });
  req.on('end', () => {
    // one event at a time, in arrival order: the arm is a single agent's layer
    queue = queue.then(async () => {
      try {
        const m = JSON.parse(body) as {
          event: HookEvent;
          input: Json;
          now: string;
          frozen?: boolean;
        };
        clock.now = m.now;
        const sid = String(m.input.session_id);
        const transcript_path = record(sid, m.event, m.input);
        const out =
          m.event === 'Stop' && m.frozen
            ? undefined
            : await arm.hook(m.event, {
                ...m.input,
                transcript_path,
                cwd: '/srv/tau2',
                hook_event_name: m.event,
              });
        res.end(JSON.stringify(out ?? {}));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(e) }));
      }
    });
  });
}).listen(Number(values.port), '127.0.0.1', () =>
  console.log(`tau2 sidecar: arm ${name} on 127.0.0.1:${values.port}`),
);
// Terminated (the run ended or crashed): no cleanup, so an interrupted recording can resume against
// the same remote namespace (the arm clears it at its first event anyway).
process.on('SIGTERM', () => process.exit(0));
