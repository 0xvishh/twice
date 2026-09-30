// Builds synthetic Codex rollouts in the shape src/adapters/codex.ts assumes, from the same steps
// as test/transcript.ts. Never commit real rollouts.

type Step = { user: string } | { bash: string; fails?: string; output?: string };

let counter = 0;

export function rollout(
  sessionId: string,
  steps: Step[],
  opts: { cwd?: string; start?: string } = {},
): string {
  let t = Date.parse(opts.start ?? '2026-09-01T10:00:00.000Z');
  const line = (type: string, payload: object) => {
    t += 1000;
    return JSON.stringify({ timestamp: new Date(t).toISOString(), type, payload });
  };
  const cwd = opts.cwd ?? '/home/dev/app';
  const out = [
    line('session_meta', { id: sessionId, cwd, cli_version: '0.46.0', originator: 'codex_cli_rs' }),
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
          output: s.fails ?? s.output ?? 'ok',
          metadata: { exit_code: s.fails ? 1 : 0, duration_seconds: 0.4 },
        }),
      }),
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
