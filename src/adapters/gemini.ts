// Gemini CLI adapter: finds chat logs and normalizes them into canonical v2 events, so a lesson
// learned in Claude Code matches the same situation in Gemini CLI (same features, same action keys).
//
// Format observed on Gemini CLI 0.62.0; parsed tolerantly, unknown lines and record types ignored:
// - $GEMINI_CLI_HOME (default ~)/.gemini/tmp/<project>/chats/session-<date>-<shortid>.jsonl,
//   append-only JSONL.
// - Line 1 is the meta {sessionId, projectHash, startTime, lastUpdated, kind}. No cwd: the
//   workspace comes from the injected `<session_context>` user message ("Workspace Directories").
// - `{"$set": {...}}` lines patch the session; `$set.messages` carries records too.
// - Records {id, timestamp, type: user|gemini|…, content}. A gemini record is written again with
//   the same id once its tool calls ran: the last copy per id wins, in first-seen order.
// - user: content (or displayContent, preferred) is parts [{text} | {functionResponse}]; the
//   function responses echo tool results, which come from the gemini record's toolCalls instead.
// - gemini: {model, tokens: {input, output, cached, thoughts, tool, total}, toolCalls: [{id,
//   name, args, result: [{functionResponse: {response: {output} | {error}}}], status, timestamp,
//   displayName}]}. A shell result is `<untrusted_context>` holding `Output: …`, `Exit Code: N`
//   (only when non-zero; status stays "success") and `Process Group PGID: …`.
// - MCP tools are named `mcp_<server>_<tool>` with displayName "<tool> (<server> MCP Server)";
//   they map to Claude Code's `mcp__<server>__<tool>`.

import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Event, FEAT_VER, type Features, type Runtime } from '../events.ts';
import { callFeatures, isTwiceText, messageFeatures, resultFeatures } from '../features.ts';
import { workspaceOf } from './claude-code.ts';

export function defaultGeminiRoot(): string {
  return join(process.env.GEMINI_CLI_HOME ?? homedir(), '.gemini', 'tmp');
}

export async function findGeminiSessions(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter(
      (e) =>
        e.isFile() &&
        e.name.startsWith('session-') &&
        e.name.endsWith('.jsonl') &&
        e.parentPath.endsWith('/chats'),
    )
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

// Runtime 'gemini' is added to events.ts with the live hook
const RT = 'gemini' as Runtime;
const SAFE_ID = /^[\w.-]{1,128}$/;
// Twice's own context, delivered by its hooks into user text and tool results.
const HOOK_CONTEXT = /<hook_context>[\s\S]*?<\/hook_context>/g;
// Text Gemini CLI injects as a user message that a human didn't type (`<session_context>`, …).
const INJECTED = /^\s*<[a-zA-Z][\w-]*>/;
const WORKSPACE = /Workspace Directories:\**\s*\n\s*-\s*(\/[^\n]*)/;
const UNTRUSTED = /<untrusted_context>\n?([\s\S]*?)\n?<\/untrusted_context>/;
// Trailing status lines of a shell result (older versions add the `(none)` forms).
const SHELL_META =
  /^(?:Exit Code: (?:-?\d+|\(none\))|Signal: .*|Process Group PGID: .*|Background PIDs: .*|Error: \(none\))$/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const safe = (v: unknown): string | undefined => {
  const s = str(v);
  return s && SAFE_ID.test(s) ? s : undefined;
};
const first = (args: Json, ...keys: string[]): string | undefined =>
  keys.map((k) => str(args[k])).find((v) => v !== undefined);

/** MCP `mcp_<server>_<tool>` as Claude Code's `mcp__<server>__<tool>`; the displayName tells
 * where the server ends (server names may hold underscores). */
function mcpName(name: string, displayName: unknown): string {
  const m = /^(.+) \((.+) MCP Server\)$/.exec(str(displayName) ?? '');
  if (m && name === `mcp_${m[2]}_${m[1]}`) return `mcp__${m[2]}__${m[1]}`;
  const rest = name.slice(4);
  const i = rest.indexOf('_');
  return i > 0 && i < rest.length - 1 ? `mcp__${rest.slice(0, i)}__${rest.slice(i + 1)}` : name;
}

/** A Gemini tool call as the Claude Code tool it is, so features and action keys are the same. */
function asClaudeTool(name: string, args: Json, displayName: unknown): [string, Json] {
  const path = (): Json => {
    const p = first(args, 'file_path', 'absolute_path', 'path', 'dir_path');
    return p === undefined ? {} : { file_path: p };
  };
  switch (name) {
    case 'run_shell_command':
      return ['Bash', { command: str(args.command) ?? '' }];
    case 'read_file':
      return ['Read', path()];
    case 'write_file':
      return ['Write', { ...path(), content: str(args.content) ?? '' }];
    case 'replace':
      return [
        'Edit',
        {
          ...path(),
          old_string: str(args.old_string) ?? '',
          new_string: str(args.new_string) ?? '',
        },
      ];
    case 'glob':
      return ['Glob', args];
    case 'search_file_content':
    case 'grep':
    case 'grep_search':
      return ['Grep', args];
    case 'list_directory': {
      const p = first(args, 'path', 'dir_path');
      return ['LS', p === undefined ? {} : { path: p }];
    }
    case 'web_fetch': {
      const url = str(args.url) ?? /https?:\/\/\S+/.exec(str(args.prompt) ?? '')?.[0];
      return ['WebFetch', url ? { url } : args];
    }
    case 'google_web_search':
      return ['WebSearch', args];
  }
  if (/^mcp_[^_]/.test(name)) return [mcpName(name, displayName), args];
  return [name, args];
}

/** Text blocks inside an MCP error ("… with response: [{functionResponse: {response: {content:
 * [{type: text, text}]}}}]"), else the message itself. */
function mcpErrorText(error: string): string {
  const m = /with response: (\[[\s\S]*\])\s*$/.exec(error);
  if (!m) return error;
  const texts: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (isObj(v)) {
      if (v.type === 'text' && typeof v.text === 'string') texts.push(v.text);
      else Object.values(v).forEach(walk);
    }
  };
  try {
    walk(JSON.parse(m[1] ?? ''));
  } catch {
    return error;
  }
  return texts.length ? texts.join('\n') : error;
}

