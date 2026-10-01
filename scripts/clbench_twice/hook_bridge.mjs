// Synchronous native hooks reuse Twice's real adapter/ledger/derivation. No model calls.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { FEAT_VER } from './dist/events.js';
import { runHook } from './dist/hook.js';
import { openLedger } from './dist/ledger/index.js';

const started = performance.now();
const runtimeDir = dirname(fileURLToPath(import.meta.url));
const event = process.argv[2];
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const context = JSON.parse(readFileSync(join(runtimeDir, 'context.json'), 'utf8'));
let output = '';
if (event === 'Observation') {
  // Feedback is an observed environment snapshot, never a user instruction or guessed success.
  // Deliberately exclude next_query and metadata (may contain evaluator-only data).
  const ledger = openLedger(`${process.env.TWICE_HOME}/twice.db`);
  try {
    ledger.append(
      [
        {
          id: `clbench:${context.turn}:observation`,
          ts: new Date().toISOString(),
          sessionId: context.session,
          stream: 'main',
          runtime: 'claude-code',
          channel: 'sdk',
          sidechain: false,
          workspace: '/workspace',
          actor: 'environment',
          kind: 'env_snapshot',
          provenance: 'observed-outcome',
          featVer: FEAT_VER,
          features: {},
          payload: {
            content: input.content,
            instance_complete: input.instance_complete,
            environment_lineage: context.lineage,
          },
        },
      ],
      { now: new Date().toISOString() },
    );
  } finally {
    ledger.close();
  }
} else {
  // The upstream CLI prompt contains previous feedback and schema repair text. Only the
  // original current task prompt is attested; feedback retains observed-outcome provenance.
  if (event === 'UserPromptSubmit') input.prompt = context.prompt;
  output = await runHook(event, JSON.stringify(input), { detach: false });
}
appendFileSync(
  join(runtimeDir, 'hooks.jsonl'),
  `${JSON.stringify({
    event,
    turn: context.turn,
    lineage: context.lineage,
    elapsed_ms: performance.now() - started,
    output_chars: output.length,
    ledger_exists: existsSync(`${process.env.TWICE_HOME}/twice.db`),
  })}\n`,
);
if (output) process.stdout.write(output);
