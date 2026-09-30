// Hermes Agent adapter: its session store normalized into canonical v2 events, with the same
// features and action keys as Claude Code (terminal -> Bash, read_file -> Read, …; hooks.ts).
//
// Format observed on Hermes Agent 0.19.0: SQLite $HERMES_HOME/state.db (WAL), read only.
// - sessions(id, cwd, git_repo_root, model, started_at, …)
// - messages(id, session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp (s),
//   api_content): role user (content is the text as typed; api_content adds injected context),
//   assistant (tool_calls: JSON [{id, function: {name, arguments (JSON text)}}]), tool (content is
//   the result; a terminal result is JSON {output, exit_code, error}).
// Hermes' own messages stored as the user's (a background notice `[SYSTEM: …`, a skill command's
// expansion `[IMPORTANT: …`) are not the user and are skipped.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type Event, FEAT_VER, type Features, type Runtime } from '../events.ts';
import { callFeatures, isTwiceText, messageFeatures, resultFeatures } from '../features.ts';
import { workspaceOf } from './claude-code.ts';
import { HERMES_NOTICE, hermesHome, hermesOutput, hermesTool } from './hooks.ts';

export const defaultHermesDb = () => join(hermesHome(), 'state.db');

export const findHermesDbs = async (): Promise<string[]> =>
  existsSync(defaultHermesDb()) ? [defaultHermesDb()] : [];

const RT: Runtime = 'hermes';
const SAFE_ID = /^[\w.-]{1,128}$/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const safe = (v: unknown): string | undefined => {
  const s = str(v);
  return s && SAFE_ID.test(s) ? s : undefined;
};
const json = (v: unknown): unknown => {
  try {
    return JSON.parse(str(v) ?? '');
  } catch {
    return undefined;
  }
};

type Base = Omit<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'>;

/** The sessions of a Hermes state.db (only `sessionId`'s when given) as canonical events. */
export function parseHermesDb(
  file: string,
  sessionId?: string,
  seen = new Set<string>(),
): { file: string; events: Event[] } {
  const events: Event[] = [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const sessions = db
      .prepare(
        `SELECT id, cwd, git_repo_root, model FROM sessions ${sessionId ? 'WHERE id = ?' : ''} ORDER BY started_at, id`,
      )
      .all(...(sessionId ? [sessionId] : []));
    const rows = db.prepare(
      `SELECT id, role, content, tool_call_id, tool_calls, timestamp FROM messages
       WHERE session_id = ? ORDER BY id`,
    );
    for (const s of sessions) {
      const sid = safe(s.id);
      if (!sid) continue;
      const cwd = str(s.cwd) ?? str(s.git_repo_root);
      const model = str(s.model);
      const prefix = `${RT}:${sid}`;
      const push = (ts: string, e: Omit<Event, keyof Base> & { refCallId?: string }) => {
        if (seen.has(e.id)) return;
        seen.add(e.id);
        events.push({
          ts,
          sessionId: sid,
          stream: 'main',
          runtime: RT,
          channel: 'transcript-backfill',
          sidechain: false,
          featVer: FEAT_VER,
          ...(cwd ? { workspace: workspaceOf(cwd) } : {}),
          ...(model && e.actor === 'agent' ? { model } : {}),
          ...e,
        });
      };
      const calls = new Map<string, Features>();
      for (const m of rows.all(sid)) {
        const ts =
          typeof m.timestamp === 'number' ? new Date(m.timestamp * 1000).toISOString() : '';
        const text = str(m.content) ?? '';
        if (m.role === 'user') {
          const t = text.trim();
          if (!t || HERMES_NOTICE.test(t) || isTwiceText(t)) continue;
          // Backfilled text could have been written by the agent: unattested (THREAT_MODEL.md).
          push(ts, {
            id: `${prefix}:user:${String(m.id)}`,
            actor: 'user',
            kind: 'user_message',
            provenance: 'user-said-unattested',
            features: messageFeatures(t),
            payload: { text: t },
          });
        } else if (m.role === 'assistant') {
          const list = json(m.tool_calls);
          for (const c of Array.isArray(list) ? list : []) {
            const callId = isObj(c) ? safe(c.id) : undefined;
            const fn = isObj(c) && isObj(c.function) ? c.function : undefined;
            if (!callId || !fn) continue;
            const args = json(fn.arguments);
            const name = str(fn.name) ?? '';
            const [tool, input] = hermesTool(name, isObj(args) ? args : {});
            const features = callFeatures(tool, input);
            calls.set(callId, features);
            push(ts, {
              id: `${prefix}:call:${callId}`,
              actor: 'agent',
              kind: 'tool_call',
              provenance: 'agent-action',
              features,
              payload: { input, tool: name },
            });
          }
        } else if (m.role === 'tool') {
          const callId = safe(m.tool_call_id);
          if (!callId) continue;
          const out = hermesOutput(text, false);
          push(ts, {
            id: `${prefix}:result:${callId}`,
            actor: 'tool',
            kind: 'tool_result',
            provenance: 'observed-outcome',
            refCallId: `${prefix}:call:${callId}`,
            features: resultFeatures(calls.get(callId), out.text, out.isError, cwd),
            payload: { text: out.text },
          });
        }
      }
    }
  } finally {
    db.close();
  }
  return { file, events };
}
