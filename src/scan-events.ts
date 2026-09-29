// LEGACY (v0 scan pipeline). Replaced by src/events.ts; delete once scan runs on canonical events.
// Canonical, agent-neutral event. Every adapter normalizes into this shape;
// nothing downstream knows which agent produced an event.

export type Source = 'claude-code';

// Where an event came from decides what it may ever become:
// only user-said and observed-outcome events can create lessons.
export type Provenance = 'user-said' | 'agent-action' | 'observed-outcome';

export type Outcome = 'ok' | 'error' | 'rejected';

export interface Env {
  cwd?: string;
  gitBranch?: string;
  agentVersion?: string;
}

interface Base {
  id: string;
  ts: string;
  source: Source;
  sessionId: string;
  parentId?: string;
  /** Came from a subagent transcript. */
  sidechain: boolean;
  provenance: Provenance;
  env: Env;
}

export type UserText = Base & { kind: 'user_text'; text: string };
export type Interrupt = Base & { kind: 'interrupt' };
export type ToolCall = Base & {
  kind: 'tool_call';
  callId: string;
  tool: string;
  input: Record<string, unknown>;
};
export type ToolResult = Base & {
  kind: 'tool_result';
  callId: string;
  outcome: Outcome;
  exitCode?: number;
  text: string;
};
/** Cost-weighted tokens of one model response (cache reads at 10%). */
export type Usage = Base & { kind: 'usage'; tokens: number };

export type Event = UserText | Interrupt | ToolCall | ToolResult | Usage;

/** One transcript file: a main session or one of its subagents. */
export interface Stream {
  file: string;
  events: Event[];
}
