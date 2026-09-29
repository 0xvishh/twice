// Claude Code adapter: finds transcripts on disk and normalizes them into canonical events.
// Format observed on Claude Code 2.1.x: ~/.claude/projects/<encoded-cwd>/<session>.jsonl,
// subagents in <session>/subagents/agent-*.jsonl (same sessionId, isSidechain: true).

import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env, Event, Outcome, Stream } from './scan-events.ts';

export function defaultRoot(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
}

export async function findTranscripts(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

// Lines Claude Code injects as "user" that a human didn't type.
const INJECTED = /^\s*(<[a-z][\w-]*>|Caveat:|This session is being continued)/;
const INTERRUPT = '[Request interrupted by user';
const REJECTED = /tool use was rejected|doesn't want to proceed/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => isObj(b) && b.type === 'text')
    .map((b) => String((b as Json).text ?? ''))
    .join('\n');
}

/**
 * Parse one transcript file. `seen` is shared across files so lines copied into
 * resumed sessions are counted once.
 */
export function parseTranscript(file: string, text: string, seen: Set<string>): Stream {
  const events: Event[] = [];
  const usageByMessage = new Map<string, Extract<Event, { kind: 'usage' }>>();

  for (const raw of text.split('\n')) {
    // Cheap pre-filter: most other line types (attachments, system, queue ops) never need parsing.
    if (!raw.includes('"type":"user"') && !raw.includes('"type":"assistant"')) continue;
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      continue; // partial line from a session still being written
    }
    if (!isObj(line) || (line.type !== 'user' && line.type !== 'assistant')) continue;
    const uuid = str(line.uuid);
    if (!uuid || seen.has(uuid)) continue;
    seen.add(uuid);
    if (line.isMeta || line.isCompactSummary) continue;
    const message = isObj(line.message) ? line.message : {};

    const env: Env = {};
    const cwd = str(line.cwd);
    const gitBranch = str(line.gitBranch);
    const agentVersion = str(line.version);
    if (cwd) env.cwd = cwd;
    if (gitBranch) env.gitBranch = gitBranch;
    if (agentVersion) env.agentVersion = agentVersion;
    const parentId = str(line.parentUuid);
    const base = {
      ts: str(line.timestamp) ?? '',
      source: 'claude-code' as const,
      sessionId: str(line.sessionId) ?? file,
      sidechain: line.isSidechain === true,
      env,
      ...(parentId ? { parentId } : {}),
    };

    if (line.type === 'assistant') {
      const content = Array.isArray(message.content) ? message.content : [];
      content.forEach((b, i) => {
        if (!isObj(b) || b.type !== 'tool_use') return;
        events.push({
          ...base,
          id: `${uuid}:${i}`,
          kind: 'tool_call',
          provenance: 'agent-action',
          callId: String(b.id),
          tool: String(b.name),
          input: isObj(b.input) ? b.input : {},
        });
      });
      // Claude Code repeats usage on every content-block line of a message; keep one per message.
      const msgId = str(message.id);
      const u = isObj(message.usage) ? message.usage : undefined;
      if (msgId && u) {
        const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
        // ponytail: fixed 10% weight for cache reads (their list price), per-model pricing if $ figures are ever shown.
        const tokens =
          n('input_tokens') +
          n('output_tokens') +
          n('cache_creation_input_tokens') +
          0.1 * n('cache_read_input_tokens');
        const prev = usageByMessage.get(msgId);
        if (prev) prev.tokens = Math.max(prev.tokens, tokens);
        else {
          const ev = {
            ...base,
            id: `${uuid}:usage`,
            kind: 'usage' as const,
            provenance: 'observed-outcome' as const,
            tokens,
          };
          usageByMessage.set(msgId, ev);
          events.push(ev);
        }
      }
      continue;
    }

    // user line: human text, or tool results
    if (typeof message.content === 'string' || !Array.isArray(message.content)) {
      pushUserText(events, base, uuid, blockText(message.content));
      continue;
    }
    message.content.forEach((b, i) => {
      if (!isObj(b)) return;
      if (b.type === 'text') pushUserText(events, base, `${uuid}:${i}`, String(b.text ?? ''));
      if (b.type !== 'tool_result') return;
      const text = blockText(b.content);
      const interrupted = text.includes(INTERRUPT);
      const outcome: Outcome =
        interrupted || REJECTED.test(text) ? 'rejected' : b.is_error === true ? 'error' : 'ok';
      const exit = /^Exit code (\d+)/.exec(text);
      events.push({
        ...base,
        id: `${uuid}:${i}`,
        kind: 'tool_result',
        provenance: 'observed-outcome',
        callId: String(b.tool_use_id),
        outcome,
        text,
        ...(exit ? { exitCode: Number(exit[1]) } : {}),
      });
      if (interrupted) {
        events.push({
          ...base,
          id: `${uuid}:${i}:int`,
          kind: 'interrupt',
          provenance: 'user-said',
        });
      }
    });
  }
  return { file, events };
}

function pushUserText(
  events: Event[],
  base: Omit<Extract<Event, { kind: 'user_text' }>, 'id' | 'kind' | 'provenance' | 'text'>,
  id: string,
  text: string,
): void {
  if (text.includes(INTERRUPT)) {
    events.push({ ...base, id, kind: 'interrupt', provenance: 'user-said' });
  } else if (text.trim() && !INJECTED.test(text) && !base.sidechain) {
    // In subagent transcripts the "user" is the parent agent, so it isn't user-said.
    events.push({ ...base, id, kind: 'user_text', provenance: 'user-said', text });
  }
}
