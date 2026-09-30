// Muse Code adapter: its session logs normalized into canonical v2 events, with the same features
// and action keys as Claude Code (bash -> Bash, read_file -> Read, …; src/adapters/hooks.ts).
//
// Format observed on Muse Code 1.4.1; parsed tolerantly, unknown lines and record kinds ignored:
// - ${XDG_DATA_HOME:-~/.local/share}/muse/sessions/YYYY/MM/DD/<session id>/session.jsonl,
//   append-only JSONL of records {id, stream: {kind: session, id}, sequence, recorded_at (µs),
//   payload}. Some lines are frames {retained_frame, children: [{record_json}]} holding records.
// - payload {kind: metadata, record: {workspace_root, model_id}}: the workspace.
// - payload {kind: run, event}: event.kind `started` {prompt} (the user's prompt),
//   `assistant_tool_calls_committed` {tool_calls: [{call_id, name, args (JSON text)}]},
//   `tool_result_batch_committed` {results: [{tool_call_id, text}]} (a shell result is JSON
//   {exit_code, terminal_status, output}; a hook block is `tool blocked by hook: <reason>`),
//   `model_completed` {model, usage: {input_tokens, cached_tokens, output_tokens,
//   reasoning_tokens}}.

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type Event, FEAT_VER, type Features, type Runtime } from '../events.ts';
import { callFeatures, isTwiceText, messageFeatures, resultFeatures } from '../features.ts';
import { workspaceOf } from './claude-code.ts';
import { museOutput, museSessions, museTool } from './hooks.ts';

export const defaultMuseRoot = museSessions;

export async function findMuseSessions(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name === 'session.jsonl')
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

const RT: Runtime = 'muse';
const SAFE_ID = /^[\w.-]{1,128}$/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const safe = (v: unknown): string | undefined => {
  const s = str(v);
  return s && SAFE_ID.test(s) ? s : undefined;
};

/** The records of a line: itself, or a frame's children. */
function recordsOf(line: Json): Json[] {
  if (!Array.isArray(line.children)) return [line];
  return line.children.flatMap((c) => {
    try {
      const r: unknown = isObj(c) ? JSON.parse(str(c.record_json) ?? '') : undefined;
      return isObj(r) ? [r] : [];
    } catch {
      return [];
    }
  });
}

/** One session log into canonical events, in record order; `seen` dedupes across files. */
export function parseMuseSession(
  file: string,
  text: string,
  seen = new Set<string>(),
): { file: string; events: Event[] } {
  const events: Event[] = [];
  const records: Json[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    try {
      const line: unknown = JSON.parse(raw);
      if (isObj(line)) records.push(...recordsOf(line));
    } catch {
      // a partial line from a session still being written
    }
  }
  // The session's own stream only (a child agent's records name another stream).
  const main = records.find((r) => isObj(r.stream) && r.stream.kind === 'session');
  const sessionId = main && isObj(main.stream) ? safe(main.stream.id) : undefined;
  if (!sessionId) return { file, events };
  const mine = records.filter(
    (r) => isObj(r.stream) && r.stream.kind === 'session' && r.stream.id === sessionId,
  );
  let cwd: string | undefined;
  let model: string | undefined;
  for (const r of mine) {
    const p = isObj(r.payload) ? r.payload : {};
    if (p.kind === 'metadata' && isObj(p.record)) {
      cwd ??= str(p.record.workspace_root);
      model ??= str(p.record.model_id);
    }
  }
  const prefix = `${RT}:${sessionId}`;
  const push = (ts: string, e: Omit<Event, keyof Base> & { refCallId?: string }) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    events.push({
      ts,
      sessionId,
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
  const calls = new Map<string, { tool: string; features: Features }>();

  for (const r of mine) {
    const p = isObj(r.payload) ? r.payload : {};
    const ev = isObj(p.event) ? p.event : undefined;
    const recordId = safe(r.id);
    if (p.kind !== 'run' || !ev || !recordId) continue;
    const at = typeof r.recorded_at === 'number' ? r.recorded_at / 1000 : Number.NaN;
    const ts = Number.isFinite(at) ? new Date(at).toISOString() : '';
    if (ev.kind === 'started') {
      const t = (str(ev.prompt) ?? '').trim();
      if (!t || isTwiceText(t)) continue;
      // Backfilled text could have been written by the agent: unattested (THREAT_MODEL.md).
      push(ts, {
        id: `${prefix}:user:${recordId}`,
        actor: 'user',
        kind: 'user_message',
        provenance: 'user-said-unattested',
        features: messageFeatures(t),
        payload: { text: t },
      });
    } else if (ev.kind === 'assistant_tool_calls_committed') {
      for (const c of Array.isArray(ev.tool_calls) ? ev.tool_calls : []) {
        const callId = isObj(c) ? safe(c.call_id) : undefined;
        if (!isObj(c) || !callId) continue;
        let args: unknown;
        try {
          args = JSON.parse(str(c.args) ?? '{}');
        } catch {
          args = {};
        }
        const name = str(c.name) ?? '';
        const [tool, input] = museTool(name, isObj(args) ? args : {});
        const features = callFeatures(tool, input);
        calls.set(callId, { tool, features });
        push(ts, {
          id: `${prefix}:call:${callId}`,
          actor: 'agent',
          kind: 'tool_call',
          provenance: 'agent-action',
          features,
          payload: { input, tool: name },
        });
      }
    } else if (ev.kind === 'tool_result_batch_committed') {
      for (const x of Array.isArray(ev.results) ? ev.results : []) {
        const callId = isObj(x) ? safe(x.tool_call_id) : undefined;
        if (!isObj(x) || !callId) continue;
        const call = calls.get(callId);
        const out = museOutput(str(x.text) ?? '', call?.tool ?? '', false);
        push(ts, {
          id: `${prefix}:result:${callId}`,
          actor: 'tool',
          kind: 'tool_result',
          provenance: 'observed-outcome',
          refCallId: `${prefix}:call:${callId}`,
          features: resultFeatures(call?.features, out.text, out.isError, cwd),
          payload: { text: out.text },
        });
      }
    } else if (ev.kind === 'model_completed' && isObj(ev.usage)) {
      const u = ev.usage;
      const k = (x: string) => (typeof u[x] === 'number' ? (u[x] as number) : 0);
      // Cached input at a fixed 10% weight and reasoning billed as output, as for the others.
      const cached = Math.min(k('cached_tokens'), k('input_tokens'));
      const tokens =
        k('input_tokens') - cached + 0.1 * cached + k('output_tokens') + k('reasoning_tokens');
      push(ts, {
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

type Base = Omit<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'>;
