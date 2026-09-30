// Cursor CLI adapter: a conversation's transcript, completed with the outcomes its post-tool hooks
// saw, normalized into canonical v2 events (Shell -> Bash, so the action keys are Claude Code's).
//
// Format observed on Cursor CLI 2026.09.28 (the client writes it from the conversation state the
// server checkpoints; that content came from a mock backend here, so its wording is assumed):
// - ~/.cursor/projects/<workspace path, / as ->/agent-transcripts/<id>/<id>.jsonl, JSONL:
//   {role: user, message: {content: [{type: text, text: "<user_query>\n…\n</user_query>"}]}},
//   {role: assistant, message: {content: [{type: text} | {type: tool_use, name, input}]}},
//   {type: turn_ended}. Tool results are not written, nor times: the events are placed 1 ms apart
//   in file order, the last at the file's last write (its mtime), so a later turn follows.
// - The outcomes come from Twice's spool ($TWICE_HOME/cursor/<id>.jsonl, one line per post-tool
//   hook: {id, tool, input, isError, text, cwd}; id is the call's id in Cursor's hooks, which
//   Twice's interventions name, so a matched call takes it). A spooled outcome counts only for a call the
//   transcript has (same tool and input, in order): hook input alone never makes an event.

import { basename, dirname } from 'node:path';
import { type Event, FEAT_VER, type Features, type Runtime } from '../events.ts';
import { callFeatures, isTwiceText, messageFeatures, resultFeatures } from '../features.ts';
import { workspaceOf } from './claude-code.ts';
import { cursorTool } from './hooks.ts';

const RT: Runtime = 'cursor';
const SAFE_ID = /^[\w.-]{1,128}$/;
const QUERY = /^\s*<user_query>\s*([\s\S]*?)\s*<\/user_query>\s*$/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const lines = (text: string): Json[] =>
  text.split('\n').flatMap((l) => {
    try {
      const x: unknown = l.trim() ? JSON.parse(l) : undefined;
      return isObj(x) ? [x] : [];
    } catch {
      return [];
    }
  });

export interface Spooled {
  id?: string;
  tool: string;
  input: Json;
  isError: boolean;
  text: string;
  cwd?: string;
}

/** Cursor's project directory name for a workspace path (every non-alphanumeric run as `-`). */
export const projectDirOf = (cwd: string) =>
  cwd.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** One conversation's transcript, completed with its spooled outcomes. */
export function parseCursorSession(
  file: string,
  text: string,
  spool: string,
  mtimeMs: number,
  seen = new Set<string>(),
): { file: string; events: Event[] } {
  const events: Event[] = [];
  const sid = basename(file, '.jsonl');
  if (!SAFE_ID.test(sid)) return { file, events };
  const outcomes = lines(spool) as unknown as Spooled[];
  // The workspace a hook reported, if it is the one this transcript's project directory names.
  const project = basename(dirname(dirname(dirname(file))));
  const cwd = outcomes.map((o) => str(o.cwd)).find((c) => c && projectDirOf(c) === project);
  const keyOf = (tool: string, input: Json) => JSON.stringify(cursorTool(tool, input));
  const used = new Set<number>();
  const prefix = `${RT}:${sid}`;
  const push = (e: Omit<Event, keyof Base> & { refCallId?: string }) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    events.push({
      ts: '',
      sessionId: sid,
      stream: 'main',
      runtime: RT,
      channel: 'transcript-backfill',
      sidechain: false,
      featVer: FEAT_VER,
      ...(cwd ? { workspace: workspaceOf(cwd) } : {}),
      ...e,
    });
  };
  let n = 0;
  let u = 0;
  for (const l of lines(text)) {
    const m = isObj(l.message) ? l.message : undefined;
    const blocks = m && Array.isArray(m.content) ? m.content.filter(isObj) : [];
    if (l.role === 'user') {
      u++;
      const raw = blocks.map((b) => str(b.text) ?? '').join('\n');
      const t = (QUERY.exec(raw)?.[1] ?? raw).trim();
      if (!t || isTwiceText(t)) continue;
      // Backfilled text could have been written by the agent: unattested (THREAT_MODEL.md).
      push({
        id: `${prefix}:user:${u}`,
        actor: 'user',
        kind: 'user_message',
        provenance: 'user-said-unattested',
        features: messageFeatures(t),
        payload: { text: t },
      });
      continue;
    }
    if (l.role !== 'assistant') continue;
    for (const b of blocks) {
      if (b.type !== 'tool_use') continue;
      const name = str(b.name) ?? '';
      const args = isObj(b.input) ? b.input : {};
      const [tool, input] = cursorTool(name, args);
      const features: Features = callFeatures(tool, input);
      const key = keyOf(name, args);
      const i = outcomes.findIndex(
        (o, j) =>
          !used.has(j) &&
          isObj(o) &&
          keyOf(str(o.tool) ?? '', isObj(o.input) ? o.input : {}) === key,
      );
      const o = outcomes[i];
      if (o) used.add(i);
      n++;
      const ref = o && SAFE_ID.test(str(o.id) ?? '') ? str(o.id) : `${n}`;
      const callId = `${prefix}:call:${ref}`;
      push({
        id: callId,
        actor: 'agent',
        kind: 'tool_call',
        provenance: 'agent-action',
        features,
        payload: { input, tool: name },
      });
      if (!o) continue;
      const out = str(o.text) ?? '';
      push({
        id: `${prefix}:result:${ref}`,
        actor: 'tool',
        kind: 'tool_result',
        provenance: 'observed-outcome',
        refCallId: callId,
        features: resultFeatures(features, out, o.isError === true, cwd),
        payload: { text: out },
      });
    }
  }
  const last = events.length - 1;
  return {
    file,
    events: events.map((e, k) => ({ ...e, ts: new Date(mtimeMs - (last - k)).toISOString() })),
  };
}

type Base = Omit<Event, 'id' | 'actor' | 'kind' | 'provenance' | 'features' | 'payload'>;
