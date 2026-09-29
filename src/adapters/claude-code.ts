// Claude Code adapter: finds transcripts on disk and normalizes them into canonical v2 events.
// Format observed on Claude Code 2.1.x: ~/.claude/projects/<encoded-cwd>/<session>.jsonl,
// subagents in <session>/subagents/agent-*.jsonl (same sessionId, isSidechain: true).

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { type Event, FEAT_VER, type Features } from '../events.ts';
import { callFeatures, extractFeatures, isTwiceText, resultFeatures } from '../features.ts';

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

const workspaces = new Map<string, string>();

/** Git toplevel of `cwd` (nearest ancestor holding `.git`), else `cwd` itself. Cached. */
export function workspaceOf(cwd: string): string {
  let ws = workspaces.get(cwd);
  if (ws !== undefined) return ws;
  ws = cwd;
  // ponytail: the toplevel path; the git remote / root-commit key comes with the knowledge layer.
  for (let dir = cwd; isAbsolute(cwd); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      ws = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  workspaces.set(cwd, ws);
  return ws;
}

// Lines Claude Code injects as "user" that a human didn't type.
const INJECTED = /^\s*(<[a-z][\w-]*>|Caveat:|This session is being continued)/;
const INTERRUPT = '[Request interrupted by user';
/** Native ids become parts of canonical ids, so a `:` or anything odd would let one forge another. */
const SAFE_ID = /^[\w.-]{1,128}$/;
const RT = 'claude-code';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const safe = (v: unknown): string | undefined => {
  const s = str(v);
  return s && SAFE_ID.test(s) ? s : undefined;
};

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => isObj(b) && b.type === 'text')
    .map((b) => String((b as Json).text ?? ''))
    .join('\n');
}

type Base = Omit<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'>;

/**
 * Parse one transcript file into canonical events, in file order. `seen` is shared across files so
 * lines copied into resumed sessions are counted once.
 */
export function parseTranscript(
  file: string,
  text: string,
  seen: Set<string>,
  // The runtime whose adapter ingested this log (a multi-runtime install knows): its events land
  // in that runtime's lesson cells. ponytail: the Learning Lab writes its codex agents' sessions
  // in this format and passes 'codex'; the real Codex adapter will have its own parser.
  runtime: 'claude-code' | 'codex' = RT,
): { file: string; events: Event[] } {
  const events: Event[] = [];
  // ponytail: per file; a result whose call sits in another file gets no call features.
  const calls = new Map<string, Features>();
  const name = basename(file, '.jsonl');
  const inSubagentDir = basename(dirname(file)) === 'subagents';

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
    const uuid = safe(line.uuid);
    const sessionId = safe(line.sessionId ?? name);
    if (!uuid || !sessionId || seen.has(uuid)) continue;
    seen.add(uuid);
    if (line.isMeta || line.isCompactSummary) continue;
    const message = isObj(line.message) ? line.message : {};
    // A subagent file is a sidechain whether or not its lines say so.
    const sidechain = inSubagentDir || line.isSidechain === true;
    const cwd = str(line.cwd);
    const version = str(line.version);
    const prefix = `${runtime}:${sessionId}`;
    const base: Base = {
      ts: str(line.timestamp) ?? '',
      sessionId,
      stream: sidechain ? name : 'main',
      runtime,
      channel: 'transcript-backfill',
      sidechain,
      featVer: FEAT_VER,
      ...(cwd ? { workspace: workspaceOf(cwd) } : {}),
      ...(version ? { agent: `${runtime}@${version}` } : {}),
    };

    if (line.type === 'assistant') {
      const model = str(message.model);
      const agentBase: Base = model ? { ...base, model } : base;
      const content = Array.isArray(message.content) ? message.content : [];
      for (const b of content) {
        const callId = isObj(b) && b.type === 'tool_use' ? safe(b.id) : undefined;
        if (!isObj(b) || !callId) continue;
        const tool = String(b.name);
        const input = isObj(b.input) ? b.input : {};
        const features = callFeatures(tool, input);
        calls.set(callId, features);
        events.push({
          ...agentBase,
          id: `${prefix}:call:${callId}`,
          actor: 'agent',
          kind: 'tool_call',
          provenance: 'agent-action',
          features,
          payload: { input },
        });
      }
      // Claude Code repeats usage on every content-block line of a message, and a message may
      // still be growing when ingest runs: one event per line, derivation keeps the max per
      // message id, so the total never depends on when ingest ran.
      const msgId = safe(message.id);
      const u = isObj(message.usage) ? message.usage : undefined;
      if (msgId && u) {
        const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
        // ponytail: fixed 10% weight for cache reads (their list price), per-model pricing if $ figures are ever shown.
        const tokens =
          n('input_tokens') +
          n('output_tokens') +
          n('cache_creation_input_tokens') +
          0.1 * n('cache_read_input_tokens');
        events.push({
          ...agentBase,
          id: `${prefix}:usage:${msgId}:${uuid}`,
          actor: 'agent',
          kind: 'usage',
          provenance: 'observed-outcome',
          features: { messageId: msgId, tokens },
          payload: {},
        });
      }
      continue;
    }

    // user line: human text, or tool results
    if (!Array.isArray(message.content)) {
      pushUserText(events, base, `${prefix}:user:${uuid}:0`, blockText(message.content));
      continue;
    }
    message.content.forEach((b, i) => {
      if (!isObj(b)) return;
      if (b.type === 'text') {
        pushUserText(events, base, `${prefix}:user:${uuid}:${i}`, String(b.text ?? ''));
      }
      const callId = b.type === 'tool_result' ? safe(b.tool_use_id) : undefined;
      if (!callId) return;
      const text = blockText(b.content);
      events.push({
        ...base,
        id: `${prefix}:result:${callId}`,
        actor: 'tool',
        kind: 'tool_result',
        provenance: 'observed-outcome',
        refCallId: `${prefix}:call:${callId}`,
        features: resultFeatures(calls.get(callId), text, b.is_error === true, cwd),
        payload: { text },
      });
      // Only the harness's own interrupt result, never tool output that quotes it.
      if (b.is_error === true && text.trimStart().startsWith(INTERRUPT)) {
        pushInterrupt(events, base, `${prefix}:interrupt:${uuid}:${i}`);
      }
    });
  }
  return { file, events };
}

function pushInterrupt(events: Event[], base: Base, id: string): void {
  events.push({
    ...base,
    id,
    actor: 'user',
    kind: 'interrupt',
    provenance: 'user-said-unattested',
    features: {},
    payload: {},
  });
}

function pushUserText(events: Event[], base: Base, id: string, text: string): void {
  if (text.trimStart().startsWith(INTERRUPT)) {
    pushInterrupt(events, base, id.replace(':user:', ':interrupt:'));
  } else if (text.trim() && !INJECTED.test(text) && !isTwiceText(text) && !base.sidechain) {
    // Twice's own [twice:…] context delivered as a user line is never the user; a human quoting
    // a marker mid-sentence still is.
    // In subagent transcripts the "user" is the parent agent, so it is never user text.
    // Backfilled text could have been written by the agent: unattested (THREAT_MODEL.md).
    events.push({
      ...base,
      id,
      actor: 'user',
      kind: 'user_message',
      provenance: 'user-said-unattested',
      features: extractFeatures({ kind: 'user_message', text }),
      payload: { text },
    });
  }
}
