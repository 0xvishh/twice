// Synthetic canonical v2 events for experience tests. Each builder call advances a fake clock.

import type {
  CauseClass,
  Event,
  Features,
  Outcome,
  Provenance,
  ToolClass,
} from '../../src/events.ts';
import { FEAT_VER } from '../../src/events.ts';

interface CallOpts {
  input?: Record<string, unknown>;
  cmdNorm?: string;
  actionKey?: string;
  errNorm?: string;
  causeClass?: CauseClass;
  causeDetail?: string;
  suggested?: string[];
  testFailed?: boolean;
  /** Subagent stream id: the call is a sidechain event. */
  stream?: string;
  /** Emit only the call (no result observed). */
  noResult?: boolean;
  /** refCallId carries the native tool_use id instead of the call's event id. */
  nativeRef?: boolean;
  resultText?: string;
}

export function session(
  sessionId = 's1',
  opts: { workspace?: string; start?: string; stepMs?: number } = {},
) {
  let t = Date.parse(opts.start ?? '2026-09-01T10:00:00.000Z');
  const stepMs = opts.stepMs ?? 1000;
  let n = 0;
  const events: Event[] = [];
  const workspace = opts.workspace ?? 'ws-a';

  const push = (
    e: Omit<Event, 'ts' | 'lts' | 'sessionId' | 'runtime' | 'workspace' | 'featVer'>,
  ) => {
    const ts = new Date(t).toISOString();
    t += stepMs;
    const ev = {
      ...e,
      ts,
      lts: ts,
      sessionId,
      runtime: 'lab',
      workspace,
      featVer: FEAT_VER,
    } as Event;
    events.push(ev);
    return ev;
  };

  const b = {
    events,
    /** Jump the clock forward. */
    wait(ms: number) {
      t += ms;
      return b;
    },
    user(
      text: string,
      o: { tokens?: string[]; provenance?: Provenance; stream?: string; sidechain?: boolean } = {},
    ): string {
      const sidechain = o.sidechain ?? o.stream !== undefined;
      return push({
        id: `lab:${sessionId}:user:u${++n}:0`,
        stream: o.stream ?? 'main',
        channel: 'lab',
        actor: 'user',
        kind: 'user_message',
        provenance: o.provenance ?? 'user-said',
        sidechain,
        features: {
          userTokens:
            o.tokens ??
            text
              .toLowerCase()
              .split(/\W+/)
              .filter((w) => w.length >= 3),
        },
        payload: { text },
      }).id;
    },
    call(
      tool: string,
      toolClass: ToolClass,
      target: string,
      outcome: Outcome,
      o: CallOpts = {},
    ): string {
      const native = `t${++n}`;
      const stream = o.stream ?? 'main';
      const sidechain = o.stream !== undefined;
      const cmdNorm = o.cmdNorm ?? (toolClass === 'shell' ? target : `${tool} ${target}`);
      const callFeatures: Features = {
        tool,
        toolClass,
        actionKey:
          o.actionKey ??
          (toolClass === 'shell'
            ? `shell:${target.split(' ').slice(0, 2).join(' ')}`
            : `${toolClass}:${tool}`),
        cmdNorm,
      };
      const input =
        o.input ?? (toolClass === 'shell' ? { command: target } : { file_path: target });
      const call = push({
        id: `lab:${sessionId}:call:${native}`,
        stream,
        channel: 'lab',
        actor: 'agent',
        kind: 'tool_call',
        provenance: 'agent-action',
        sidechain,
        features: callFeatures,
        payload: { input },
      });
      if (o.noResult) return call.id;
      const rf: Features = { outcome };
      if (o.errNorm !== undefined) rf.errNorm = o.errNorm;
      if (outcome === 'fail' && o.errNorm === undefined) rf.errNorm = 'error: boom';
      if (o.causeClass) rf.causeClass = o.causeClass;
      if (o.causeDetail) rf.causeDetail = o.causeDetail;
      if (o.suggested) rf.suggestedCmds = o.suggested;
      if (o.testFailed !== undefined) rf.testFailed = o.testFailed;
      push({
        id: `lab:${sessionId}:result:${native}`,
        stream,
        channel: 'lab',
        actor: 'tool',
        kind: 'tool_result',
        provenance: 'observed-outcome',
        sidechain,
        refCallId: o.nativeRef ? native : call.id,
        features: rf,
        payload: { text: o.resultText ?? '' },
      });
      return call.id;
    },
    sh(cmd: string, outcome: Outcome = 'ok', o: CallOpts = {}): string {
      return b.call('Bash', 'shell', cmd, outcome, o);
    },
    usage(messageId: string, tokens: number, stream = 'main'): string {
      return push({
        id: `lab:${sessionId}:usage:${messageId}:${++n}`,
        stream,
        channel: 'lab',
        actor: 'agent',
        kind: 'usage',
        provenance: 'observed-outcome',
        sidechain: stream !== 'main',
        features: { messageId, tokens },
        payload: {},
      }).id;
    },
    interrupt(): string {
      return push({
        id: `lab:${sessionId}:int:${++n}`,
        stream: 'main',
        channel: 'lab',
        actor: 'user',
        kind: 'interrupt',
        provenance: 'user-said',
        sidechain: false,
        features: {},
        payload: {},
      }).id;
    },
  };
  return b;
}

/** Fisher-Yates with a seeded LCG, so a failing shuffle is reproducible. */
export function shuffled<T>(xs: T[], seed: number): T[] {
  const a = [...xs];
  let s = seed;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}
