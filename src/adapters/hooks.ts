// Coding-agent hooks other than Claude Code's: their native hook JSON in, the Claude Code-shaped
// input decide() reads out, and decide()'s output back in their native shape. Verified on the real
// CLIs (docs/ARCHITECTURE.md "Hooks (Codex, Gemini CLI)"): Codex CLI 0.159.2 and Gemini CLI
// 0.62.0, driven against a local mock model so their hooks fired for real.
//
// - Codex: Claude Code's events and shapes (Bash {command}, mcp__<server>__<tool>, a deny as
//   permissionDecision), except that there is no PostToolUseFailure: PostToolUse fires for a
//   non-zero exit too, with the output alone. The exit code is in the session's rollout by then
//   (item_completed, keyed by the call id), so a failure is read from there.
// - Gemini CLI: BeforeTool / AfterTool / BeforeAgent (the prompt) / SessionStart / AfterAgent and
//   SessionEnd (the turn and the session end). Tools are run_shell_command, read_file, …, and
//   mcp_<server>_<tool> with mcp_context naming both. No failure event and no call id: a shell
//   failure is `Exit Code: N` in the result, an MCP one tool_response.error; the call id is a
//   digest of the call. A deny is {decision: "deny", reason}; context is
//   hookSpecificOutput.additionalContext.
// - Muse Code (1.4.1): Claude Code's events and output shapes, with its own tool names (bash,
//   read_file {path}, write_file, edit_file {path, find, replace}, search, web_search) and a JSON
//   result ({exit_code, terminal_status, output}); a failed call fires PostToolUseFailure with that
//   JSON as `error`. transcript_path is null: its log is found by session id. Hooks run with the
//   environment cleared (HOME, PATH, SHELL, TERM, PWD), so only default locations are seen.
// - Hermes Agent (0.19.0): in-process Python hooks, forwarded by Twice's plugin (src/plugins.ts)
//   with their own names and keyword arguments: pre_llm_call {user_message, is_first_turn} (the
//   prompt; the session-start brief rides its first turn), pre_tool_call {tool_name, args,
//   tool_call_id}, transform_tool_result {…, result} (a terminal result is JSON {output,
//   exit_code, error}; status stays "ok" for a non-zero exit), on_session_end (each turn's end).
//   Its log is the session's rows in $HERMES_HOME/state.db.
// - OpenClaw (2026.9.7): in-process plugin hooks, forwarded by Twice's plugin with their own
//   names: session_start and before_prompt_build {prompt} (user-triggered turns only),
//   before_tool_call {tool_name, params}, tool_result_middleware {…, exit_code, is_error, text}
//   (the only seam whose change reaches the model after a call), agent_end (the turn's end). Its
//   log is the agent's SQLite store <state>/agents/<agent id>/agent/openclaw-agent.sqlite.
// - Cursor CLI (2026.09.28): shell hooks in ~/.cursor/hooks.json, camelCase events (sessionStart,
//   beforeSubmitPrompt, preToolUse, postToolUse, postToolUseFailure, stop, sessionEnd), session_id
//   the conversation id, `Shell {command, cwd}`. It takes Claude Code's output shapes. Its transcript
//   holds the prompts and calls but no results, so the outcome a post-tool hook sees is spooled
//   (src/hook.ts) and joined at the turn's end to the calls the transcript has.
// Anything unexpected is undefined: the hook does nothing (fail open).

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';

export type HookRuntime =
  | 'claude-code'
  | 'codex'
  | 'gemini'
  | 'muse'
  | 'hermes'
  | 'openclaw'
  | 'cursor';
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The events `twice install` registers, per runtime (their native names). */
export const NATIVE_EVENTS: Record<HookRuntime, readonly string[]> = {
  'claude-code': [
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse',
    'PostToolUseFailure',
    'Stop',
  ],
  codex: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
  gemini: ['SessionStart', 'BeforeAgent', 'BeforeTool', 'AfterTool', 'AfterAgent', 'SessionEnd'],
  muse: [
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse',
    'PostToolUseFailure',
    'Stop',
  ],
  hermes: [
    'on_session_start',
    'pre_llm_call',
    'pre_tool_call',
    'transform_tool_result',
    'on_session_end',
  ],
  openclaw: [
    'session_start',
    'before_prompt_build',
    'before_tool_call',
    'tool_result_middleware',
    'agent_end',
  ],
  cursor: [
    'sessionStart',
    'beforeSubmitPrompt',
    'preToolUse',
    'postToolUse',
    'postToolUseFailure',
    'stop',
    'sessionEnd',
  ],
};

