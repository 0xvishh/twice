// Codex CLI adapter: finds rollout logs and normalizes them into canonical v2 events, so a lesson
// learned in Claude Code matches the same situation in Codex (same features, same action keys).
//
// Format VERIFIED on Codex CLI 0.159.2 (real `codex exec` runs against a local mock model; see
// docs/ARCHITECTURE.md "Hooks (Codex)"), older shapes kept; unknown line and item types ignored:
// - $CODEX_HOME (default ~/.codex)/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl, append-only.
// - Line = {timestamp, ordinal?, type, payload}. session_meta: {id, cwd, cli_version}; turn_context:
//   {cwd, model}; response_item: an item (below); event_msg: {type: token_count
//   {info.last_token_usage} | item_completed {item} | turn_aborted | …}.
// - Items: message {role, content: [{type: input_text|output_text, text}]}; function_call {name,
//   namespace?, arguments: JSON string, call_id}: shell is `exec_command` {cmd} (older: `shell`
//   {command: argv}), an MCP tool is {namespace: "mcp__<server>", name: "<tool>"} (older:
//   `<server>__<tool>`); custom_tool_call {name, input, call_id} (apply_patch);
//   function_call_output / custom_tool_call_output {call_id, output}: text with a header
//   ("Chunk ID…\nWall time…\nProcess exited with code N\n…Output:\n…"; apply_patch and older
//   logs "Exit code: N\nWall time…\nOutput:\n…"), an MCP result's content blocks
//   [{type: input_text, text}], or older JSON {output, metadata: {exit_code}}.
// - The outcome: item_completed (before the output line) carries it for commands (exit_code,
//   status) and MCP calls (status "failed", result.isError), keyed by call_id. A PreToolUse deny
//   is the output "Command blocked by PreToolUse hook: <reason>…" / "Tool call blocked by …".
// Codex has no message uuids: user, usage and interrupt ids use the line number, stable because
// rollouts are append-only.

import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { type Event, FEAT_VER, type Features } from '../events.ts';
import { callFeatures, isTwiceText, messageFeatures, resultFeatures } from '../features.ts';
import { workspaceOf } from './claude-code.ts';

export function defaultCodexRoot(): string {
  return join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
}

