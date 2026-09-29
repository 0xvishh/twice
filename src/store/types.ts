// The memory graph contract. Every module (learn, deliver, mcp, eval, cli) builds against these
// types and the Store interface; only src/store/ touches SQL.

import type { Event } from '../events.ts';

/**
 * rule: a constraint ("never use em dashes"). fact: something true in the world ("I already
 * sent the $200"). preference: style or taste. lesson: failure -> fix, learned from outcomes.
 * skill: a multi-step procedure. entity: a graph anchor (project, tool, file, service, person).
 */
export type NodeType = 'rule' | 'fact' | 'preference' | 'lesson' | 'skill' | 'entity';

/** proposed -> shadow -> live -> retired. Only `live` changes agent behavior. */
export type Status = 'proposed' | 'shadow' | 'live' | 'retired';

/**
 * Hard trust tiers. Only user-said and observed-outcome may create rules or lessons.
 * read-content (web pages, files, tool output text) can never create one; llm-suggested
 * can only annotate or propose, never promote.
 */
export type Provenance =
  | 'user-said'
  | 'observed-outcome'
  | 'agent-action'
  | 'imported'
  | 'read-content'
  | 'llm-suggested';

/** How a live item reaches the agent, strongest first. */
export type Delivery = 'rewrite' | 'steer' | 'block' | 'context';

export interface Scope {
  /** Project root (cwd of the session). Absent + global=false means "unscoped yet". */
  project?: string;
  /** Tool name the item is about, e.g. "Bash", "mcp__Claude_Browser__navigate". */
  tool?: string;
  global?: boolean;
}

/** When a rule or lesson applies. All present fields must match. */
export interface Trigger {
  tool?: string;
  /** RegExp source matched against a Bash command or a tool's primary input. */
  inputPattern?: string;
  /** Normalized failure signature this lesson prevents (see signatureOf in src/detect.ts). */
  errorSignature?: string;
  /** Words that make the item relevant to a user prompt (for just-in-time recall). */
  keywords?: string[];
}

export interface Stats {
  observations: number;
  sessions: number;
  fired: number;
  helped: number;
  hurt: number;
  overridden: number;
  lastFiredAt?: string;
  lastSeenAt?: string;
}

export interface MemoryNode {
  id: string;
  type: NodeType;
  status: Status;
  /** One line, exactly what the agent is told. */
  title: string;
  body?: string;
  /** Dedupe key: same (type, key) = same item. Normalized, lowercased. */
  key: string;
  provenance: Provenance;
  scope: Scope;
  delivery: Delivery;
  trigger?: Trigger;
  /** For rewrite lessons: a template id from src/deliver/ (e.g. "read-unique-basename"). */
  template?: string;
  confidence: number;
  stats: Stats;
  createdAt: string;
  updatedAt: string;
  /** Bi-temporal: when this became / stopped being true in the world. */
  validFrom: string;
  validTo?: string;
}

export type NewNode = Omit<
  MemoryNode,
  'id' | 'status' | 'stats' | 'createdAt' | 'updatedAt' | 'validFrom' | 'confidence'
> &
  Partial<Pick<MemoryNode, 'status' | 'confidence' | 'validFrom'>> & { stats?: Partial<Stats> };

export type EdgeType =
  | 'applies_to' // item -> entity (project/tool/file)
  | 'about' // fact -> entity
  | 'fixed_by' // failure lesson -> action/skill
  | 'caused_by'
  | 'supersedes' // newer -> older (older gets validTo)
  | 'contradicts'
  | 'depends_on' // rule/skill -> fact it relies on; fact change flags dependents for re-check
  | 'related_to';

export interface Edge {
  src: string;
  dst: string;
  type: EdgeType;
  weight: number;
  createdAt: string;
}