const CURSOR_EVENTS: Record<string, string> = {
  sessionStart: 'SessionStart',
  beforeSubmitPrompt: 'UserPromptSubmit',
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  postToolUseFailure: 'PostToolUseFailure',
  stop: 'Stop',
  sessionEnd: 'Stop',
};

const OPENCLAW_EVENTS: Record<string, string> = {
  session_start: 'SessionStart',
  before_prompt_build: 'UserPromptSubmit',
  before_tool_call: 'PreToolUse',
  tool_result_middleware: 'PostToolUse',
  agent_end: 'Stop',
};

const HERMES_EVENTS: Record<string, string> = {
  on_session_start: 'SessionStart',
  pre_llm_call: 'UserPromptSubmit',
  pre_tool_call: 'PreToolUse',
  transform_tool_result: 'PostToolUse',
  on_session_end: 'Stop',
};

const GEMINI_EVENTS: Record<string, string> = {
  SessionStart: 'SessionStart',
  BeforeAgent: 'UserPromptSubmit',
  BeforeTool: 'PreToolUse',
  AfterTool: 'PostToolUse',
  AfterAgent: 'Stop',
  SessionEnd: 'Stop',
};

export const codexSessions = () =>
  join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
export const geminiTmp = () => join(process.env.GEMINI_CLI_HOME ?? homedir(), '.gemini', 'tmp');
export const museSessions = () =>
  join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'muse', 'sessions');

export const hermesHome = () => process.env.HERMES_HOME ?? join(homedir(), '.hermes');
export const cursorProjects = () => join(homedir(), '.cursor', 'projects');
export const openclawState = () => process.env.OPENCLAW_STATE_DIR ?? join(homedir(), '.openclaw');
/** An OpenClaw agent's store, by agent id (what its hooks name). */
export const openclawDbOf = (agentId: string) =>
  join(openclawState(), 'agents', agentId, 'agent', 'openclaw-agent.sqlite');

const SESSION_ID = /^[\w-]{8,128}$/;
/** How far back a Muse session's day directory is looked for. */
const MUSE_DAYS = 400;

/** Muse Code's log of this session: `<sessions>/YYYY/MM/DD/<session_id>/session.jsonl`, newest
 * day first (the hook input names no path). */
function museLogOf(sid: string): string | undefined {
  const root = realpathSync(museSessions());
  const dirs = (d: string) =>
    readdirSync(d)
      .filter((n) => /^\d+$/.test(n))
      .sort()
      .reverse();
  let days = 0;
  for (const y of dirs(root))
    for (const m of dirs(join(root, y)))
      for (const d of dirs(join(root, y, m))) {
        if (++days > MUSE_DAYS) return undefined;
        const file = join(root, y, m, d, sid, 'session.jsonl');
        if (existsSync(file)) return realpathSync(file).startsWith(root + sep) ? file : undefined;
      }
  return undefined;
}

/** The runtime's own session log for this session, resolved, or undefined (hook input is not
 * trusted: only a file of the right name under the runtime's own directory is read). Codex:
 * `<sessions>/…/rollout-<ts>-<session_id>.jsonl`. Gemini: `<tmp>/<project>/chats/session-<ts>-
 * <first 8 of session_id>.jsonl`. Muse Code: by session id alone (above). Hermes: its state.db,
 * whose rows for this session id are read. OpenClaw: an agent's store under its state dir. Cursor:
 * `<projects>/<workspace>/agent-transcripts/<id>/<id>.jsonl`. */