/** Result text and whether it failed; a non-zero shell exit leads with `Exit code N` as in Claude
 * Code, and a hook block with Claude Code's hook-error header, so both normalize the same way. */
function outputOf(call: Json, tool: string): { text: string; isError: boolean } {
  const results = Array.isArray(call.result) ? call.result : [];
  const fr = results.map((r) =>
    isObj(r) && isObj(r.functionResponse) ? r.functionResponse : null,
  );
  const response = fr.find((r) => r && isObj(r.response))?.response as Json | undefined;
  const error = response ? response.error : undefined;
  const raw = response
    ? (str(error) ?? str(response.output) ?? JSON.stringify(error ?? response.output ?? response))
    : '';
  let isError = error !== undefined || (call.status !== undefined && call.status !== 'success');
  const wrapped = UNTRUSTED.exec(raw);
  let text = (wrapped ? (wrapped[1] ?? '') : raw.replace(HOOK_CONTEXT, '')).trim();

  if (tool === 'Bash' && wrapped) {
    const lines = text.split('\n');
    let exit: number | undefined;
    while (lines.length && SHELL_META.test(lines.at(-1) ?? '')) {
      const line = lines.pop() ?? '';
      const code = /^Exit Code: (-?\d+)$/.exec(line);
      if (code) exit = Number(code[1]);
      if (/^Signal: (?!\(none\))/.test(line)) isError = true;
    }
    text = lines.join('\n').replace(/^Output: ?/, '');
    if (text.trim() === '(empty)') text = '';
    if (exit !== undefined && exit !== 0) {
      isError = true;
      text = `Exit code ${exit}\n${text}`;
    }
  }
  if (typeof error === 'string') {
    if (error.startsWith('Tool execution blocked:'))
      text = `PreToolUse:${tool} hook error: ${error}`;
    else if (tool.startsWith('mcp__')) text = mcpErrorText(error);
  }
  // ponytail: assumed; a cancelled call is the user declining it, as Claude Code words it.
  if (call.status === 'cancelled' && !text.startsWith('PreToolUse:')) {
    text = `The tool use was rejected${text ? `: ${text}` : ''}`;
  }
  return { text, isError };
}

/** Human text of a user record: text parts, Twice's hook context removed. */
function userText(content: unknown): string {
  if (typeof content === 'string') return content.replace(HOOK_CONTEXT, '').trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (isObj(p) ? (str(p.text) ?? '') : ''))
    .map((t) => t.replace(HOOK_CONTEXT, '').trim())
    .filter(Boolean)
    .join('\n');
}

type Base = Omit<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'>;

/**
 * Parse one chat log into canonical events, in record order. `seen` is shared across files so an
 * event copied into another file (a resumed session) is counted once.
 */
