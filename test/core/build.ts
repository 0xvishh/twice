// Synthetic sessions for the v2 core, with the real ingest features (callFeatures/resultFeatures),
// so dataflow tokens and error numbers are the ones a transcript would give.

import type { Event } from '../../src/events.ts';
import { FEAT_VER } from '../../src/events.ts';
import { callFeatures, messageFeatures, resultFeatures } from '../../src/features.ts';

export type Act =
  | { user: string }
  | { sh: string; out?: string; fail?: string; ms?: number }
  | { tool: string; input: Record<string, unknown>; out?: string; fail?: string }
  | { deliver: string; mode?: 'live' | 'holdout'; at?: string };

let clock = Date.parse('2026-09-01T00:00:00.000Z');

/** One session; sessions built later are later (6 h apart: independent). */
export function sess(id: string, acts: Act[], ws = 'ws-a'): Event[] {
  clock += 6 * 3600_000;
  let t = clock;
  let n = 0;
  const out: Event[] = [];
  const push = (
    e: Omit<Event, 'ts' | 'lts' | 'sessionId' | 'runtime' | 'workspace' | 'featVer'>,
  ) => {
    const ts = new Date(t).toISOString();
    t += 1000;
    out.push({
      ...e,
      ts,
      lts: ts,
      sessionId: id,
      runtime: 'lab',
      workspace: ws,
      featVer: FEAT_VER,
    } as Event);
  };
  for (const a of acts) {
    n++;
    if ('user' in a) {
      push({
        id: `lab:${id}:user:${n}`,
        stream: 'main',
        channel: 'lab',
        actor: 'user',
        kind: 'user_message',
        provenance: 'user-said',
        sidechain: false,
        features: messageFeatures(a.user),
        payload: { text: a.user },
      });
      continue;
    }
    if ('deliver' in a) {
      push({
        id: `lab:${id}:int:${n}`,
        stream: 'main',
        channel: 'lab',
        actor: 'twice',
        kind: 'intervention',
        provenance: 'twice',
        sidechain: false,
        features: {},
        payload: {
          objectId: a.deliver,
          level: 'context',
          at: a.at ?? 'session_start',
          mode: a.mode ?? 'live',
        },
      });
      continue;
    }
    const [tool, input] = 'sh' in a ? ['Bash', { command: a.sh }] : [a.tool, a.input];
    const cf = callFeatures(tool, input);
    const callId = `lab:${id}:call:t${n}`;
    push({
      id: callId,
      stream: 'main',
      channel: 'lab',
      actor: 'agent',
      kind: 'tool_call',
      provenance: 'agent-action',
      sidechain: false,
      features: cf,
      payload: { input },
    });
    if ('ms' in a && a.ms) t += a.ms;
    const text = a.fail ?? a.out ?? '';
    push({
      id: `lab:${id}:result:t${n}`,
      stream: 'main',
      channel: 'lab',
      actor: 'tool',
      kind: 'tool_result',
      provenance: 'observed-outcome',
      sidechain: false,
      refCallId: callId,
      features: resultFeatures(cf, a.fail ? `Exit code 1\n${a.fail}` : text, a.fail !== undefined),
      payload: { text },
    });
  }
  return out;
}
