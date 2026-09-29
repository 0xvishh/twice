// Canonical, runtime-neutral event (L0). Adapters normalize into this; nothing downstream reads a
// vendor format. See docs/GRAPH_SCHEMA.md for ids, ordering and the ledger rules.

export type Runtime = 'claude-code' | 'codex' | 'lab' | 'mcp' | 'sdk' | 'cli';

/** How the event reached Twice. Decides authority: only attested channels carry user authority. */
export type Channel =
  | 'cli-tty'
  | 'hook-user-prompt'
  | 'hook-tool'
  | 'transcript-backfill'
  | 'mcp'
  | 'sdk'
  | 'lab';

export type Actor = 'user' | 'agent' | 'tool' | 'environment' | 'twice';

export type Provenance =
  | 'user-said' // attested channel
  | 'user-said-unattested' // e.g. backfilled transcript text the agent could have written
  | 'agent-action'
  | 'observed-outcome'
  | 'read-content' // text the agent read; never creates knowledge
  | 'twice'
  | 'agent-relayed' // MCP/SDK teach calls made by an agent
  | 'llm-proposed';

export type Kind =
  | 'user_message'
  | 'tool_call'
  | 'tool_result'
  | 'usage'
  | 'interrupt'
  | 'intervention'
  | 'env_snapshot'
  | 'teach'
  | 'correct'
  | 'forget'
  | 'approve'
  | 'off'
  | 'purge';

export type ToolClass =
  | 'shell'
  | 'read'
  | 'edit'
  | 'write'
  | 'search'
  | 'fetch'
  | 'mcp'
  | 'agent_internal';

/** censored = Twice's own intervention (carries the [twice:…] marker); never evidence. */
export type Outcome = 'ok' | 'fail' | 'denied' | 'rejected' | 'censored';

export type CauseClass =
  | 'service-unavailable'
  | 'stated-precondition'
  | 'wrong-location'
  | 'missing-dependency'
  | 'stale-state'
  | 'flag-or-syntax'
  | 'auth'
  | 'policy-denial'
  | 'unknown';

/** Frozen at ingest from the full redacted text; derivation reads these, not payloads. */
export interface Features {
  tool?: string;
  toolClass?: ToolClass;
  /** e.g. "shell:pnpm test", "mcp:browser/navigate", "read:Read". */
  actionKey?: string;
  /** Normalized command (shell) or tool + normalized primary input. */
  cmdNorm?: string;
  outcome?: Outcome;
  exitCode?: number;
  errNorm?: string;
  causeClass?: CauseClass;
  /** e.g. ":5432 postgresql", a package name, a path. */
  causeDetail?: string;
  testFailed?: boolean;
  messageId?: string;
  tokens?: number;
  /** Normalized commands suggested by this text (backticks, `$ ` lines); for read-suggested checks. */
  suggestedCmds?: string[];
  /** Content tokens (>= 3 chars) of a user message; for human-instructed resolution checks. */
  userTokens?: string[];
}

export interface Event {
  /** Canonical id shared by every ingestion path (docs/GRAPH_SCHEMA.md). */
  id: string;
  ts: string;
  /** Logical ts: set by the ledger (clamped, monotonic per stream). */
  lts?: string;
  sessionId: string;
  /** Main transcript or a subagent stream id. */
  stream: string;
  runtime: Runtime;
  channel: Channel;
  agent?: string;
  model?: string;
  /** Workspace key: git remote / root commit when known, else the project path. */
  workspace?: string;
  actor: Actor;
  kind: Kind;
  provenance: Provenance;
  sidechain: boolean;
  /** tool_result / intervention -> the call it belongs to. */
  refCallId?: string;
  features: Features;
  featVer: number;
  /**
   * Kind-specific content. user_message: {text}; tool_call: {input}; tool_result: {text};
   * intervention: {objectId, level, at, mode, message, probe?}; governance kinds:
   * {target: {kind, anchorEventId, key, keyVer}, ...}.
   */
  payload: Record<string, unknown>;
}

export const FEAT_VER = 1;

/** Every Twice hook output starts with this marker so ingest can censor Twice's own interventions. */
export const TWICE_MARKER = /\[twice:[\w.-]+(?::[\w.-]+)?\]/;