export function parseGeminiSession(
  file: string,
  text: string,
  seen = new Set<string>(),
  runtime: Runtime = RT,
): { file: string; events: Event[] } {
  const events: Event[] = [];
  const records = new Map<string, Json>();
  let sessionId: string | undefined;
  // A record written again (same id) replaces the earlier copy's fields, keeping its place.
  const take = (r: unknown) => {
    const id = isObj(r) ? safe(r.id) : undefined;
    if (id && isObj(r)) records.set(id, { ...records.get(id), ...r });
  };

  text.split('\n').forEach((raw, n) => {
    if (!raw.trim()) return;
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      return; // partial line from a session still being written
    }
    if (!isObj(line)) return;
    if (isObj(line.$set)) {
      sessionId = safe(line.$set.sessionId) ?? sessionId;
      if (Array.isArray(line.$set.messages)) line.$set.messages.forEach(take);
    } else if (n === 0 && typeof line.sessionId === 'string' && line.type === undefined) {
      sessionId = safe(line.sessionId);
    } else if (typeof line.type === 'string') {
      take(line);
    }
  });
  if (!sessionId) return { file, events };

  // The workspace, from the session context Gemini CLI injects as the first user message.
  let cwd: string | undefined;
  for (const r of records.values()) {
    const m = r.type === 'user' ? WORKSPACE.exec(userText(r.content)) : null;
    if (m?.[1]) {
      cwd = m[1].trim();
      break;
    }
  }
  const prefix = `${runtime}:${sessionId}`;
  const push = (
    ts: string,
    model: string | undefined,
    e: Pick<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'> & {
      refCallId?: string;
    },
  ) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    const base: Base = {
      ts,
      sessionId: sessionId as string,
      stream: 'main',
      runtime,
      channel: 'transcript-backfill',
      sidechain: false,
      featVer: FEAT_VER,
      ...(cwd ? { workspace: workspaceOf(cwd) } : {}),
      ...(model && e.actor === 'agent' ? { model } : {}),
    };
    events.push({ ...base, ...e });
  };

  for (const [recordId, r] of records) {
    const ts = str(r.timestamp) ?? '';
    if (r.type === 'user') {
      const t = userText(r.displayContent ?? r.content);
      if (!t || INJECTED.test(t) || isTwiceText(t)) continue;
      // Backfilled text could have been written by the agent: unattested (THREAT_MODEL.md).
      push(ts, undefined, {
        id: `${prefix}:user:${recordId}`,
        actor: 'user',
        kind: 'user_message',
        provenance: 'user-said-unattested',
        features: messageFeatures(t),
        payload: { text: t },
      });
      continue;
    }
    if (r.type !== 'gemini') continue;
    const model = str(r.model);
    for (const c of Array.isArray(r.toolCalls) ? r.toolCalls : []) {
      const callId = isObj(c) ? safe(c.id) : undefined;
      if (!isObj(c) || !callId) continue;
      const name = String(c.name ?? '');
      const [tool, input] = asClaudeTool(name, isObj(c.args) ? c.args : {}, c.displayName);
      const features: Features = callFeatures(tool, input);
      push(ts, model, {
        id: `${prefix}:call:${callId}`,
        actor: 'agent',
        kind: 'tool_call',
        provenance: 'agent-action',
        features,
        payload: { input, tool: name },
      });
      const out = outputOf(c, tool);
      push(str(c.timestamp) ?? ts, model, {
        id: `${prefix}:result:${callId}`,
        actor: 'tool',
        kind: 'tool_result',
        provenance: 'observed-outcome',
        refCallId: `${prefix}:call:${callId}`,
        features: resultFeatures(features, out.text, out.isError, cwd),
        payload: { text: out.text },
      });
    }
    const u = isObj(r.tokens) ? r.tokens : undefined;
    if (u) {
      const k = (x: string) => (typeof u[x] === 'number' ? (u[x] as number) : 0);
      // Gemini's input count includes the cached part; cached input at a fixed 10% weight and
      // thinking billed as output, as for the other runtimes.
      const cached = Math.min(k('cached'), k('input'));
      const tokens = k('input') - cached + 0.1 * cached + k('output') + k('thoughts');
      push(ts, model, {
        id: `${prefix}:usage:${recordId}`,
        actor: 'agent',
        kind: 'usage',
        provenance: 'observed-outcome',
        features: { messageId: recordId, tokens },
        payload: {},
      });
    }
  }
  return { file, events };
}
