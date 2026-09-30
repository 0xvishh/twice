// Twice's plugins for agents whose hooks are in-process code, not shell commands: each forwards the
// agent's own hook arguments to `twice hook <event> <runtime>` (the same process every other agent
// runs) and turns the answer, Claude Code's hook output, into the agent's own return value. They
// fail open: any error, timeout or empty answer changes nothing. `twice install --agent …` writes
// them with the hook command baked in. Verified on Hermes Agent 0.19.0 and OpenClaw 2026.9.7.

/** Hermes Agent (Python): $HERMES_HOME/plugins/twice/{plugin.yaml, __init__.py}. */
export function hermesPlugin(command: string[]): Record<string, string> {
  return {
    'plugin.yaml': `name: twice
version: "1"
description: Twice, an experience layer - learns from what this agent did and steers the next call
kind: standalone
`,
    '__init__.py': `# ${PLUGIN_MARKER}
# Hermes hooks -> \`twice hook <hook> hermes\` (JSON on stdin) -> Hermes' own return values:
# pre_llm_call {"context"} (the session-start brief on the first turn, then the prompt's), a
# pre_tool_call block, a transform_tool_result with Twice's hint appended. Fails open.
import json
import os
import subprocess

COMMAND = ${JSON.stringify(command)}
TIMEOUT_S = 5
KEYS = ("session_id", "turn_id", "user_message", "is_first_turn", "model", "platform",
        "tool_name", "args", "result", "tool_call_id", "status", "error_type", "error_message")


def _twice(event, kw):
    try:
        data = {k: kw[k] for k in KEYS if k in kw}
        data["hook_event_name"] = event
        data["cwd"] = os.getcwd()
        p = subprocess.run(COMMAND + ["hook", event, "hermes"], input=json.dumps(data, default=str),
                           capture_output=True, text=True, timeout=TIMEOUT_S)
        spec = json.loads(p.stdout).get("hookSpecificOutput") if p.stdout.strip() else None
        return spec if isinstance(spec, dict) else {}
    except Exception:
        return {}


def _context(spec):
    c = spec.get("additionalContext")
    return c if isinstance(c, str) and c else ""


def pre_llm_call(**kw):
    parts = [_context(_twice("on_session_start", kw))] if kw.get("is_first_turn") else []
    parts.append(_context(_twice("pre_llm_call", kw)))
    text = "\\n\\n".join(p for p in parts if p)
    return {"context": text} if text else None


def pre_tool_call(**kw):
    spec = _twice("pre_tool_call", kw)
    reason = spec.get("permissionDecisionReason")
    if spec.get("permissionDecision") == "deny" and isinstance(reason, str) and reason:
        return {"action": "block", "message": reason}
    return None


def transform_tool_result(**kw):
    text = _context(_twice("transform_tool_result", kw))
    result = kw.get("result")
    return result + "\\n\\n" + text if text and isinstance(result, str) else None


def on_session_end(**kw):
    _twice("on_session_end", kw)


def register(ctx):
    ctx.register_hook("pre_llm_call", pre_llm_call)
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("transform_tool_result", transform_tool_result)
    ctx.register_hook("on_session_end", on_session_end)
`,
  };
}

