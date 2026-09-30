// Builds synthetic Codex rollouts in the shape Codex CLI 0.159.2 writes (verified on real runs;
// `legacy`: the older 0.4x shape), from the same steps as test/transcript.ts. Never commit real
// rollouts.

type Step = { user: string } | { bash: string; fails?: string; output?: string };

let counter = 0;

export function rollout(
  sessionId: string,
  steps: Step[],
  opts: { cwd?: string; start?: string; legacy?: boolean } = {},
): string {
  let t = Date.parse(opts.start ?? '2026-09-01T10:00:00.000Z');
  const line = (type: string, payload: object) => {
    t += 1000;
    return JSON.stringify({ timestamp: new Date(t).toISOString(), type, payload });
  };
  const cwd = opts.cwd ?? '/home/dev/app';
  const out = [
    line('session_meta', {
      id: sessionId,
      cwd,
      cli_version: opts.legacy ? '0.46.0' : '0.159.2',
      originator: 'codex_cli_rs',
    }),
    line('turn_context', { cwd, model: 'gpt-5-codex', approval_policy: 'on-request' }),
    line('response_item', {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: `<environment_context>\n<cwd>${cwd}</cwd>` }],
    }),
  ];
  for (const s of steps) {
    if ('user' in s) {
      out.push(
        line('response_item', {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: s.user }],
        }),
        line('event_msg', { type: 'user_message', message: s.user }),
      );
      continue;
    }
    const callId = `call_${++counter}`;
    const code = s.fails ? 1 : 0;
    const text = s.fails ?? s.output ?? 'ok';
    if (opts.legacy) {
      out.push(
        line('response_item', { type: 'reasoning', summary: [] }),
        line('response_item', {
          type: 'function_call',
          name: 'shell',
          arguments: JSON.stringify({ command: ['bash', '-lc', s.bash], workdir: cwd }),
          call_id: callId,
        }),
        line('response_item', {
          type: 'function_call_output',
          call_id: callId,
          output: JSON.stringify({
            output: text,
            metadata: { exit_code: code, duration_seconds: 0.4 },
          }),
        }),
      );
    } else {
      out.push(
        line('response_item', {
          type: 'function_call',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: s.bash }),
          call_id: callId,
        }),
        line('event_msg', {
          type: 'item_completed',
          item: {
            type: 'CommandExecution',
            id: callId,
            command: ['/bin/bash', '-lc', s.bash],
            status: code ? 'failed' : 'completed',
            aggregated_output: text,
            exit_code: code,
          },
        }),
        line('response_item', {
          type: 'function_call_output',
          call_id: callId,
          output: `Chunk ID: c${counter}\nWall time: 0.4000 seconds\nProcess exited with code ${code}\nOriginal token count: 9\nOutput:\n${text}`,
        }),
      );
    }
    out.push(
      line('event_msg', {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 90 },
        },
      }),
    );
  }
  return out.join('\n');
}
