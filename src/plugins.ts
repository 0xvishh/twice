// Twice's plugins for agents whose hooks are in-process code, not shell commands: each forwards the
// agent's own hook arguments to `twice hook <event> <runtime>` (the same process every other agent
// runs) and turns the answer, Claude Code's hook output, into the agent's own return value. They
// fail open: any error, timeout or empty answer changes nothing. `twice install --agent …` writes
// them with the hook command baked in.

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

/** The line that marks a plugin file as Twice's (install replaces it, uninstall removes it). */
export const PLUGIN_MARKER =
  'twice plugin: written by `twice install`; `twice uninstall` removes it';