export async function findRollouts(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl'))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

const RT = 'codex';
const SAFE_ID = /^[\w.-]{1,128}$/;
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
// Text Codex injects as a user message that a human didn't type.
const INJECTED = /^\s*(?:<[a-zA-Z][\w-]*>|# AGENTS\.md instructions)/;
const SHELLS = new Set(['shell', 'container.exec', 'local_shell', 'exec_command']);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const safe = (v: unknown): string | undefined => {
  const s = str(v);
  return s && SAFE_ID.test(s) ? s : undefined;
};
const parse = (s: unknown): unknown => {
  if (typeof s !== 'string') return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

/** argv -> one command line, quoted where needed, so features.ts unwraps `bash -lc '…'`. */
const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);
function commandOf(v: unknown): string {
  if (typeof v === 'string') return v;
  return Array.isArray(v) ? v.map((a) => quote(String(a))).join(' ') : '';
}

/** A Codex tool call as the Claude Code tool it is, so features and action keys are the same. */
function asClaudeTool(name: string, args: Json, namespace?: string): [string, Json] {
  if (namespace?.startsWith('mcp__') && /^[\w.-]+$/.test(name))
    return [`${namespace}__${name}`, args];
  if (SHELLS.has(name)) return ['Bash', { command: commandOf(args.command ?? args.cmd) }];
  if (name === 'apply_patch') {
    const patch = str(args.input) ?? '';
    const file = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(patch)?.[1];
    return ['Edit', file ? { file_path: file.trim() } : {}];
  }
  if (/^[\w.-]+__[\w.-]+$/.test(name) && !name.startsWith('mcp__')) return [`mcp__${name}`, args];
  return [name, args];
}

/** Output text and whether it failed; a known non-zero exit leads with `Exit code N` as in Claude
 * Code, so the same failure normalizes the same way. */
function outputOf(raw: unknown, failed?: number | true): { text: string; isError: boolean } {
  const o = parse(raw);
  let text = '';
  let exit: number | undefined = typeof failed === 'number' ? failed : undefined;
  let isError = failed === true;
  if (Array.isArray(o)) {
    // an MCP result's content blocks
    text = o
      .map((b) => (isObj(b) && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
      .replace(/^Wall time: [^\n]*\n(?:Output:\n)?/, '');
  } else if (isObj(o)) {
    text = str(o.output) ?? str(o.content) ?? '';
    const meta = isObj(o.metadata) ? o.metadata : {};
    if (typeof meta.exit_code === 'number') exit = meta.exit_code;
    if (o.success === false) isError = true;
  } else {
    text = typeof o === 'string' ? o : '';
    const m = /^Exit code:? (\d+)/.exec(text);
    const h =
      /^Chunk ID: [^\n]*\n(?:[^\n]*\n)*?Process exited with code (\d+)\n(?:[^\n]*\n)*?Output:\n/.exec(
        text,
      );
    if (m) {
      exit = Number(m[1]);
      text = text.replace(/^Exit code:? \d+\n(?:Wall time:[^\n]*\n)?(?:Output:\n)?/, '');
    } else if (h) {
      exit = Number(h[1]);
      text = text.slice(h[0].length);
    }
    // A hook's deny: features.outcomeOf reads Twice's marker (censored) or a hook block (denied).
    if (/^(?:Command|Tool call) blocked by \w+ hook:/.test(text)) isError = true;
  }
  if (exit !== undefined && exit !== 0) isError = true;
  return { text: isError && exit ? `Exit code ${exit}\n${text}` : text, isError };
}

type Base = Omit<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'>;

/**
 * Parse one rollout file into canonical events, in file order. `seen` is shared across files so an
 * event copied into another file (a resumed session) is counted once.
 */
export function parseRollout(
  file: string,
  text: string,
  seen: Set<string>,
): { file: string; events: Event[] } {
  const events: Event[] = [];
  const calls = new Map<string, Features>();
  /** call_id -> how item_completed says it ended: an exit code, or true for a failed MCP call. */
  const ended = new Map<string, number | true>();
  let sessionId = safe(UUID.exec(basename(file))?.[1]);
  let cwd: string | undefined;
  let agent: string | undefined;
  let model: string | undefined;
  let lastTs = '';
  const push = (
    e: Pick<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'> & {
      refCallId?: string;
    },
  ) => {
    if (!sessionId || seen.has(e.id)) return;
    seen.add(e.id);
    const base: Base = {
      ts: lastTs,
      sessionId,
      stream: 'main',
      runtime: RT,
      channel: 'transcript-backfill',
      sidechain: false,
      featVer: FEAT_VER,
      ...(cwd ? { workspace: workspaceOf(cwd) } : {}),
      ...(agent ? { agent } : {}),
      ...(model && e.actor === 'agent' ? { model } : {}),
    };
    events.push({ ...base, ...e });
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
    const wrapped = typeof line.type === 'string' && isObj(line.payload);
    const p = wrapped ? (line.payload as Json) : line;
    const type = wrapped ? line.type : 'response_item';
    const ts = str(line.timestamp);
    if (ts) lastTs = ts;
    else if (!Number.isNaN(Date.parse(lastTs))) {
      lastTs = new Date(Date.parse(lastTs) + 1).toISOString();
    }

    // Session meta: wrapped, or an older log's bare first line.
    if (type === 'session_meta' || (!wrapped && n === 0 && typeof line.id === 'string')) {
      sessionId = safe(p.id) ?? sessionId;
      cwd = str(p.cwd) ?? cwd;
      if (str(p.cli_version)) agent = `${RT}@${p.cli_version}`;
      model = str(p.model) ?? model;
      if (!ts && str(p.timestamp)) lastTs = str(p.timestamp) ?? '';
      return;
    }
    if (type === 'turn_context') {
      cwd = str(p.cwd) ?? cwd;
      model = str(p.model) ?? model;
      return;
    }
    const prefix = `${RT}:${sessionId}`;
    if (type === 'event_msg') {
      const item = p.type === 'item_completed' && isObj(p.item) ? p.item : undefined;
      const itemId = safe(item?.id);
      if (item && itemId) {
        if (typeof item.exit_code === 'number') ended.set(itemId, item.exit_code);
        else if (item.status === 'failed' || (isObj(item.result) && item.result.isError === true)) {
          ended.set(itemId, true);
        }
      }
      if (p.type === 'turn_aborted' && p.reason === 'interrupted') {
        push({
          id: `${prefix}:interrupt:${n}:0`,
          actor: 'user',
          kind: 'interrupt',
          provenance: 'user-said-unattested',
          features: {},
          payload: {},
        });
      }
      const u = isObj(p.info) && isObj(p.info.last_token_usage) ? p.info.last_token_usage : null;
      if (p.type === 'token_count' && u) {
        const k = (x: string) => (typeof u[x] === 'number' ? (u[x] as number) : 0);
        // ponytail: cached input at a fixed 10% weight, as for Claude Code.
        const cached = k('cached_input_tokens');
        const tokens = k('input_tokens') - cached + k('output_tokens') + 0.1 * cached;
        push({
          id: `${prefix}:usage:t${n}:${n}`,
          actor: 'agent',
          kind: 'usage',
          provenance: 'observed-outcome',
          features: { messageId: `t${n}`, tokens },
          payload: {},
        });
      }
      return;
    }
    if (type !== 'response_item') return;

    if (p.type === 'message' && p.role === 'user') {
      const content = Array.isArray(p.content) ? p.content : [];
      content.forEach((b, i) => {
        const t = isObj(b) ? (str(b.text) ?? '') : '';
        if (!t.trim() || INJECTED.test(t) || isTwiceText(t)) return;
        // Backfilled text could have been written by the agent: unattested (THREAT_MODEL.md).
        push({
          id: `${prefix}:user:${n}:${i}`,
          actor: 'user',
          kind: 'user_message',
          provenance: 'user-said-unattested',
          features: messageFeatures(t),
          payload: { text: t },
        });
      });
      return;
    }

    const callId = safe(p.call_id);
    if (!callId) return;
    if (
      p.type === 'function_call' ||
      p.type === 'custom_tool_call' ||
      p.type === 'local_shell_call'
    ) {
      const args = p.type === 'function_call' ? parse(p.arguments) : { input: p.input };
      const name = p.type === 'local_shell_call' ? 'local_shell' : String(p.name ?? '');
      const input =
        p.type === 'local_shell_call' && isObj(p.action) ? p.action : isObj(args) ? args : {};
      const [tool, mapped] = asClaudeTool(name, input, str(p.namespace));
      const features = callFeatures(tool, mapped);
      calls.set(callId, features);
      push({
        id: `${prefix}:call:${callId}`,
        actor: 'agent',
        kind: 'tool_call',
        provenance: 'agent-action',
        features,
        payload: { input: mapped, tool: name },
      });
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const out = outputOf(p.output, ended.get(callId));
      push({
        id: `${prefix}:result:${callId}`,
        actor: 'tool',
        kind: 'tool_result',
        provenance: 'observed-outcome',
        refCallId: `${prefix}:call:${callId}`,
        features: resultFeatures(calls.get(callId), out.text, out.isError, cwd),
        payload: { text: out.text },
      });
    }
  });
  return { file, events };
}
