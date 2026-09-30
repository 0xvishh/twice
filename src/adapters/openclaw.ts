// OpenClaw adapter: an agent's SQLite store normalized into canonical v2 events, with the same
// features and action keys as Claude Code (exec -> Bash, read -> Read, …; hooks.ts).
//
// Format observed on OpenClaw 2026.9.7: <state>/agents/<agent id>/agent/openclaw-agent.sqlite
// (WAL), read only. transcript_events(session_id, seq, event_json | event_zstd): one event per
// row, in seq order:
// - {type: session, id, cwd}: the workspace.
// - {type: message, message: {role: user, content}} (a string or text blocks),
//   {role: assistant, content: [{type: toolCall, id, name, arguments}], model},
//   {role: toolResult, toolCallId, content: [{type: text, text}], details: {status, exitCode},
//   isError}. A blocked call's result is the hook's reason, status "blocked".
// Text OpenClaw adds in the user's place (`<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>`) is not the user.
// The user's message is stored as typed (a plugin's prependContext is not); a result as the model
// saw it (a plugin's appended block included).

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as zlib from 'node:zlib';
import { type Event, FEAT_VER, type Features, type Runtime } from '../events.ts';
import { callFeatures, isTwiceText, messageFeatures, resultFeatures } from '../features.ts';
import { workspaceOf } from './claude-code.ts';
import { openclawDbOf, openclawOutput, openclawState, openclawTool } from './hooks.ts';

/** Every agent's store under the state dir. */
export async function findOpenclawDbs(): Promise<string[]> {
  const agents = join(openclawState(), 'agents');
  if (!existsSync(agents)) return [];
  return readdirSync(agents)
    .map(openclawDbOf)
    .filter((f) => existsSync(f))
    .sort();
}

const RT: Runtime = 'openclaw';
const SAFE_ID = /^[\w.-]{1,128}$/;
const INTERNAL = /^\s*<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const safe = (v: unknown): string | undefined => {
  const s = str(v);
  return s && SAFE_ID.test(s) ? s : undefined;
};
const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content : [])
        .map((b) => (isObj(b) && b.type === 'text' ? (str(b.text) ?? '') : ''))
        .join('\n');

/** A row's event: JSON text, or zstd-compressed JSON (large events); undefined if unreadable. */
function eventOf(row: Record<string, unknown>): Json | undefined {
  try {
    const raw =
      typeof row.event_json === 'string'
        ? row.event_json
        : row.event_zstd instanceof Uint8Array && typeof zlib.zstdDecompressSync === 'function'
          ? zlib.zstdDecompressSync(row.event_zstd).toString('utf8')
          : '';
    const e: unknown = raw ? JSON.parse(raw) : undefined;
    return isObj(e) ? e : undefined;
  } catch {
    return undefined;
  }
}

type Base = Omit<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'>;

/** The sessions of an agent's store (only `sessionId`'s when given) as canonical events. */
export function parseOpenclawDb(
  file: string,
  sessionId?: string,
  seen = new Set<string>(),
): { file: string; events: Event[] } {
  const events: Event[] = [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT session_id, seq, event_json, event_zstd FROM transcript_events
         ${sessionId ? 'WHERE session_id = ?' : ''} ORDER BY session_id, seq`,
      )
      .all(...(sessionId ? [sessionId] : []));
    let sid: string | undefined;
    let cwd: string | undefined;
    const calls = new Map<string, Features>();
    for (const row of rows) {
      if (row.session_id !== sid) {
        sid = safe(row.session_id);
        cwd = undefined;
        calls.clear();
      }
      const e = eventOf(row);
      if (!sid || !e) continue;
      if (e.type === 'session') cwd = str(e.cwd) ?? cwd;
      const m = e.type === 'message' && isObj(e.message) ? e.message : undefined;
      const eventId = safe(e.id);
      if (!m || !eventId) continue;
      const ts = str(e.timestamp) ?? '';
      const prefix = `${RT}:${sid}`;
      const model = str(m.model);
      const push = (ev: Omit<Event, keyof Base> & { refCallId?: string }) => {
        if (seen.has(ev.id)) return;
        seen.add(ev.id);
        events.push({
          ts,
          sessionId: sid as string,
          stream: 'main',
          runtime: RT,
          channel: 'transcript-backfill',
          sidechain: false,
          featVer: FEAT_VER,
          ...(cwd ? { workspace: workspaceOf(cwd) } : {}),
          ...(model && ev.actor === 'agent' ? { model } : {}),
          ...ev,
        });
      };
      if (m.role === 'user') {
        const t = text(m.content).trim();
        if (!t || INTERNAL.test(t) || isTwiceText(t)) continue;
        // Backfilled text could have been written by the agent: unattested (THREAT_MODEL.md).
        push({
          id: `${prefix}:user:${eventId}`,
          actor: 'user',
          kind: 'user_message',
          provenance: 'user-said-unattested',
          features: messageFeatures(t),
          payload: { text: t },
        });
      } else if (m.role === 'assistant') {
        for (const c of Array.isArray(m.content) ? m.content : []) {
          const callId = isObj(c) && c.type === 'toolCall' ? safe(c.id) : undefined;
          if (!isObj(c) || !callId) continue;
          const name = str(c.name) ?? '';
          const [tool, input] = openclawTool(name, isObj(c.arguments) ? c.arguments : {});
          const features = callFeatures(tool, input);
          calls.set(callId, features);
          push({
            id: `${prefix}:call:${callId}`,
            actor: 'agent',
            kind: 'tool_call',
            provenance: 'agent-action',
            features,
            payload: { input, tool: name },
          });
        }
      } else if (m.role === 'toolResult') {
        const callId = safe(m.toolCallId);
        if (!callId) continue;
        const details = isObj(m.details) ? m.details : {};
        const out = openclawOutput(m.content, details.exitCode, m.isError === true);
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
    }
  } finally {
    db.close();
  }
  return { file, events };
}