export function sessionLogOf(
  rt: 'codex' | 'gemini' | 'muse' | 'hermes' | 'openclaw' | 'cursor',
  path: string,
  sid: unknown,
): string | undefined {
  try {
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) return undefined;
    if (rt === 'muse') return museLogOf(sid);
    if (rt === 'hermes') return realpathSync(join(hermesHome(), 'state.db'));
    if (rt === 'cursor') {
      // <projects>/<workspace>/agent-transcripts/<id>/<id>.jsonl
      const file = realpathSync(path);
      const rel = file.startsWith(realpathSync(cursorProjects()) + sep)
        ? file.slice(realpathSync(cursorProjects()).length + 1).split(sep)
        : [];
      return rel.length === 4 &&
        rel[1] === 'agent-transcripts' &&
        rel[2] === sid &&
        rel[3] === `${sid}.jsonl`
        ? file
        : undefined;
    }
    if (rt === 'openclaw') {
      const file = realpathSync(path);
      const agents = realpathSync(join(openclawState(), 'agents')) + sep;
      const rel = file.startsWith(agents) ? file.slice(agents.length).split(sep) : [];
      return rel.length === 3 && rel[1] === 'agent' && rel[2] === 'openclaw-agent.sqlite'
        ? file
        : undefined;
    }
    const file = realpathSync(path);
    const root = realpathSync(rt === 'codex' ? codexSessions() : geminiTmp()) + sep;
    const name = basename(file);
    const ok =
      rt === 'codex'
        ? name.startsWith('rollout-') && name.endsWith(`-${sid}.jsonl`)
        : name.startsWith('session-') &&
          name.endsWith(`-${sid.slice(0, 8)}.jsonl`) &&
          basename(join(file, '..')) === 'chats';
    return ok && file.startsWith(root) ? file : undefined;
  } catch {
    return undefined;
  }
}

/** The last `bytes` of a regular file (non-blocking open: a FIFO must not hang the hook). */
export function tailOf(file: string, bytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return '';
    const n = Math.min(st.size, bytes);
    const buf = Buffer.alloc(n);
    return buf.toString('utf8', 0, readSync(fd, buf, 0, n, st.size - n));
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const ROLLOUT_TAIL = 1 << 20;

/** How Codex's rollout says a call ended: an exit code, or true for a failed MCP call. */
function codexEnded(
  input: Json,
  callId: string,
): { code?: number; failed: boolean; text: string } | undefined {
  const file = sessionLogOf('codex', str(input.transcript_path), input.session_id);
  if (!file) return undefined;
  const lines = tailOf(file, ROLLOUT_TAIL).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i] ?? '';
    if (!l.includes('"item_completed"') || !l.includes(`"id":"${callId}"`)) continue;
    try {
      const item = (JSON.parse(l) as { payload?: { item?: Json } }).payload?.item;
      if (!isObj(item) || item.id !== callId) continue;
      if (typeof item.exit_code === 'number') {
        return {
          code: item.exit_code,
          failed: item.exit_code !== 0,
          text: str(item.aggregated_output),
        };
      }
      const r = isObj(item.result) ? item.result : {};
      const blocks = Array.isArray(r.content) ? r.content : [];
      const text = blocks.map((b) => (isObj(b) ? str(b.text) : '')).join('\n');
      return { failed: item.status === 'failed' || r.isError === true, text };
    } catch {
      // a partial line
    }
  }
  return undefined;
}

// Gemini CLI tools and results, shared with its transcript adapter (src/adapters/gemini.ts).

const ostr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const first = (args: Json, ...keys: string[]): string | undefined =>
  keys.map((k) => ostr(args[k])).find((v) => v !== undefined);
const HOOK_CONTEXT = /<hook_context>[\s\S]*?<\/hook_context>/g;
const UNTRUSTED = /<untrusted_context>\n?([\s\S]*?)\n?<\/untrusted_context>/;
// Trailing status lines of a shell result (older versions add the `(none)` forms).
const SHELL_META =
  /^(?:Exit Code: (?:-?\d+|\(none\))|Signal: .*|Process Group PGID: .*|Background PIDs: .*|Error: \(none\))$/;

/** MCP `mcp_<server>_<tool>` as Claude Code's `mcp__<server>__<tool>`; the displayName tells
 * where the server ends (server names may hold underscores). */
function mcpName(name: string, displayName: unknown): string {
  const m = /^(.+) \((.+) MCP Server\)$/.exec(ostr(displayName) ?? '');
  if (m && name === `mcp_${m[2]}_${m[1]}`) return `mcp__${m[2]}__${m[1]}`;
  const rest = name.slice(4);
  const i = rest.indexOf('_');
  return i > 0 && i < rest.length - 1 ? `mcp__${rest.slice(0, i)}__${rest.slice(i + 1)}` : name;
}

