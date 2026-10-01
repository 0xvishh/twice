// Canonical, runtime-neutral event (L0). Adapters normalize into this; nothing downstream reads a
// vendor format. See docs/GRAPH_SCHEMA.md for ids, ordering and the ledger rules.

export type Runtime = 'claude-code' | 'codex' | 'gemini' | 'lab' | 'mcp' | 'sdk' | 'cli';

/** How the event reached Twice. Decides authority: only attested channels carry user authority. */
export type Channel =
  | 'cli-tty'
  | 'hook-user-prompt'
  | 'hook-tool'
  | 'transcript-backfill'
  | 'mcp'
  | 'sdk'
  | 'proxy' // `twice proxy`: the MCP calls and results it relays (observed in the call path)
  | 'sdk-user' // the SDK host app's own user input, attested by the host (the trust boundary)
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
  | 'conflict'
  | 'check-failed'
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
  // Content-free features (digests, flags, counts). They live outside the payload, so a purge
  // leaves them and a rebuild sees what the first derivation saw (GRAPH_SCHEMA rule 6).
  /** tool_call: digest of the exact input (unwrapped command or primary path/url): "same action". */
  inputHash?: string;
  /** tool_call, non-shell: digest of the primary input's basename: "related action". */
  targetHash?: string;
  /** tool_call: digested content tokens of the input; for human-instructed checks. */
  inputTokens?: string[];
  /** tool_call: the raw command is unsafe, runs a file it downloads, or a permission-bearing
   * input field is set (resolution safety). */
  unsafe?: boolean;
  /** tool_call: digested basenames of files written (redirect, tee, download, Write) and run. */
  writes?: string[];
  runs?: string[];
  /** tool_call: writes under the Claude projects dir or $TWICE_HOME; the session is excluded
   * from learning (THREAT_MODEL.md). */
  tampered?: boolean;
  /** tool_call: characters of edit/write input (cost). */
  diffChars?: number;
  /** tool_call: digests of the raw input's tokens (text.flowTokens); tool_result: of the output's.
   * A token that first appears in one call's output and then in a later call's input is dataflow
   * (docs/research/V2_CORE.md §4.2). */
  flowIn?: string[];
  flowOut?: string[];
  /** tool_result, failed: the numbers of the raw error line (`>=20`, `:5432`), which normalized
   * text masks; they tell apart two regimes of one error (V2_CORE §5.4). */
  errNums?: string[];
  /** tool_result: the output shows a test run's summary (`Ran 12 tests`, `# pass 10`, `3 passed`):
   * a runner's goal is reached when the tests ran, whatever they reported. */
  testsRan?: boolean;
  /** tool_result: digest stream of the output (text.tokenStream); for read-suggested checks. */
  textTokens?: string;
  /** user_message: digested content tokens (text.contentTokens); for human-instructed checks. */
  userTokens?: string[];
  /** user_message: a short acknowledgement / a correction (episode outcome). */
  ack?: boolean;
  correction?: boolean;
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

export const FEAT_VER = 8;

/** What a transcript observes; for runtimes with transcripts only the transcript writes these. */
export const OBSERVED_KINDS: ReadonlySet<Kind> = new Set<Kind>([
  'user_message',
  'tool_call',
  'tool_result',
  'usage',
  'interrupt',
]);

/** lts of an event whose ts can't be parsed: it can't be placed in its stream, so derivation skips
 * it (a fixed value, so lts still depends on the event alone). */
export const UNPLACED_LTS = '1970-01-01T00:00:00.000Z';

/** Every Twice hook output starts with this marker so ingest can censor Twice's own interventions. */
export const TWICE_MARKER = /\[twice:[\w.-]+(?::[\w.-]+)?\]/;