export interface Evidence {
  nodeId: string;
  eventId: string;
  sessionId: string;
  /** +1 supports the item, -1 contradicts it (e.g. shadow fired but no failure followed). */
  polarity: 1 | -1;
  kind: 'observed' | 'said' | 'shadow-hit' | 'shadow-miss' | 'helped' | 'hurt' | 'overridden';
  ts: string;
  note?: string;
}

export type FiringOutcome = 'pending' | 'helped' | 'hurt' | 'ignored' | 'overridden';

export interface Firing {
  id: string;
  nodeId: string;
  sessionId: string;
  ts: string;
  mode: 'shadow' | 'live';
  delivery: Delivery;
  toolUseId?: string;
  outcome: FiringOutcome;
}

/** Glass box: every status change, merge, supersede or forget is recorded with a reason. */
export interface Change {
  id: number;
  ts: string;
  nodeId: string;
  action: 'create' | 'update' | 'status' | 'merge' | 'supersede' | 'forget';
  from?: string;
  to?: string;
  reason: string;
}

export interface RecallQuery {
  text?: string;
  project?: string;
  tool?: string;
  types?: NodeType[];
  /** Default: ['live']. */
  statuses?: Status[];
  limit?: number;
  /** Items whose ids are here are skipped (e.g. already injected this session). */
  exclude?: string[];
}

export interface Recalled {
  node: MemoryNode;
  score: number;
  /** Why it was recalled: "text", "project", "tool", "graph:<edge type>". */
  reasons: string[];
}

export interface Store {
  close(): void;

  // Ledger: append-only raw events (the source of truth; everything else is derived).
  appendEvents(events: Event[]): number;
  eventsForSession(sessionId: string): Event[];

  // Nodes. upsertNode merges on (type, key): bumps stats, keeps the stronger status/confidence.
  // Returns the stored node and whether it was newly created. Refuses keys tombstoned by forget().
  upsertNode(n: NewNode, reason: string): { node: MemoryNode; created: boolean } | undefined;
  getNode(id: string): MemoryNode | undefined;
  findNode(type: NodeType, key: string): MemoryNode | undefined;
  listNodes(filter?: { types?: NodeType[]; statuses?: Status[]; project?: string }): MemoryNode[];
  updateNode(id: string, patch: Partial<Omit<MemoryNode, 'id'>>, reason: string): MemoryNode;
  setStatus(id: string, status: Status, reason: string): MemoryNode;
  /** Real delete: node, edges, evidence, firings; tombstones the key so re-ingest can't recreate it. */
  forget(id: string, reason: string): void;

  // Graph.
  link(src: string, dst: string, type: EdgeType, weight?: number): void;
  edges(id: string, direction?: 'out' | 'in' | 'both'): Edge[];
  /** Breadth-first traversal up to `depth` hops (recursive CTE). */
  neighbors(
    id: string,
    opts?: { types?: EdgeType[]; depth?: number },
  ): { node: MemoryNode; edge: Edge; depth: number }[];
  /** Get-or-create an entity anchor node, e.g. entity('project', '/home/dev/app'). */
  entity(kind: string, name: string): MemoryNode;

  // Evidence and firings (the verification record).
  addEvidence(e: Evidence): void;
  evidenceFor(nodeId: string): Evidence[];
  recordFiring(f: Omit<Firing, 'id' | 'outcome'>): string;
  resolveFiring(id: string, outcome: FiringOutcome): void;
  firingsFor(nodeId: string): Firing[];
  pendingFirings(sessionId: string, toolUseId?: string): Firing[];

  // Retrieval: full-text (FTS5/BM25) + scope + graph proximity + confidence + outcome record.
  recall(q: RecallQuery): Recalled[];

  // Glass box.
  changes(opts?: { nodeId?: string; since?: string; limit?: number }): Change[];

  // Small per-session key/value state for hooks (e.g. "navigated", injected ids, transcript offset).
  getState(sessionId: string, key: string): string | undefined;
  setState(sessionId: string, key: string, value: string): void;
}