/** A Gemini tool call as the Claude Code tool it is, so features and action keys are the same. */
export function geminiTool(name: string, args: Json, displayName: unknown): [string, Json] {
  const path = (): Json => {
    const p = first(args, 'file_path', 'absolute_path', 'path', 'dir_path');
    return p === undefined ? {} : { file_path: p };
  };
  switch (name) {
    case 'run_shell_command':
      return ['Bash', { command: ostr(args.command) ?? '' }];
    case 'read_file':
      return ['Read', path()];
    case 'write_file':
      return ['Write', { ...path(), content: ostr(args.content) ?? '' }];
    case 'replace':
      return [
        'Edit',
        {
          ...path(),
          old_string: ostr(args.old_string) ?? '',
          new_string: ostr(args.new_string) ?? '',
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
      const url = ostr(args.url) ?? /https?:\/\/\S+/.exec(ostr(args.prompt) ?? '')?.[0];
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
export function geminiOutput(call: Json, tool: string): { text: string; isError: boolean } {
  const results = Array.isArray(call.result) ? call.result : [];
  const fr = results.map((r) =>
    isObj(r) && isObj(r.functionResponse) ? r.functionResponse : null,
  );
  const response = fr.find((r) => r && isObj(r.response))?.response as Json | undefined;
  const error = response ? response.error : undefined;
  const raw = response
    ? (ostr(error) ?? ostr(response.output) ?? JSON.stringify(error ?? response.output ?? response))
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

// Muse Code tools and results, shared with its log adapter (src/adapters/muse.ts).

/** A Muse Code tool call as the Claude Code tool it is. */
export function museTool(name: string, args: Json): [string, Json] {
  const path = ostr(args.path);
  const file = path === undefined ? {} : { file_path: path };
  switch (name) {
    case 'bash':
      return ['Bash', { command: ostr(args.command) ?? '' }];
    case 'read_file':
      return ['Read', file];
    case 'write_file':
      return ['Write', { ...file, content: ostr(args.content) ?? '' }];
    case 'edit_file':
      return [
        'Edit',
        { ...file, old_string: ostr(args.find) ?? '', new_string: ostr(args.replace) ?? '' },
      ];
    case 'search':
      return ['Grep', args];
    case 'web_search':
      return ['WebSearch', args];
  }
  return [name, args];
}

/** A Muse Code result: a shell call's JSON ({exit_code, terminal_status, output}) leads with
 * `Exit code N` when non-zero, as in Claude Code; a hook block gets Claude Code's hook-error header. */
export function museOutput(
  raw: string,
  tool: string,
  failed: boolean,
): { text: string; isError: boolean } {
  const blocked = /^tool blocked by hook: ?/.exec(raw);
  if (blocked)
    return {
      text: `PreToolUse:${tool} hook error: ${raw.slice(blocked[0].length)}`,
      isError: true,
    };
  let r: unknown;
  try {
    r = raw.trimStart().startsWith('{') ? JSON.parse(raw) : undefined;
  } catch {
    r = undefined;
  }
  if (!isObj(r) || typeof r.exit_code !== 'number') return { text: raw, isError: failed };
  const out = str(r.output);
  const isError = failed || r.exit_code !== 0 || r.terminal_status === 'failed';
  return { text: r.exit_code !== 0 ? `Exit code ${r.exit_code}\n${out}` : out, isError };
}

// Hermes Agent tools and results, shared with its log adapter (src/adapters/hermes.ts).

/** A Hermes tool call as the Claude Code tool it is. */
export function hermesTool(name: string, args: Json): [string, Json] {
  const path = ostr(args.path);
  const file = path === undefined ? {} : { file_path: path };
  switch (name) {
    case 'terminal':
      return ['Bash', { command: ostr(args.command) ?? '' }];
    case 'read_file':
      return ['Read', file];
    case 'write_file':
      return ['Write', { ...file, content: ostr(args.content) ?? '' }];
    case 'patch':
      return args.mode === 'replace'
        ? [
            'Edit',
            {
              ...file,
              old_string: ostr(args.old_string) ?? '',
              new_string: ostr(args.new_string) ?? '',
            },
          ]
        : [name, args];
    case 'search_files':
      return ['Grep', args];
    case 'web_search':
      return ['WebSearch', args];
  }
  return [name, args];
}

/** What Hermes puts in the user's place: a background process's completion notice (`[SYSTEM: …`)
 * and a skill command's expansion (`[IMPORTANT: The user has invoked the "…" skill …`, the skill's
 * text, which the agent may have written). Neither is the user's. */
export const HERMES_NOTICE = /^\s*\[(?:SYSTEM|IMPORTANT):/;

/** Twice's context, appended by its Hermes plugin to a result the model sees (and Hermes stores). */
const HERMES_APPENDED = /\n\n\[twice:[\s\S]*$/;

/** A Hermes result: a terminal call's JSON ({output, exit_code, error}) leads with `Exit code N` when
 * non-zero, as in Claude Code; a tool's `{"error": …}` is a failure; Twice's appended context is
 * not the tool's. */
export function hermesOutput(raw: string, failed: boolean): { text: string; isError: boolean } {
  const text = raw.replace(HERMES_APPENDED, '');
  let r: unknown;
  try {
    r = text.trimStart().startsWith('{') ? JSON.parse(text) : undefined;
  } catch {
    r = undefined;
  }
  if (!isObj(r)) return { text, isError: failed };
  if (typeof r.exit_code === 'number') {
    const out = str(r.output);
    const code = r.exit_code;
    return { text: code !== 0 ? `Exit code ${code}\n${out}` : out, isError: failed || code !== 0 };
  }
  const error = typeof r.error === 'string' ? r.error : '';
  return error ? { text: error, isError: true } : { text, isError: failed };
}

// Cursor tools and results, shared with its log adapter (src/adapters/cursor.ts).

/** A Cursor tool call as the Claude Code tool it is (only Shell observed; others keep names). */
export function cursorTool(name: string, args: Json): [string, Json] {
  return name === 'Shell' ? ['Bash', { command: ostr(args.command) ?? '' }] : [name, args];
}

/** A Cursor post-tool hook's outcome: postToolUse's tool_output is JSON {output, exitCode} (a
 * non-zero exit, flattened to 1 in some modes, is a failure); postToolUseFailure's error_message. */
export function cursorOutcome(event: string, input: Json): { text: string; isError: boolean } {
  if (event === 'postToolUseFailure') return { text: str(input.error_message), isError: true };
  const raw = str(input.tool_output);
  let r: unknown;
  try {
    r = raw.trimStart().startsWith('{') ? JSON.parse(raw) : undefined;
  } catch {
    r = undefined;
  }
  if (!isObj(r) || typeof r.exitCode !== 'number') return { text: raw, isError: false };
  const out = str(r.output);
  return r.exitCode
    ? { text: `Exit code ${r.exitCode}\n${out}`, isError: true }
    : { text: out, isError: false };
}

// OpenClaw tools, shared with its log adapter (src/adapters/openclaw.ts).

/** An OpenClaw tool call as the Claude Code tool it is. */
export function openclawTool(name: string, args: Json): [string, Json] {
  const path = ostr(args.path);
  const file = path === undefined ? {} : { file_path: path };
  switch (name) {
    case 'exec':
      return ['Bash', { command: ostr(args.command) ?? '' }];
    case 'read':
      return ['Read', file];
    case 'write':
      return ['Write', { ...file, content: ostr(args.content) ?? '' }];
    case 'edit':
      return ['Edit', file];
    case 'ls':
      return ['LS', path === undefined ? {} : { path }];
  }
  return [name, args];
}

/** An OpenClaw result: text blocks, led with `Exit code N` for a non-zero exit, as in Claude Code
 * (the model sees only the text; the exit code is in details). Takes the blocks the model saw. */
export function openclawOutput(
  content: unknown,
  exitCode: unknown,
  isError: boolean,
): { text: string; isError: boolean } {
  // A text block of Twice's after the first is its appended hint, not the tool's output.
  const blocks = (Array.isArray(content) ? content : []).filter(
    (b, i) => i === 0 || !(isObj(b) && /^\s*\[twice:/.test(str(b.text))),
  );
  const text =
    typeof content === 'string'
      ? content
      : blocks.map((b) => (isObj(b) && b.type === 'text' ? str(b.text) : '')).join('\n');
  const code = typeof exitCode === 'number' ? exitCode : 0;
  return code ? { text: `Exit code ${code}\n${text}`, isError: true } : { text, isError };
}

const INJECTED_CONTEXT = /<hook_context>[\s\S]*?<\/hook_context>\s*/g;
/** A call id for Gemini's id-less calls: FNV-1a twice over the call (the PreToolUse fast path
 * loads no node:crypto). */
function digest(...parts: unknown[]): string {
  const text = JSON.stringify(parts);
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b ^ text.charCodeAt(text.length - 1 - i), 0x811c9dc5) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/**
 * Native hook input -> the Claude Code-shaped input decide() reads, with its event name, or
 * undefined for an event Twice doesn't act on.
 */
export function toCanonical(rt: HookRuntime, event: string, input: Json): Json | undefined {
  if (rt === 'claude-code')
    return { ...input, hook_event_name: str(input.hook_event_name) || event };
  if (rt === 'codex') {
    if (!NATIVE_EVENTS.codex.includes(event)) return undefined;
    const out: Json = { ...input, hook_event_name: event };
    if (event !== 'PostToolUse') return out;
    const ended = codexEnded(input, str(input.tool_use_id));
    if (!ended?.failed) return out;
    const response = typeof input.tool_response === 'string' ? input.tool_response : ended.text;
    const { tool_response: _, ...rest } = out;
    return {
      ...rest,
      hook_event_name: 'PostToolUseFailure',
      error: ended.code ? `Exit code ${ended.code}\n${response}` : response,
      is_interrupt: false,
    };
  }
  if (rt === 'muse') {
    if (!NATIVE_EVENTS.muse.includes(event)) return undefined;
    const out: Json = { ...input, hook_event_name: event };
    if (!event.includes('ToolUse')) return out;
    const [tool, mapped] = museTool(
      str(input.tool_name),
      isObj(input.tool_input) ? input.tool_input : {},
    );
    out.tool_name = tool;
    out.tool_input = mapped;
    if (event === 'PreToolUse') return out;
    const failed = event === 'PostToolUseFailure';
    const res = museOutput(str(failed ? input.error : input.tool_response), tool, failed);
    if (!res.isError) return { ...out, tool_response: res.text };
    const { tool_response: _, ...rest } = out;
    return { ...rest, hook_event_name: 'PostToolUseFailure', error: res.text, is_interrupt: false };
  }
  if (rt === 'cursor') {
    const name = CURSOR_EVENTS[event];
    if (!name) return undefined;
    const roots = Array.isArray(input.workspace_roots) ? input.workspace_roots : [];
    const out: Json = {
      ...input,
      hook_event_name: name,
      session_id: str(input.conversation_id) || str(input.session_id),
      cwd: str(input.cwd) || str(roots[0]),
    };
    if (name === 'UserPromptSubmit' || name === 'SessionStart' || name === 'Stop') return out;
    const [tool, mapped] = cursorTool(
      str(input.tool_name),
      isObj(input.tool_input) ? input.tool_input : {},
    );
    Object.assign(out, { tool_name: tool, tool_input: mapped });
    if (name === 'PreToolUse') return out;
    const res = cursorOutcome(event, input);
    if (!res.isError) return { ...out, hook_event_name: 'PostToolUse', tool_response: res.text };
    return { ...out, hook_event_name: 'PostToolUseFailure', error: res.text, is_interrupt: false };
  }
  if (rt === 'openclaw') {
    const name = OPENCLAW_EVENTS[event];
    if (!name) return undefined;
    const out: Json = { ...input, hook_event_name: name };
    if (name === 'UserPromptSubmit') return { ...out, prompt: str(input.prompt) };
    if (name === 'Stop') {
      const agent = str(input.agent_id);
      return /^[\w-]{1,64}$/.test(agent) ? { ...out, transcript_path: openclawDbOf(agent) } : out;
    }
    if (name !== 'PreToolUse' && name !== 'PostToolUse') return out;
    const [tool, mapped] = openclawTool(
      str(input.tool_name),
      isObj(input.params) ? input.params : {},
    );
    Object.assign(out, {
      tool_name: tool,
      tool_input: mapped,
      tool_use_id: str(input.tool_call_id),
    });
    if (name === 'PreToolUse') return out;
    const res = openclawOutput(input.text, input.exit_code, input.is_error === true);
    if (!res.isError) return { ...out, tool_response: res.text };
    return { ...out, hook_event_name: 'PostToolUseFailure', error: res.text, is_interrupt: false };
  }
  if (rt === 'hermes') {
    const name = HERMES_EVENTS[event];
    if (!name) return undefined;
    const out: Json = { ...input, hook_event_name: name };
    if (name === 'UserPromptSubmit') {
      const prompt = str(input.user_message);
      // Hermes' own messages in the user's place: not the user.
      if (HERMES_NOTICE.test(prompt)) return undefined;
      return { ...out, prompt };
    }
    if (name !== 'PreToolUse' && name !== 'PostToolUse') return out;
    const [tool, mapped] = hermesTool(str(input.tool_name), isObj(input.args) ? input.args : {});
    Object.assign(out, {
      tool_name: tool,
      tool_input: mapped,
      tool_use_id: str(input.tool_call_id),
    });
    if (name === 'PreToolUse') return out;
    const res = hermesOutput(str(input.result), input.status === 'error');
    if (!res.isError) return { ...out, tool_response: res.text };
    return { ...out, hook_event_name: 'PostToolUseFailure', error: res.text, is_interrupt: false };
  }
  const name = GEMINI_EVENTS[event];
  if (!name) return undefined;
  const out: Json = { ...input, hook_event_name: name };
  if (name === 'UserPromptSubmit') {
    // Twice's own session context, prepended by Gemini to the prompt, is not the user's text.
    out.prompt = str(input.prompt).replace(INJECTED_CONTEXT, '').trim();
  }
  if (name !== 'PreToolUse' && name !== 'PostToolUse') return out;
  const args = isObj(input.tool_input) ? input.tool_input : {};
  const mcp = isObj(input.mcp_context) ? input.mcp_context : {};
  const shown =
    mcp.server_name && mcp.tool_name
      ? `${str(mcp.tool_name)} (${str(mcp.server_name)} MCP Server)`
      : '';
  const [tool, mapped] = geminiTool(str(input.tool_name), args, shown);
  out.tool_name = tool;
  out.tool_input = mapped;
  out.tool_use_id = `gem_${digest(input.session_id, input.timestamp, tool, mapped)}`;
  if (name === 'PreToolUse') return out;
  // The result as the transcript records it, read by the transcript adapter's own rules.
  const r = isObj(input.tool_response) ? input.tool_response : {};
  const error = isObj(r.error) ? str(r.error.message) : str(r.error);
  const response = error ? { error } : { output: str(r.llmContent) };
  const res = geminiOutput(
    { result: [{ functionResponse: { response } }], status: error ? 'error' : 'success' },
    tool,
  );
  if (!res.isError) return out;
  return { ...out, hook_event_name: 'PostToolUseFailure', error: res.text, is_interrupt: false };
}

/** decide()'s output -> the runtime's native hook output (undefined: print nothing). */
export function toNative(
  rt: HookRuntime,
  event: string,
  output: Json | undefined,
): Json | undefined {
  const spec = isObj(output?.hookSpecificOutput) ? output.hookSpecificOutput : undefined;
  if (!output || !spec || rt === 'claude-code') return output;
  if (spec.permissionDecision === 'deny') {
    return rt === 'gemini'
      ? { decision: 'deny', reason: str(spec.permissionDecisionReason) }
      : output;
  }
  // Rewrite is Read-only (the hook's rewrite never touches another tool): Codex takes Claude's
  // shape; Gemini's and Muse's read_file args are named differently, so no rewrite (deferred).
  if (spec.permissionDecision === 'allow') return rt === 'codex' ? output : undefined;
  const context = str(spec.additionalContext);
  if (!context) return undefined;
  // Cursor reads its own key on every event (the nested one only on tool events).
  if (rt === 'cursor') return { additional_context: context };
  return { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
}
