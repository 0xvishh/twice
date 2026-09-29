// Builds synthetic transcripts in the Claude Code 2.1.x JSONL shape. Never commit real transcripts.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Step =
  | { user: string }
  | { bash: string; fails?: string; output?: string }
  | { tool: string; input: Record<string, unknown>; fails?: string };

let counter = 0;
const id = (p: string) => `${p}-${++counter}`;

export function transcript(
  sessionId: string,
  steps: Step[],
  opts: { sidechain?: boolean; cwd?: string } = {},
) {
  const lines: object[] = [];
  let parentUuid: string | null = null;
  let minute = 0;
  const base = () => ({
    parentUuid,
    isSidechain: opts.sidechain ?? false,
    userType: 'external',
    cwd: opts.cwd ?? '/home/dev/app',
    sessionId,
    version: '2.1.284',
    gitBranch: 'main',
    timestamp: new Date(Date.UTC(2026, 8, 1, 10, minute++)).toISOString(),
  });
  const push = (line: Record<string, unknown> & { uuid: string }) => {
    lines.push(line);
    parentUuid = line.uuid;
  };

  for (const step of steps) {
    if ('user' in step) {
      push({
        ...base(),
        type: 'user',
        uuid: id('u'),
        message: { role: 'user', content: step.user },
      });
      continue;
    }
    const [name, input, fails] =
      'bash' in step
        ? ['Bash', { command: step.bash }, step.fails]
        : [step.tool, step.input, step.fails];
    const toolUseId = id('toolu');
    const msgId = id('msg');
    const usage = {
      input_tokens: 10,
      output_tokens: 90,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 1000,
    };
    // Claude Code writes one line per content block and repeats usage on each.
    push({
      ...base(),
      type: 'assistant',
      uuid: id('a'),
      message: {
        id: msgId,
        role: 'assistant',
        model: 'm',
        usage,
        content: [{ type: 'text', text: 'Trying.' }],
      },
    });
    push({
      ...base(),
      type: 'assistant',
      uuid: id('a'),
      message: {
        id: msgId,
        role: 'assistant',
        model: 'm',
        usage,
        content: [{ type: 'tool_use', id: toolUseId, name, input }],
      },
    });
    const content = fails
      ? name === 'Bash'
        ? `Exit code 1\n${fails}`
        : fails
      : 'bash' in step
        ? (step.output ?? 'ok')
        : 'ok';
    push({
      ...base(),
      type: 'user',
      uuid: id('u'),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: toolUseId, is_error: Boolean(fails), content },
        ],
      },
      toolUseResult: fails
        ? `Error: ${content}`
        : { stdout: content, stderr: '', interrupted: false },
    });
  }
  return lines.map((l) => JSON.stringify(l)).join('\n');
}

export function writeProject(root: string, sessions: Record<string, string>): void {
  const dir = join(root, '-home-dev-app');
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(sessions)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, `${name}.jsonl`), text);
  }
}