/** OpenClaw (JavaScript): a plugin directory, loaded from `plugins.load.paths`. */
export function openclawPlugin(command: string[]): Record<string, string> {
  return {
    'package.json': `${JSON.stringify({ name: 'twice-openclaw', version: '1.0.0', type: 'module', openclaw: { extensions: ['./index.js'] } }, null, 2)}\n`,
    'openclaw.plugin.json': `${JSON.stringify(
      {
        id: 'twice',
        name: 'Twice',
        description:
          'Twice, an experience layer: learns from what this agent did and steers the next call',
        activation: { onStartup: true },
        contracts: { agentToolResultMiddleware: ['openclaw'] },
        configSchema: { type: 'object', additionalProperties: false, properties: {} },
      },
      null,
      2,
    )}\n`,
    'index.js': `// ${PLUGIN_MARKER}
// OpenClaw hooks -> \`twice hook <hook> openclaw\` (JSON on stdin) -> OpenClaw's own return values:
// before_prompt_build {prependContext} (the session-start brief on a session's first turn here,
// then the prompt's; user-triggered turns only), before_tool_call {block, blockReason}, the tool
// result middleware (Twice's hint appended as a text block), agent_end (the turn's end). Fails
// open: an error, a timeout or no answer changes nothing.
import { execFile } from 'node:child_process';

const COMMAND = ${JSON.stringify(command)};
const TIMEOUT_MS = 5000;
const cwdOf = new Map();
const briefed = new Set();

function twice(event, data) {
  return new Promise((done) => {
    try {
      const child = execFile(
        COMMAND[0],
        [...COMMAND.slice(1), 'hook', event, 'openclaw'],
        { timeout: TIMEOUT_MS, encoding: 'utf8' },
        (error, stdout) => {
          try {
            const spec = !error && stdout.trim() ? JSON.parse(stdout).hookSpecificOutput : undefined;
            done(spec && typeof spec === 'object' ? spec : {});
          } catch {
            done({});
          }
        },
      );
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify({ ...data, hook_event_name: event }));
    } catch {
      done({});
    }
  });
}

const context = (spec) => (typeof spec.additionalContext === 'string' ? spec.additionalContext : '');
const textOf = (content) =>
  Array.isArray(content)
    ? content.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\\n')
    : typeof content === 'string' ? content : '';

export default {
  id: 'twice',
  name: 'Twice',
  description: 'Twice, an experience layer',
  register(api) {
    api.on('before_prompt_build', async (event, ctx) => {
      // Heartbeats, cron and other agents' turns are not the user.
      if (ctx?.trigger !== 'user' || !ctx.sessionId) return undefined;
      const base = { session_id: ctx.sessionId, agent_id: ctx.agentId, cwd: ctx.workspaceDir };
      cwdOf.set(ctx.sessionId, ctx.workspaceDir);
      const parts = [];
      if (!briefed.has(ctx.sessionId)) {
        briefed.add(ctx.sessionId);
        parts.push(context(await twice('session_start', base)));
      }
      parts.push(context(await twice('before_prompt_build', { ...base, prompt: event?.prompt })));
      const text = parts.filter(Boolean).join('\\n\\n');
      return text ? { prependContext: text } : undefined;
    });
    api.on('before_tool_call', async (event, ctx) => {
      const spec = await twice('before_tool_call', {
        session_id: ctx?.sessionId,
        agent_id: ctx?.agentId,
        cwd: cwdOf.get(ctx?.sessionId) ?? process.cwd(),
        tool_name: event?.toolName,
        params: event?.params,
        tool_call_id: event?.toolCallId,
      });
      const reason = spec.permissionDecisionReason;
      return spec.permissionDecision === 'deny' && typeof reason === 'string' && reason
        ? { block: true, blockReason: reason }
        : undefined;
    });
    api.registerAgentToolResultMiddleware(
      async (event, ctx) => {
        const result = event?.result ?? {};
        const text = context(
          await twice('tool_result_middleware', {
            session_id: ctx?.sessionId,
            agent_id: ctx?.agentId,
            cwd: event?.cwd,
            tool_name: event?.toolName,
            params: event?.args,
            tool_call_id: event?.toolCallId,
            is_error: event?.isError === true,
            exit_code: result.details?.exitCode,
            text: textOf(result.content),
          }),
        );
        if (!text) return undefined;
        const content = Array.isArray(result.content) ? result.content : [];
        return { result: { ...result, content: [...content, { type: 'text', text }] } };
      },
      { runtimes: ['openclaw'] },
    );
    api.on('agent_end', async (_event, ctx) => {
      if (ctx?.sessionId)
        await twice('agent_end', { session_id: ctx.sessionId, agent_id: ctx.agentId, cwd: ctx.workspaceDir });
    });
  },
};
`,
  };
}

/** The line that marks a plugin file as Twice's (install replaces it, uninstall removes it). */
export const PLUGIN_MARKER =
  'twice plugin: written by `twice install`; `twice uninstall` removes it';
