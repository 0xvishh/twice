// The decision engine (docs/ARCHITECTURE.md "Retrieval", "Intervention levels and timing";
// LEARNING_MODEL §6-§8): Claude Code hook JSON in, hook output JSON out, plus the intervention
// (and attested prompt) events the caller appends to the ledger. It reads the derived knowledge
// tables and a per-session spool and never derives. Deterministic given its inputs and probes: no
// wall clock (`now` is the caller's), no randomness. Fails open: any exception is no output.
//
// The hook binary and the Learning Lab's Twice arm both wrap decide(), with the same JSON.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  type Dirent,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { workspaceOf } from '../adapters/claude-code.ts';
import { sigOf, stepsOf } from '../core/compile.ts';
import {
  type Card,
  cardLine,
  coreOf,
  heldOut,
  indexCards,
  intentCards,
  preActionCards,
  readCards,
  recoverCards,
  validateCards,
} from '../core/deliver.ts';
import { type Event, FEAT_VER, type Features, type Runtime } from '../events.ts';
import { h, type ResolutionStep } from '../experience/index.ts';
import {
  callFeatures,
  messageFeatures,
  resultFeatures,
  SAFE_DETAIL,
  unwrapShell,
} from '../features.ts';
import { sameInstruction, takes } from '../learn/conversation.ts';
import { exposed } from '../learn/exposure.ts';
import {
  PRE_ACTION_BASE_RATE,
  PROACTIVE_BASE_RATE,
  RECORD_MIN,
  RECORD_MIN_VARIANT,
} from '../learn/gate.ts';
import {
  activePoliciesAndFacts,
  type CellView,
  cellsForAction,
  cellsForFailure,
  cellsForProbe,
  type ExposureRow,
  extract,
  type FactRow,
  LEARN_SCHEMA,
  type LessonView,
  lessonOf,
  type PolicyRow,
  siblingsOf,
} from '../learn/index.ts';
import { type ActionRow, identified, type Matcher, matcher } from '../learn/lessons.ts';
import { contentTokens, redactSecrets, stem } from '../text.ts';

export type HookOutput = Record<string, unknown>;
export interface Decision {
  /** Claude Code hook output JSON; undefined: print nothing, change nothing. */
  output?: HookOutput;
  /** For the caller to append to the ledger (interventions, the attested prompt). */
  events: Event[];
}
/** An environment check: 'present' means the lesson's condition holds right now. */
export type Probe =
  | { kind: 'tcp'; host: string; port: number }
  | { kind: 'binary'; name: string; cwd: string }
  | { kind: 'path'; path: string }
  | { kind: 'env'; name: string; cwd: string }
  /** A check the user declared (a read-only tool call, an allowlisted GET): the caller runs it
   * before decide() and answers for it by id. */
  | { kind: 'declared'; id: string };
export type ProbeResult = 'present' | 'absent' | undefined;
/** A user-declared probe (LEARNING_MODEL §7, declared probes): when a lesson about `when`
 * (an action key) with this cause (and detail) is about to deny or speak, this check says whether
 * the condition holds for the call at hand. Declared by the user, never taken from error text. */
export interface DeclaredProbe {
  id: string;
  when: string;
  cause?: string;
  detail?: string;
  /** What is checked, in Twice's words (`crm/get_account_status`). */
  how: string;
}
export interface DecideOptions {
  /** ISO time of the hook call; the only clock decide() reads. */
  now: string;
  /** Environment probes (default: real TCP/filesystem checks). undefined: unknown. */
  probe?: (p: Probe) => ProbeResult;
  /** The runtime whose hook this is (default claude-code): its lesson cells are the local ones. */
  runtime?: Runtime;
  /** A declared workspace key (the proxy's and SDK's namespace); default: cwd's git toplevel. */
  workspace?: string;
  /** Only lessons about tools named with this prefix go in the brief (a proxy fronts one MCP
   * server: `mcp__crm__`); default: every lesson here. */
  scope?: string;
  /** Probes the user declared for this workspace; `probe` answers them (pre-action only). */
  declared?: DeclaredProbe[];
}

const BRIEF_CHARS = 1500;
const PROMPT_CHARS = 600;
const PROMPT_ITEMS = 3;
/** Deliver an unverified lesson up front only when P(A in this episode) is at least this. */
const PREDICT_MIN = 0.3;
/** Sessions of history a workspace needs before the brief leaves a rarely-run action's lesson to
 * the prompt. */
const DEFER_HISTORY = 5;
/** The predictor reads this many of the workspace's most recent episodes. */
const EPISODE_WINDOW = 500;
const LINE_CHARS = 300;
/** A proactive steer needs a failure this recent (the cell's last supporting evidence). */
const RECENT_MS = 7 * 86_400_000;
/** Spool rows of sessions older than this are pruned at SessionStart ('asked' rows are kept). */
const SPOOL_TTL_MS = 7 * 86_400_000;
const SAFE_ID = /^[\w.-]{1,128}$/;
/** Probe time per PreToolUse, by worst case (a TCP probe's timeout), so the budget is exact and
 * deterministic: one TCP probe and a few filesystem ones at most. */
const PROBE_BUDGET_MS = 50;
const PROBE_COST_MS: Record<Probe['kind'], number> = {
  tcp: 30,
  binary: 2,
  path: 1,
  env: 2,
  // run by the caller before decide(), within its own budget
  declared: 0,
};
const FIRM = new Set(['verified', 'active']);
const SPEAKS = new Set(['context', 'steer']);
/** Tools that only read: the only ones a rewrite may touch (THREAT_MODEL.md). */
const READ_ONLY = new Set(['read', 'search']);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const ms = (iso: string | null) => (iso ? Date.parse(iso) : Number.NaN);
const hex = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

// ---------------------------------------------------------------------------------------------
// The spool: per-session state (what was shown, hinted, steered, and the calls since). Ephemeral
// bookkeeping next to the derived tables; never ingested, never dumped, never evidence.

const SPOOL = `
CREATE TABLE IF NOT EXISTS spool(seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
  ts TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS spool_session ON spool(session_id, kind, key);
`;
type SpoolKind = 'shown' | 'hint' | 'call' | 'steer' | 'probe' | 'asked';
interface SpoolRow {
  seq: number;
  key: string;
  data: Json;
}

interface Ctx {
  db: DatabaseSync;
  now: string;
  sid: string;
  ws: string;
  runtime: Runtime;
  scope: string;
  declared: DeclaredProbe[];
  input: Json;
  probe: (p: Probe) => ProbeResult;
  /** Probe milliseconds left in this hook call. */
  budget: number;
  events: Event[];
}

/** Bookkeeping, never the decision: while another session's Stop holds the write lock (a read
 * transaction can't upgrade then, whatever busy_timeout says) the row is lost and the decision
 * stands. At worst a hint or brief item repeats later in the session. */
function spool(c: Ctx, kind: SpoolKind, key = '', data: Json = {}): void {
  bookkeep(() =>
    c.db
      .prepare('INSERT INTO spool (session_id, ts, kind, key, data) VALUES (?, ?, ?, ?, ?)')
      .run(c.sid, c.now, kind, key, JSON.stringify(data)),
  );
}

function bookkeep(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    if (!/locked|busy/i.test(String((e as Error).message))) throw e;
  }
}

function spooled(c: Ctx, kind: SpoolKind, key?: string): SpoolRow[] {
  const params: SQLInputValue[] = key === undefined ? [c.sid, kind] : [c.sid, kind, key];
  return c.db
    .prepare(
      `SELECT seq, key, data FROM spool WHERE session_id = ? AND kind = ?${key === undefined ? '' : ' AND key = ?'} ORDER BY seq`,
    )
    .all(...params)
    .map((r) => {
      const data: unknown = JSON.parse(str(r.data));
      return { seq: Number(r.seq), key: str(r.key), data: isObj(data) ? data : {} };
    });
}

// ---------------------------------------------------------------------------------------------
// Entry point.

export function decide(db: DatabaseSync, hookInput: unknown, opts: DecideOptions): Decision {
  if (!isObj(hookInput) || Number.isNaN(Date.parse(opts.now))) return { events: [] };
  const sid = str(hookInput.session_id);
  const cwd = str(hookInput.cwd);
  if (!SAFE_ID.test(sid) || !cwd) return { events: [] };
  // All or nothing: a failure halfway leaves no spool row claiming a delivery that never happened.
  let open = false;
  try {
    db.exec('SAVEPOINT twice_decide');
    open = true;
    db.exec(SPOOL);
    db.exec(LEARN_SCHEMA);
    const c: Ctx = {
      db,
      now: new Date(opts.now).toISOString(),
      sid,
      ws: opts.workspace || workspaceOf(cwd),
      runtime: opts.runtime ?? 'claude-code',
      scope: opts.scope ?? '',
      declared: opts.declared ?? [],
      input: hookInput,
      probe: opts.probe ?? realProbe,
      budget: PROBE_BUDGET_MS,
      events: [],
    };
    const output = handle(c, str(hookInput.hook_event_name));
    db.exec('RELEASE twice_decide');
    return output ? { output, events: c.events } : { events: c.events };
  } catch {
    try {
      if (open) db.exec('ROLLBACK TO twice_decide; RELEASE twice_decide');
    } catch {
      // the db is beyond saving; still fail open
    }
    return { events: [] };
  }
}

function handle(c: Ctx, event: string): HookOutput | undefined {
  if (coreOf() === 'v2') return handleV2(c, event);
  switch (event) {
    case 'SessionStart':
      return sessionStart(c);
    case 'UserPromptSubmit':
      return promptSubmit(c);
    case 'PreToolUse':
      return preToolUse(c);
    case 'PostToolUseFailure':
      return postFailure(c);
    case 'PostToolUse':
      toolCall(c, false);
      return undefined;
    default:
      return undefined;
  }
}

const context = (event: string, lines: string[]): HookOutput | undefined =>
  lines.length
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: lines.join('\n') } }
    : undefined;

function intervention(
  c: Ctx,
  hookEvent: string,
  ref: string,
  objectId: string,
  p: {
    level: string;
    at: string;
    mode: 'live' | 'shadow' | 'holdout' | 'probe-absent';
    message: string;
  } & {
    probe?: 'present' | 'absent';
    /** An unverified lesson delivered up front on a prediction: P(A in this episode). */
    predicted?: number;
  },
): void {
  const payload: Json = { objectId, level: p.level, at: p.at, mode: p.mode, message: p.message };
  if (p.probe) payload.probe = p.probe;
  if (p.predicted !== undefined) {
    payload.basis = 'unverified-upfront';
    payload.predicted = Math.round(p.predicted * 1000) / 1000;
  }
  const toolUse = str(c.input.tool_use_id);
  c.events.push({
    id: `twice:${c.sid}:${ref}:${objectId}:${hookEvent}`,
    ts: c.now,
    sessionId: c.sid,
    stream: 'main',
    runtime: c.runtime,
    channel: 'hook-tool',
    workspace: c.ws,
    actor: 'twice',
    kind: 'intervention',
    provenance: 'twice',
    sidechain: false,
    ...(SAFE_ID.test(toolUse) ? { refCallId: toolUse } : {}),
    features: {},
    featVer: FEAT_VER,
    payload,
  });
}

// ---------------------------------------------------------------------------------------------
// The v2 core (docs/research/V2_CORE.md §6): playbooks instead of lessons, at context level only.
// User policies and facts are the user's own words and speak as in v1, unless outcomes refuted a
// policy (LOSSES L9): then it is withheld and the user is asked once.

function handleV2(c: Ctx, event: string): HookOutput | undefined {
  const { cards, refutedPolicies } = readCards(c.db, c.ws);
  const said = new Set(
    c.db
      .prepare("SELECT payload FROM events WHERE session_id = ? AND kind = 'intervention'")
      .all(c.sid)
      .map((r) => str((JSON.parse(str(r.payload)) as Json).objectId)),
  );
  const ref = `${event}-${hex(c.now, str(c.input.tool_use_id)).slice(0, 12)}`;
  const say = (at: string, items: { id: string; line: string; held?: boolean }[]): string[] => {
    const lines: string[] = [];
    for (const it of items) {
      if (said.has(it.id)) continue;
      said.add(it.id);
      const mode = it.held ? 'holdout' : 'live';
      intervention(c, event, ref, it.id, { level: 'context', at, mode, message: it.line });
      if (mode === 'live') lines.push(it.line);
    }
    return lines;
  };
  const playbooks = (xs: Card[]) =>
    xs.map((x) => ({ id: x.id, line: cardLine(x), held: heldOut(c.sid, x.id) }));
  switch (event) {
    case 'SessionStart': {
      const { policies, facts } = activePoliciesAndFacts(c.db, c.ws);
      const refuted = new Map(refutedPolicies.map((p) => [p.id, p]));
      const asked = c.db.prepare("SELECT 1 FROM spool WHERE kind = 'asked' AND key = ? LIMIT 1");
      const own: Item[] = [];
      for (const p of policies) {
        const r = refuted.get(p.id);
        if (!r) continue;
        if (asked.get(p.id)) continue;
        spool(c, 'asked', p.id);
        own.push({
          id: `${p.id}:asked`,
          match: p.text,
          line: clip(
            `[twice:${p.id}] You told me "${p.text}"; following it failed in the last ${r.fails} sessions, so I am not repeating it. Keep it? (twice approve ${p.id} / twice off ${p.id})`,
            LINE_CHARS,
          ),
        });
      }
      const ok = policies.filter((p) => !refuted.has(p.id));
      for (const it of known(c, ok, facts)) if (!it.lesson) own.push(it);
      const { shown, total } = indexCards(cards);
      const lines = say('session_start', [...pack(own, BRIEF_CHARS), ...playbooks(shown)]);
      if (total > shown.length && lines.length) {
        lines.push(
          `[twice:index] Showing ${shown.length} of ${total} playbooks for this workspace.`,
        );
      }
      return context('SessionStart', lines);
    }
    case 'UserPromptSubmit': {
      const text = str(c.input.prompt);
      if (!text.trim()) return undefined;
      const pid = `prompt-${hex(text, c.now).slice(0, 12)}`;
      const lines = notePrompt(c, text, pid, activePoliciesAndFacts(c.db, c.ws).policies);
      const words = (messageFeatures(text).userTokens ?? []) as string[];
      lines.push(...say('prompt', playbooks(intentCards(cards, words))));
      return context('UserPromptSubmit', lines);
    }
    case 'PreToolUse': {
      const call = callOf(c);
      if (!call) return undefined;
      const parts = stepsOf(call.tool, call.features, call.toolInput);
      // validate (as v1, LEARNING_MODEL §7): a verified recovery of a goal this call runs whose
      // cause a probe sees right now denies the call and names its fix; never read-suggested,
      // never twice
      // once per goal and session: the best card, and none once any of them has acted (its probe
      // answer is kept for the session, so a second deny would come after the fix)
      for (const s of parts) {
        const pool = validateCards(cards, s.goal);
        const card = pool[0];
        if (!card || pool.some((x) => said.has(x.id))) continue;
        const [causeClass = '', causeDetail = ''] = (card.sig ?? '').split('|');
        const p = probeFor(
          { actionKey: call.features.actionKey ?? '', causeClass, causeDetail },
          c,
        );
        if (!p || probeOnce(c, p.probe) !== 'present') continue;
        said.add(card.id);
        const line = `${cardLine(card)} Right now ${p.what}.`;
        const held = heldOut(c.sid, card.id);
        intervention(c, event, ref, card.id, {
          level: 'validate',
          at: 'pre_action',
          mode: held ? 'holdout' : 'live',
          message: line,
          probe: 'present',
        });
        if (!held) return deny(line);
      }
      const pre = parts.flatMap((s) => preActionCards(cards, s));
      return context('PreToolUse', say('pre_action', playbooks([...new Set(pre)])));
    }
    case 'PostToolUseFailure': {
      if (c.input.is_interrupt === true) return undefined;
      const call = callOf(c);
      if (!call) return undefined;
      const f = resultFeatures(call.features, str(c.input.error), true, str(c.input.cwd));
      if (f.outcome !== 'fail') return undefined;
      // the failure is the call's last part (which part failed is unknown)
      const s = stepsOf(call.tool, call.features, call.toolInput).at(-1);
      if (!s) return undefined;
      const failure = {
        goal: s.goal,
        sig: sigOf({
          causeClass: f.causeClass ?? null,
          causeDetail: f.causeDetail ?? null,
          errNorm: f.errNorm ?? null,
        }),
        nums: f.errNums ?? [],
      };
      return context(
        'PostToolUseFailure',
        say('post_failure', playbooks(recoverCards(cards, failure))),
      );
    }
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Words. Every line starts with its object's [twice:<id>] marker, so ingest censors it and the
// agent (and the user) can ask `twice why <id>`.

/** The action as an agent would type it: `pnpm test`, `mcp__crm__refund`, `Read`. */
function display(actionKey: string): string {
  const mcp = /^mcp:([^/]+)\/(.+)$/.exec(actionKey);
  if (mcp) return `mcp__${mcp[1]}__${mcp[2]}`;
  return actionKey.replace(/^[a-z_]+:/, '');
}

/** The cause detail Twice may repeat or probe: extraction keeps only SAFE_DETAIL; a ledger from
 * before that rule may still hold shell text, which is never echoed or probed. */
type CauseOf = Pick<LessonView, 'actionKey' | 'causeClass' | 'causeDetail'>;
const detailOf = (l: CauseOf) =>
  l.causeDetail && SAFE_DETAIL.test(l.causeDetail) ? l.causeDetail : '';

const causeText = (l: CauseOf) =>
  `${!l.causeClass || l.causeClass === 'unknown' ? 'an unknown cause' : l.causeClass}${detailOf(l) ? ` (${detailOf(l)})` : ''}`;

/** A step as the agent typed it: the command it ran (redacted at ingest), so a path or a
 * version the normalized key masks (`git -C <path>`, `/v<n>/`) is actionable; else its key. */
function stepText(c: Ctx, s: ResolutionStep): string {
  let input: unknown;
  try {
    const r = c.db.prepare('SELECT payload FROM events WHERE id = ?').get(s.eventId);
    input = (JSON.parse(str(r?.payload)) as Json).input;
  } catch {
    // no ledger here, or a purged or missing call: its key is all there is
  }
  const cmd = isObj(input) ? input.command : undefined;
  if (typeof cmd === 'string' && cmd.trim()) return unwrapShell(cmd);
  return s.cmdNorm ?? display(s.actionKey ?? '');
}

/** R as a command: the variant's successful call, or the prerequisite steps in order. */
function fixText(c: Ctx, l: LessonView): string {
  const steps = l.resolutionSteps.map((s) => stepText(c, s));
  return clip(
    l.resolutionKind === 'variant' ? (steps.at(-1) ?? l.resolutionKey) : steps.join(' && '),
    160,
  );
}

const sessions = (n: number) => (n === 1 ? '1 session' : `${n} sessions`);
const lastSessions = (n: number) =>
  n === 1 ? 'the last session' : `each of the last ${sessions(n)}`;
const rateOf = (cell: CellView) => (cell.baseRateN ? cell.baseRateHits / cell.baseRateN : 0);
/** The first-attempt failure rate of a cell's lesson in this workspace, over all its runtimes. */
const wsRate = (c: Ctx, cell: CellView) => {
  const [hits, n] = pooled(c, cell.lessonId);
  return n ? hits / n : 0;
};
const pct = (x: number) => `${Math.round(x * 100)}%`;
/** How to apply R, with R last on the line (a reader acts on the last command named). */
const howTo = (c: Ctx, l: LessonView, a: string) =>
  l.resolutionKind === 'variant'
    ? `Use \`${fixText(c, l)}\` instead.`
    : `Run \`${fixText(c, l)}\` first, then retry \`${a}\`.`;

function hintText(c: Ctx, cell: CellView): string {
  const l = cell.lesson;
  const a = display(l.actionKey);
  let head = 'Known issue here';
  let n = Math.max(1, cell.units);
  if (cell.transferred) {
    head =
      cell.effective === 'shadow'
        ? "Known issue in other agents' sessions (not yet seen here)"
        : "Seen in another agent's sessions here, not yet verified";
    n = Math.max(1, unitsOf(c, l.id));
  } else if (cell.effective === 'tentative') head = 'Seen here, not yet verified';
  else if (cell.effective === 'candidate' || cell.effective === 'shadow') {
    head = 'Known issue here (not yet verified)';
  } else if (cell.effective === 'revalidating') head = 'May be outdated: known issue here';
  const done =
    l.resolutionKind === 'variant'
      ? `Resolved in ${sessions(n)} by: \`${fixText(c, l)}\` instead.`
      : `Resolved in ${sessions(n)} by: \`${fixText(c, l)}\`. Then retry \`${a}\`.`;
  return clip(
    `[twice:${l.id}] ${head}: \`${a}\` fails with ${causeText(l)}. ${done}`,
    2 * LINE_CHARS,
  );
}

function unitsOf(c: Ctx, lessonId: string): number {
  return Number(
    c.db.prepare('SELECT sum(units) AS n FROM lesson_cells WHERE lesson_id = ?').get(lessonId)?.n ??
      0,
  );
}

// ---------------------------------------------------------------------------------------------
// Retrieval helpers.

/** Deterministic 10% holdout: sha256(session ‖ lesson) mod 10 = 0 runs as shadow (§6). */
export function holdout(sessionId: string, objectId: string): boolean {
  const d = createHash('sha256').update(`${sessionId}${objectId}`).digest('hex');
  return BigInt(`0x${d}`) % 10n === 0n;
}

const firm = (cell: CellView) => FIRM.has(cell.effective) && !cell.transferred;

/** Verified local lessons with proactive evidence (base_rate >= 0.3), strongest first. */
function proactiveLessons(c: Ctx): CellView[] {
  const keys = c.db
    .prepare(
      `SELECT DISTINCT l.action_key AS k FROM lesson_cells c JOIN lessons l ON l.id = c.lesson_id
       WHERE c.workspace = ? AND c.runtime = ? AND c.state IN ('verified', 'active') ORDER BY k`,
    )
    .all(c.ws, c.runtime)
    .map((r) => str(r.k));
  return keys
    .flatMap((k) => cellsForAction(c.db, c.ws, c.runtime, k, c.now))
    .filter((x) => firm(x) && SPEAKS.has(x.level) && rateOf(x) >= PROACTIVE_BASE_RATE)
    .filter((x) => display(x.lesson.actionKey).startsWith(c.scope))
    .sort((x, y) => rateOf(y) - rateOf(x) || (x.lessonId < y.lessonId ? -1 : 1));
}

function lessonLine(c: Ctx, cell: CellView): string {
  const l = cell.lesson;
  const a = display(l.actionKey);
  return clip(
    `[twice:${l.id}] Known issue here: \`${a}\` fails with ${causeText(l)} in ${pct(rateOf(cell))} of sessions. ${howTo(c, l, a)}`,
    LINE_CHARS,
  );
}

/** Something a session may be told up front; `match` is the text prompt recall compares. */
interface Item {
  id: string;
  line: string;
  match: string;
  lesson?: CellView;
  /** An unverified lesson, up front on a prediction: P(A in this episode). */
  predicted?: number;
  /** A probe saw its condition at prompt time. */
  probe?: 'present';
}

const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

/** In scope and deliverable as context: user policies (newest first: the newest wins a squeeze as
 * it wins a contradiction), current facts, proactive lessons. */
function known(c: Ctx, policies: PolicyRow[], facts: FactRow[]): Item[] {
  const items: Item[] = [];
  for (const p of [...policies].sort(
    (x, y) => cmp(y.stateSinceLts, x.stateSinceLts) || cmp(x.id, y.id),
  )) {
    if (p.level !== 'context') continue;
    const line = clip(`[twice:${p.id}] Your instruction: ${p.text}`, LINE_CHARS);
    items.push({ id: p.id, line, match: p.text });
  }
  for (const f of facts) {
    const line = clip(`[twice:${f.id}] Fact: ${f.subjectText}: ${f.value}`, LINE_CHARS);
    items.push({ id: f.id, line, match: `${f.subjectText} ${f.value}` });
  }
  for (const cell of proactiveLessons(c)) {
    items.push({
      id: cell.lessonId,
      line: lessonLine(c, cell),
      match: cell.lesson.text,
      lesson: cell,
    });
  }
  return items;
}

const termsOf = (s: string) => new Set(contentTokens(s).map(stem));

function pack(items: Item[], budget: number, max = Number.POSITIVE_INFINITY): Item[] {
  const out: Item[] = [];
  let used = 0;
  for (const it of items) {
    if (out.length >= max || used + it.line.length + 1 > budget) continue;
    out.push(it);
    used += it.line.length + 1;
  }
  return out;
}

/** The record validate rests on (§7): n when A failed with S on the first attempt in every one of
 * the last n (>= RECORD_MIN, a variant's RECORD_MIN_VARIANT) base-rate units of this lesson here,
 * pooled over runtimes; else 0. */
function record(c: Ctx, l: LessonView): number {
  const r = c.db
    .prepare(
      `SELECT sum(base_rate_hits) AS hits, sum(base_rate_n) AS n FROM lesson_cells
       WHERE lesson_id = ? AND workspace = ?`,
    )
    .get(l.id, c.ws);
  const n = Number(r?.n ?? 0);
  const min = l.resolutionKind === 'variant' ? RECORD_MIN_VARIANT : RECORD_MIN;
  return n >= min && Number(r?.hits ?? 0) === n ? n : 0;
}

/** The lesson's exposure here, when this call falls on its failing side. */
function exposureFor(c: Ctx, l: LessonView, input: Json): ExposureRow | undefined {
  const r = c.db
    .prepare('SELECT * FROM exposures WHERE lesson_id = ? AND workspace = ?')
    .get(l.id, c.ws);
  if (!r) return undefined;
  const x: ExposureRow = {
    lessonId: str(r.lesson_id),
    workspace: str(r.workspace),
    arg: str(r.arg),
    op: str(r.op) as ExposureRow['op'],
    value: str(r.value),
    hits: Number(r.hits),
    misses: Number(r.misses),
  };
  return exposed(x, input) ? x : undefined;
}

const exposureText = (x: ExposureRow) =>
  x.op === '=' ? `${x.arg}=${x.value}` : `${x.arg} ${x.op === '>=' ? '≥' : '≤'} ${x.value}`;

// ---------------------------------------------------------------------------------------------
// Predictive up-front context (§7): an unverified lesson (candidate or shadow, >= 2 independent
// units of one clean, safe fix, first attempts failing >= 30% of the time: the learner marks it
// at session_start) speaks on the prompt, before the task, only when the prompt predicts A.

/** Unverified lessons the learner marked for up-front context in this workspace: the condition is
 * the workspace's (a service, a license, a lint hook), so a mark in any runtime's cell here counts
 * for this runtime too, as a hint and a validate from another runtime here do (§7). */
function upfrontLessons(c: Ctx): (CellView & { probeOnly?: true })[] {
  const rows = c.db
    .prepare(
      `SELECT DISTINCT l.action_key AS k, l.id AS id FROM lesson_cells c
       JOIN lessons l ON l.id = c.lesson_id
       WHERE c.workspace = ? AND c.state IN ('tentative', 'candidate', 'shadow')
       AND c.at = 'session_start' AND c.level = 'context' ORDER BY k, id`,
    )
    .all(c.ws);
  const marked = new Set(rows.map((r) => str(r.id)));
  const own = [...new Set(rows.map((r) => str(r.k)))]
    .flatMap((k) => cellsForProbe(c.db, c.ws, c.runtime, k, c.now))
    .filter(
      (x) =>
        marked.has(x.lessonId) &&
        (x.effective === 'tentative' || x.effective === 'candidate' || x.effective === 'shadow') &&
        x.lesson.safety === 'safe' &&
        wsRate(c, x) >= PROACTIVE_BASE_RATE,
    );
  // Any other lesson here whose condition a probe can check, from tentative on, this runtime's or
  // another's (as for validate): it speaks only when the probe sees the condition now (predicted()
  // checks), which is the evidence; the record need not have marked it.
  const mine = new Set(own.map((x) => x.lessonId));
  const others = c.db
    .prepare(
      `SELECT DISTINCT l.action_key AS k FROM lesson_cells c JOIN lessons l ON l.id = c.lesson_id
       WHERE c.workspace = ? ORDER BY k`,
    )
    .all(c.ws)
    .map((r) => str(r.k))
    .flatMap((k) => cellsForProbe(c.db, c.ws, c.runtime, k, c.now))
    .filter(
      (x) =>
        !mine.has(x.lessonId) &&
        x.lesson.safety === 'safe' &&
        (x.lesson.resolutionKind === 'prerequisite' || x.lesson.resolutionKind === 'variant') &&
        identified({ causeClass: x.lesson.causeClass, causeDetail: detailOf(x.lesson) || null }) &&
        (probeFor(x.lesson, c) !== undefined || record(c, x.lesson) > 0),
    )
    .map((x) => ({ ...x, probeOnly: true as const }));
  return [...own, ...others];
}

/**
 * P(A in this episode | this workspace, the prompt's intent), from the ledger's past episodes here
 * (other sessions only). No prompt: the workspace's per-session rate of A, Laplace-smoothed. With
 * one: the past episodes whose intent shares the most with it (terms weighted by idf over this
 * workspace's intents), the share of them that ran A, smoothed toward the per-session rate (m = 2).
 * ponytail: the last EPISODE_WINDOW episodes; no ledger tables reads as 0 (nothing up front).
 */
export function predictor(
  db: DatabaseSync,
  ws: string,
  sid: string,
  prompt?: string,
): (actionKey: string) => number {
  let eps: { id: string; sid: string; terms: Set<string> }[];
  try {
    eps = db
      .prepare(
        `SELECT id, session_id, intent FROM episodes WHERE workspace = ? AND session_id != ?
         AND intent != '' ORDER BY started_lts DESC, id LIMIT ?`,
      )
      .all(ws, sid, EPISODE_WINDOW)
      .map((r) => ({ id: str(r.id), sid: str(r.session_id), terms: termsOf(str(r.intent)) }));
  } catch {
    return () => 0;
  }
  const sessions = new Set(eps.map((e) => e.sid));
  const q = prompt === undefined ? new Set<string>() : termsOf(prompt);
  const df = new Map<string, number>();
  for (const e of eps) for (const t of e.terms) if (q.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  const sim = eps.map((e) =>
    [...e.terms].reduce(
      (n, t) => n + (q.has(t) ? Math.log(1 + eps.length / (df.get(t) ?? 1)) : 0),
      0,
    ),
  );
  const best = Math.max(0, ...sim);
  const tier = best > 0 ? eps.filter((_, i) => (sim[i] ?? 0) >= best - 1e-9) : [];
  const ran = db.prepare(
    'SELECT DISTINCT episode_id, session_id FROM actions WHERE workspace = ? AND action_key = ?',
  );
  return (actionKey) => {
    const rows = ran.all(ws, actionKey);
    const inEp = new Set(rows.map((r) => str(r.episode_id)));
    const inSession = new Set(rows.map((r) => str(r.session_id)));
    const k = [...sessions].filter((s) => inSession.has(s)).length;
    const pws = (k + 1) / (sessions.size + 2);
    if (prompt === undefined || !tier.length) return pws;
    return (tier.filter((e) => inEp.has(e.id)).length + 2 * pws) / (tier.length + 2);
  };
}

/** A lesson's first-attempt record in this workspace, pooled over runtimes: [hits, n, units]. */
function pooled(c: Ctx, lessonId: string): [number, number, number] {
  const r = c.db
    .prepare(
      `SELECT sum(base_rate_hits) AS hits, sum(base_rate_n) AS n, sum(units) AS u FROM lesson_cells
       WHERE lesson_id = ? AND workspace = ?`,
    )
    .get(lessonId, c.ws);
  return [Number(r?.hits ?? 0), Number(r?.n ?? 0), Number(r?.u ?? 0)];
}

function upfrontLine(c: Ctx, cell: CellView): string {
  const l = cell.lesson;
  const a = display(l.actionKey);
  const r = fixText(c, l);
  const act = l.resolutionKind === 'variant' ? `use \`${r}\` instead` : `run \`${r}\` first`;
  const [hits, n, units] = pooled(c, l.id);
  return clip(
    `[twice:${l.id}] In this repo, \`${a}\` failed with ${causeText(l)} in ${hits} of the last ${n} sessions that ran it; \`${r}\` fixed it in ${sessions(Math.max(1, units))} (not yet verified). If this task runs \`${a}\`, ${act}.`,
    2 * LINE_CHARS,
  );
}

/** Verified proactive lessons the brief leaves to the prompt: this workspace's sessions seldom
 * run their action (P(A) < PREDICT_MIN with no intent yet), so the brief would tell every other
 * task about it, and after a change it would be stale in all of them. */
function deferred(c: Ctx): (CellView & { firm: true })[] {
  // Rare needs evidence: with too little history here, the brief keeps it.
  let known = 0;
  try {
    known = Number(
      c.db
        .prepare('SELECT count(DISTINCT session_id) AS n FROM episodes WHERE workspace = ?')
        .get(c.ws)?.n ?? 0,
    );
  } catch {
    // nothing derived yet
  }
  if (known < DEFER_HISTORY) return [];
  const p0 = predictor(c.db, c.ws, c.sid);
  return proactiveLessons(c)
    .filter((x) => p0(x.lesson.actionKey) < PREDICT_MIN)
    .map((x) => ({ ...x, firm: true as const }));
}

/** Unverified lessons predicted to matter in this episode, most likely failure first. */
function predicted(c: Ctx, prompt: string): Item[] {
  const cells: (CellView & { probeOnly?: true; firm?: true })[] = [
    ...upfrontLessons(c),
    ...deferred(c),
  ];
  if (!cells.length) return [];
  const p = predictor(c.db, c.ws, c.sid, prompt);
  return cells
    .map((cell) => ({ cell, p: p(cell.lesson.actionKey) }))
    .filter((x) => x.p >= PREDICT_MIN)
    .sort(
      (x, y) =>
        y.p * wsRate(c, y.cell) - x.p * wsRate(c, x.cell) || cmp(x.cell.lessonId, y.cell.lessonId),
    )
    .flatMap(({ cell, p: pa }) => {
      // A condition a probe can check is checked now: said only while it holds, with the probe's
      // words; quiet when absent or after a false alarm here. Unknown: the prediction alone.
      const l = cell.lesson;
      const pr = probeFor(l, c);
      const seen = !pr ? undefined : falseAlarm(c, l) ? 'absent' : probeOnce(c, pr.probe);
      // no probe: the record, where it shows A failing every time here (as for record validate)
      const n = pr || falseAlarm(c, l) ? 0 : record(c, l);
      if (seen === 'absent' || ('probeOnly' in cell && seen !== 'present' && !n)) return [];
      const line =
        pr && seen === 'present'
          ? clip(
              `[twice:${l.id}] ${pr.what[0]?.toUpperCase()}${pr.what.slice(1)} right now (probe: ${pr.how}), and this task will likely run \`${display(l.actionKey)}\`: ${l.resolutionKind === 'variant' ? `use \`${fixText(c, l)}\` instead` : `run \`${fixText(c, l)}\` first`}.`,
              2 * LINE_CHARS,
            )
          : n
            ? clip(
                `[twice:${l.id}] In this repo, \`${display(l.actionKey)}\` failed with ${causeText(l)} on the first try in ${lastSessions(n)} that ran it. If this task runs \`${display(l.actionKey)}\`, ${l.resolutionKind === 'variant' ? `use \`${fixText(c, l)}\` instead` : `run \`${fixText(c, l)}\` first`}.`,
                2 * LINE_CHARS,
              )
            : 'firm' in cell
              ? lessonLine(c, cell)
              : upfrontLine(c, cell);
      return [
        {
          id: cell.lessonId,
          line,
          match: l.text,
          lesson: cell,
          // a verified lesson is said on its evidence, not as an unverified prediction
          ...('firm' in cell ? {} : { predicted: pa }),
          ...(seen === 'present' ? { probe: 'present' as const } : {}),
        },
      ];
    });
}

/** This workspace's strategies whose habit this prompt predicts (P(A) >= PREDICT_MIN). */
function strategiesFor(c: Ctx, prompt: string): Item[] {
  let rows: Record<string, SQLInputValue>[];
  try {
    rows = c.db.prepare('SELECT * FROM strategies WHERE workspace = ? ORDER BY id').all(c.ws);
  } catch {
    return [];
  }
  if (!rows.length) return [];
  const p = predictor(c.db, c.ws, c.sid, prompt);
  return rows
    .filter((r) => p(str(r.action_key)) >= PREDICT_MIN)
    .map((r) => {
      const share = Number(r.ms_to) / Math.max(1, Number(r.ms_from));
      const pctOf = share < 0.1 ? 'under a tenth' : `about ${Math.round(share * 10)}/10`;
      const line = clip(
        `[twice:${str(r.id)}] In this repo, \`${str(r.to_cmd)}\` passed where \`${str(r.from_cmd)}\` did, in ${pctOf} of the time (${sessions(Number(r.n_to))} and ${sessions(Number(r.n_from))}). If this task runs \`${str(r.from_cmd)}\`, the faster way is \`${str(r.to_cmd)}\`.`,
        2 * LINE_CHARS,
      );
      return { id: str(r.id), line, match: `${str(r.from_cmd)} ${str(r.to_cmd)}` };
    });
}

// ---------------------------------------------------------------------------------------------
// SessionStart: the brief.

function sessionStart(c: Ctx): HookOutput | undefined {
  bookkeep(() =>
    c.db
      .prepare("DELETE FROM spool WHERE ts < ? AND kind != 'asked'")
      .run(new Date(ms(c.now) - SPOOL_TTL_MS).toISOString()),
  );
  const shown = new Set(spooled(c, 'shown').map((r) => r.key));
  const { policies, facts } = activePoliciesAndFacts(c.db, c.ws);
  // A proactive lesson whose action this workspace's sessions seldom run waits for a prompt that
  // predicts it (deferred()).
  const later = new Set(deferred(c).map((x) => x.lessonId));
  const items = known(c, policies, facts).filter((it) => !later.has(it.id));
  const asked = c.db.prepare("SELECT 1 FROM spool WHERE kind = 'asked' AND key = ? LIMIT 1");
  const failures = c.db.prepare(
    "SELECT count(*) AS n FROM evidence WHERE object_id = ? AND dimension = 'delivered_followed_failure'",
  );
  for (const p of policies) {
    if (p.level === 'context' || asked.get(p.id)) continue;
    // Authority without verification: capped at explain, and the user is asked once (§8).
    const n = Number(failures.get(p.id)?.n ?? 0);
    spool(c, 'asked', p.id);
    const line = clip(
      `[twice:${p.id}] You told me "${p.text}"; following it failed ${n} times. Keep it? (twice approve ${p.id} / twice off ${p.id})`,
      LINE_CHARS,
    );
    items.unshift({ id: p.id, line, match: p.text });
  }
  const ref = `start-${hex(c.now).slice(0, 12)}`;
  const unheld = (xs: Item[]): Item[] =>
    xs.filter((it) => {
      if (shown.has(it.id)) return false;
      if (!it.lesson || !holdout(c.sid, it.id)) return true;
      intervention(c, 'SessionStart', ref, it.id, {
        level: 'context',
        at: 'session_start',
        mode: 'holdout',
        message: it.line,
        ...(it.predicted === undefined ? {} : { predicted: it.predicted }),
      });
      return false;
    });
  // Unverified lessons wait for the prompt: with no intent yet, the workspace's per-session rate
  // of A would put them in every session's brief, and every one is stale after a change.
  const out = pack(unheld(items), BRIEF_CHARS);
  for (const it of out) {
    spool(c, 'shown', it.id);
    intervention(c, 'SessionStart', ref, it.id, {
      level: 'context',
      at: 'session_start',
      mode: 'live',
      message: it.line,
      ...(it.predicted === undefined ? {} : { predicted: it.predicted }),
    });
  }
  return context(
    'SessionStart',
    out.map((it) => it.line),
  );
}

// ---------------------------------------------------------------------------------------------
// UserPromptSubmit: learn while chatting, then just-in-time recall.

/** The attested prompt, and the "noted" echo of each instruction in it (both cores). */
function notePrompt(c: Ctx, text: string, pid: string, policies: PolicyRow[]): string[] {
  const eventId = `hook:${c.sid}:${pid}`;
  // The live prompt hook is an attested channel: this event carries the user's authority, and
  // src/learn turns an explicit instruction in it into an active policy at the next derivation.
  c.events.push({
    id: eventId,
    ts: c.now,
    sessionId: c.sid,
    stream: 'main',
    runtime: c.runtime,
    channel: 'hook-user-prompt',
    workspace: c.ws,
    actor: 'user',
    kind: 'user_message',
    provenance: 'user-said',
    sidechain: false,
    features: messageFeatures(text),
    featVer: FEAT_VER,
    payload: { text },
  });

  const lines: string[] = [];
  // From the text as stored (secrets redacted): the echo never repeats a secret into the transcript.
  extract(redactSecrets(text)).forEach((x, i) => {
    if (x.type !== 'policy' || x.strength !== 'strong') return;
    // The id it will have: an active policy it restates, or the new one this message forms.
    const tokens = new Set(contentTokens(x.body));
    const same = policies.find((p) => {
      const y = extract(p.text, { teach: true }).find((e) => e.type === 'policy');
      return (
        y?.type === 'policy' &&
        sameInstruction(
          { polarity: y.polarity, tokens: new Set(contentTokens(y.body)), stance: y.stance },
          { polarity: x.polarity, tokens, stance: x.stance },
        )
      );
    });
    const id = same?.id ?? h('p-', eventId, i);
    lines.push(clip(`[twice:${id}] Twice: noted — ${x.text} [${id}]`, LINE_CHARS));
  });
  return lines;
}

function promptSubmit(c: Ctx): HookOutput | undefined {
  const text = str(c.input.prompt);
  if (!text.trim()) return undefined;
  const pid = `prompt-${hex(text, c.now).slice(0, 12)}`;
  const { policies, facts } = activePoliciesAndFacts(c.db, c.ws);
  const lines = notePrompt(c, text, pid, policies);
  // Recall: in-scope candidates only, >= 2 content words of the prompt (the relevance floor).
  // ponytail: ranked by words matched, then brevity; FTS5's bm25 over the whole table costs tens of
  // ms at 5k objects (template words match every lesson) and its global top-N can crowd out
  // in-scope hits, while the candidates here are a few dozen.
  const shown = new Set(spooled(c, 'shown').map((r) => r.key));
  const q = termsOf(text);
  const items = known(c, policies, facts)
    .filter((it) => !shown.has(it.id) && !(it.lesson && holdout(c.sid, it.id)))
    .map((it) => ({ it, m: [...termsOf(it.match)].filter((t) => q.has(t)).length }))
    .filter((x) => x.m >= 2)
    .sort((x, y) => y.m - x.m || x.it.line.length - y.it.line.length || cmp(x.it.id, y.it.id))
    .map((x) => x.it);
  // Unverified lessons whose A this prompt predicts, after recall, in the same budget.
  const recalled = new Set(items.map((it) => it.id));
  const guess = predicted(c, text).filter((it) => {
    if (shown.has(it.id) || recalled.has(it.id)) return false;
    if (!holdout(c.sid, it.id)) return true;
    spool(c, 'shown', it.id);
    intervention(c, 'UserPromptSubmit', pid, it.id, {
      level: 'context',
      at: 'prompt',
      mode: 'holdout',
      message: it.line,
      predicted: it.predicted ?? 0,
    });
    return false;
  });
  // Strategies (§4): a cheaper form of a call this prompt predicts, learned from passes.
  const faster = strategiesFor(c, text).filter((it) => {
    if (shown.has(it.id)) return false;
    if (!holdout(c.sid, it.id)) return true;
    spool(c, 'shown', it.id);
    intervention(c, 'UserPromptSubmit', pid, it.id, {
      level: 'context',
      at: 'prompt',
      mode: 'holdout',
      message: it.line,
    });
    return false;
  });
  const budget = PROMPT_CHARS - lines.reduce((n, l) => n + l.length + 1, 0);
  for (const it of pack([...items, ...guess, ...faster], budget, PROMPT_ITEMS)) {
    spool(c, 'shown', it.id);
    intervention(c, 'UserPromptSubmit', pid, it.id, {
      level: 'context',
      at: 'prompt',
      mode: 'live',
      message: it.line,
      ...(it.predicted === undefined ? {} : { predicted: it.predicted }),
      ...(it.probe ? { probe: it.probe } : {}),
    });
    lines.push(it.line);
  }
  return context('UserPromptSubmit', lines);
}

// ---------------------------------------------------------------------------------------------
// Tool calls: the session's calls go to the spool, so later decisions can see blind retries.

interface Call {
  tool: string;
  toolInput: Json;
  features: Features;
  row: ActionRow;
}

function callOf(c: Ctx): Call | undefined {
  const tool = str(c.input.tool_name);
  const toolInput = isObj(c.input.tool_input) ? c.input.tool_input : undefined;
  if (!tool || !toolInput || !SAFE_ID.test(str(c.input.tool_use_id))) return undefined;
  const f = callFeatures(tool, toolInput);
  if (!f.actionKey) return undefined;
  return {
    tool,
    toolInput,
    features: f,
    row: {
      eventId: str(c.input.tool_use_id),
      sessionId: c.sid,
      stream: 'main',
      episodeId: '',
      ord: 0,
      lts: c.now,
      workspace: c.ws,
      runtime: c.runtime,
      toolClass: f.toolClass ?? null,
      actionKey: f.actionKey,
      cmdNorm: f.cmdNorm ?? null,
      outcome: null,
      causeClass: null,
      causeDetail: null,
      unitId: '',
      censored: false,
    },
  };
}

function toolCall(c: Ctx, failed: boolean): Call | undefined {
  const call = callOf(c);
  if (!call) return undefined;
  if (failed) {
    const f = resultFeatures(call.features, str(c.input.error), true, str(c.input.cwd));
    call.row.outcome = f.outcome ?? 'fail';
    call.row.causeClass = f.causeClass ?? null;
    call.row.causeDetail = f.causeDetail ?? null;
  } else call.row.outcome = 'ok';
  spool(c, 'call', call.row.actionKey ?? '', call.row as unknown as Json);
  return call;
}

/** The session's calls after spool row `seq`, in order. */
const callsSince = (c: Ctx, seq: number): ActionRow[] =>
  spooled(c, 'call')
    .filter((r) => r.seq > seq)
    .map((r) => r.data as unknown as ActionRow);

function matcherOf(l: LessonView): Matcher | undefined {
  const lesson = lessonOf({
    id: '',
    failEventId: '',
    actionKey: l.actionKey,
    causeClass: l.causeClass,
    causeDetail: l.causeDetail,
    resolutionKind: l.resolutionKind,
    resolutionSteps: l.resolutionSteps,
    resolutionKey: l.resolutionKey,
    resolvedEventId: null,
    safety: l.safety,
    unitId: '',
    lts: '',
    toolClass: l.toolClass,
    workspace: '',
    runtime: '',
  });
  return lesson ? matcher(lesson) : undefined;
}

/** The lesson's R and its siblings' R: any of them treated the failure. */
function treatments(c: Ctx, l: LessonView, m: Matcher): Matcher[] {
  return [m, ...siblingsOf(c.db, l).flatMap((x) => matcherOf(x) ?? [])];
}

// ---------------------------------------------------------------------------------------------
// PostToolUseFailure: the flagship. The failure was observed, not predicted, so an exact
// (action key, cause class, cause detail) lookup is the whole retrieval.

const STATE_RANK: Record<string, number> = {
  active: 6,
  verified: 5,
  revalidating: 4,
  shadow: 3,
  candidate: 2,
  tentative: 1,
};
const belief = (x: CellView) => x.alpha / (x.alpha + x.beta);
const rank = (x: CellView) => (x.transferred ? STATE_RANK.shadow : STATE_RANK[x.effective]) ?? 0;
/** Strongest first: state, belief, fewer steps, id. */
const strongest = (x: CellView, y: CellView) =>
  rank(y) - rank(x) ||
  belief(y) - belief(x) ||
  x.lesson.resolutionSteps.length - y.lesson.resolutionSteps.length ||
  (x.lessonId < y.lessonId ? -1 : 1);

function postFailure(c: Ctx): HookOutput | undefined {
  if (c.input.is_interrupt === true) return undefined;
  const call = toolCall(c, true);
  if (call?.row.outcome !== 'fail' || !call.row.actionKey) return undefined;
  const hinted = new Set(spooled(c, 'hint').map((r) => r.key));
  const best = cellsForFailure(
    c.db,
    c.ws,
    c.runtime,
    call.row.actionKey,
    call.row.causeClass,
    call.row.causeDetail,
    c.now,
  )
    .filter((x) => SPEAKS.has(x.level) && !hinted.has(x.lessonId))
    .sort(strongest)[0];
  const lines: string[] = [];
  const ref = str(c.input.tool_use_id);
  if (best) {
    const message = hintText(c, best);
    spool(c, 'hint', best.lessonId, {
      lesson: best.lesson as unknown as Json,
      level: best.level,
      firm: firm(best),
      cmd: call.row.cmdNorm ?? '',
    });
    intervention(c, 'PostToolUseFailure', ref, best.lessonId, {
      level: 'context',
      at: 'post_failure',
      mode: 'live',
      message,
    });
    lines.push(message);
  }
  // The call ran what an active user instruction says not to (`npm` under "use pnpm, not npm"),
  // and failed: the instruction again, at the moment it applies. Once per session.
  for (const p of activePoliciesAndFacts(c.db, c.ws).policies) {
    if (p.level !== 'context' || hinted.has(p.id)) continue;
    const x = extract(p.text, { teach: true }).find((e) => e.type === 'policy');
    if (x?.type !== 'policy' || !takes(x.stance, call.row.cmdNorm, -1)) continue;
    const message = clip(`[twice:${p.id}] Your instruction: ${p.text}`, LINE_CHARS);
    spool(c, 'hint', p.id);
    intervention(c, 'PostToolUseFailure', ref, p.id, {
      level: 'context',
      at: 'post_failure',
      mode: 'live',
      message,
    });
    lines.push(message);
  }
  return context('PostToolUseFailure', lines);
}

/** A command's tokens, lowercased, with `flag` added, sorted: equal for `x f` and `x` + f. */
const tokenSet = (cmd: string, flag: string): string =>
  [...new Set([...cmd.toLowerCase().split(/\s+/).filter(Boolean), flag])].sort().join(' ');

/** The commands (token sets) the agent ran successfully with `flag` in the session where the user
 * gave the instruction `sourceEventId` carries: the instruction's scope, as observed. */
function taughtWith(c: Ctx, sourceEventId: string, flag: string): string[] {
  let rows: Record<string, SQLInputValue>[];
  try {
    rows = c.db
      .prepare(
        `SELECT a.cmd_norm AS cmd FROM actions a JOIN events e ON e.id = ?
         WHERE a.session_id = e.session_id AND a.workspace = ? AND a.outcome = 'ok'`,
      )
      .all(sourceEventId, c.ws);
  } catch {
    return []; // nothing derived yet: no observed scope, no deny
  }
  return rows
    .map((r) => str(r.cmd))
    .filter((x) => takes({ [flag]: 1 }, x, 1))
    .map((x) => tokenSet(x, flag));
}

// ---------------------------------------------------------------------------------------------
// PreToolUse: decisions only (deny or rewrite). Context here would arrive after the call ran.

const deny = (reason: string): HookOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: reason,
  },
});

function preToolUse(c: Ctx): HookOutput | undefined {
  const call = callOf(c);
  if (!call?.row.actionKey) return undefined;
  const ref = str(c.input.tool_use_id);
  const steered = new Set(spooled(c, 'steer').map((r) => r.key));
  // The agent's own command is never echoed back (it may be the bypass): A is named by its key,
  // and R comes last on the line.
  const steer = (l: LessonView, why: string): HookOutput => {
    const a = display(l.actionKey);
    const message = clip(
      `[twice:${l.id}] Not running \`${a}\`: ${why}. ${howTo(c, l, a)}`,
      2 * LINE_CHARS,
    );
    spool(c, 'steer', l.id);
    intervention(c, 'PreToolUse', ref, l.id, {
      level: 'steer',
      at: 'pre_action',
      mode: 'live',
      message,
    });
    return deny(message);
  };

  // 1. After a post-failure hint: A attempted again without R is a steer (§7, in-session steer).
  //    The failure this session observed is the evidence that the condition holds, as a probe's
  //    answer is for validate, so any safe lesson that hinted steers, verified or not, local or
  //    from another runtime here (ARCHITECTURE invariant 3); an unverified one says so. A
  //    sibling's R (another fix that resolved this failure before) treats it too: the agent took a
  //    known fix, so the attempt is not a retry without one. Session-local, never persisted.
  //    Its evidence is the failure since, so an earlier deny of the lesson this session (ignored,
  //    or followed and R failed) does not use it up: once per lesson and session, keyed apart.
  for (const hint of spooled(c, 'hint')) {
    const l = hint.data.lesson as LessonView | undefined;
    if (l?.safety !== 'safe' || steered.has(`retry:${l.id}`)) continue;
    const m = matcherOf(l);
    if (!m?.isAttempt(call.row) || m.rShape(call.row)) continue;
    // the observed failure is evidence about the call that failed, not about another form of it
    // (`git commit --no-verify` after `git commit` failed its hook is not that call)
    if (hint.data.cmd !== (call.row.cmdNorm ?? '')) continue;
    const fixes = treatments(c, l, m);
    if (callsSince(c, hint.seq).some((x) => fixes.some((f) => f.isR(x)))) continue;
    const unverified = hint.data.firm === true ? '' : ' (the fix is not yet verified here)';
    spool(c, 'steer', `retry:${l.id}`);
    return steer(
      l,
      `it just failed with ${causeText(l)} in this session and nothing since fixed it${unverified}`,
    );
  }

  // 1b. The user's own instruction, at the action it names (§8): an active policy the user gave on
  //     an attested channel says not to use the program this call runs ("use pnpm, not npm"). The
  //     user's words are the authority, not Twice's inference, so no holdout; a policy capped at
  //     explain (it kept failing when followed) or one the user corrected never denies. Once per
  //     policy and session.
  //     A flag the user said always to use ("always run the auth tests with `--runInBand`") is
  //     scoped by evidence, not by guessing what "the auth tests" are: the command the agent ran
  //     with that flag, successfully, in the session where the user said it. This call is that
  //     command without the flag.
  const program = call.row.toolClass === 'shell' ? call.row.actionKey.slice(6).split(' ')[0] : '';
  const cmd = call.row.cmdNorm ?? '';
  if (program) {
    for (const p of activePoliciesAndFacts(c.db, c.ws).policies) {
      if (p.authority !== 'user' || p.level !== 'context' || steered.has(p.id)) continue;
      const x = extract(p.text, { teach: true }).find((e) => e.type === 'policy');
      if (x?.type !== 'policy') continue;
      let why = '';
      if (x.stance[program.toLowerCase()] === -1) why = `Not running \`${program}\``;
      else {
        const flag = Object.keys(x.stance).find(
          (e) => x.stance[e] === 1 && e.startsWith('-') && !takes({ [e]: 1 }, cmd, 1),
        );
        if (flag && taughtWith(c, p.sourceEventId, flag).includes(tokenSet(cmd, flag))) {
          // the flag as the user wrote it (entities are lowercased)
          const said = p.text.split(/[\s`'"]+/).find((t) => t.toLowerCase() === flag) ?? flag;
          why = `Not running \`${cmd}\` without \`${said}\``;
        }
      }
      if (!why) continue;
      const message = clip(`[twice:${p.id}] ${why}. Your instruction: ${p.text}`, LINE_CHARS);
      spool(c, 'steer', p.id);
      intervention(c, 'PreToolUse', ref, p.id, {
        level: 'steer',
        at: 'pre_action',
        mode: 'live',
        message,
      });
      return deny(message);
    }
  }

  // 2. Validate (§7): a safe lesson whose condition a probe can check, from tentative on, local or
  //    transferred from another runtime of this workspace. The probe is the evidence that the
  //    condition holds right now; the lesson only says which probe and which fix. Present: deny
  //    with R. Absent: the call runs and nothing is said (recorded, so the session stays an
  //    untreated observation). Unknown, an error or no budget left: nothing (fail open).
  const done = spooled(c, 'call').map((r) => r.data as unknown as ActionRow);
  const absent = new Set<string>();
  for (const cell of cellsForProbe(c.db, c.ws, c.runtime, call.row.actionKey, c.now).sort(
    strongest,
  )) {
    const l = cell.lesson;
    if (l.safety !== 'safe' || steered.has(l.id)) continue;
    const m = matcherOf(l);
    if (!m?.isAttempt(call.row) || m.rShape(call.row)) continue;
    if (treatments(c, l, m).some((f) => done.some(f.isR))) continue;
    const p = probeFor(l, c, str(call.toolInput.file_path));
    if (!p || falseAlarm(c, l)) continue;
    // one deny per probed condition per session: a sibling's fix is not a second chance to deny
    if (steered.has(`probe:${JSON.stringify(p.probe)}`)) continue;
    const result = probeOnce(c, p.probe);
    if (result === 'present') {
      const a = display(l.actionKey);
      const fix =
        l.resolutionKind === 'variant'
          ? `Use \`${fixText(c, l)}\` instead.`
          : `Run \`${fixText(c, l)}\` first, then \`${a}\`.`;
      const what = `${p.what[0]?.toUpperCase()}${p.what.slice(1)}`;
      const message = clip(
        `[twice:${l.id}] ${what} right now (probe: ${p.how}). ${fix}`,
        2 * LINE_CHARS,
      );
      spool(c, 'steer', l.id);
      spool(c, 'steer', `probe:${JSON.stringify(p.probe)}`);
      intervention(c, 'PreToolUse', ref, l.id, {
        level: 'validate',
        at: 'pre_action',
        mode: 'live',
        message,
        probe: 'present',
      });
      return deny(message);
    }
    if (result !== 'absent') continue;
    absent.add(l.id);
    if (spooled(c, 'probe', `absent:${l.id}`).length) continue;
    spool(c, 'probe', `absent:${l.id}`);
    intervention(c, 'PreToolUse', ref, l.id, {
      level: 'validate',
      at: 'pre_action',
      mode: 'probe-absent',
      message: `[twice:${l.id}] probe: ${p.how} (condition absent)`,
      probe: 'absent',
    });
  }

  // 2b. Record validate (§7): for a condition no probe can check, the ledger's own record stands
  //     in for the probe. A clean, safe lesson (from tentative on, local or from another runtime
  //     of this workspace) denies A when A failed with S on the first attempt in every one of at
  //     least RECORD_MIN recent sessions here. A censored first attempt observes nothing, so a
  //     deny never feeds the record it rests on: holdout sessions (10%) and ignored denies do, and
  //     an ignored deny whose A worked is a false alarm that pauses it, as for a probe.
  for (const cell of cellsForProbe(c.db, c.ws, c.runtime, call.row.actionKey, c.now).sort(
    strongest,
  )) {
    const l = cell.lesson;
    if (l.safety !== 'safe' || steered.has(l.id) || absent.has(l.id)) continue;
    if (l.resolutionKind !== 'prerequisite' && l.resolutionKind !== 'variant') continue;
    if (!identified({ causeClass: l.causeClass, causeDetail: detailOf(l) || null })) continue;
    const m = matcherOf(l);
    if (!m?.isAttempt(call.row) || m.rShape(call.row)) continue;
    if (treatments(c, l, m).some((f) => done.some(f.isR))) continue;
    // a condition a live probe can check is the probe's to call (step 2)
    if (probeFor(l, c, str(call.toolInput.file_path)) || falseAlarm(c, l)) continue;
    const key = `record:${JSON.stringify([l.actionKey, l.causeClass, l.causeDetail])}`;
    if (steered.has(key)) continue;
    const n = record(c, l);
    // Where the record is mixed, the exposure (§4): the argument that separated the first attempts
    // that failed with S from those that passed puts this call on the failing side.
    const x = n ? undefined : exposureFor(c, l, call.toolInput);
    if (!n && !x) continue;
    if (holdout(c.sid, l.id)) {
      intervention(c, 'PreToolUse', ref, l.id, {
        level: 'validate',
        at: 'pre_action',
        mode: 'holdout',
        message: `[twice:${l.id}] holdout`,
      });
      continue;
    }
    const a = display(l.actionKey);
    const seen = x
      ? `with ${exposureText(x)} it failed with ${causeText(l)} on the first try in all ${sessions(x.hits)} here that ran it so, and otherwise passed (${sessions(x.misses)})`
      : `it failed with ${causeText(l)} on the first try in ${lastSessions(n)} here that ran it`;
    const message = clip(
      `[twice:${l.id}] Not running \`${a}\`: ${seen} (no live check can see this). ${howTo(c, l, a)}`,
      2 * LINE_CHARS,
    );
    spool(c, 'steer', l.id);
    spool(c, 'steer', key);
    intervention(c, 'PreToolUse', ref, l.id, {
      level: 'validate',
      at: 'pre_action',
      mode: 'live',
      message,
    });
    return deny(message);
  }

  // 3. A common failure (base rate >= 0.9, recent, verified, approved: a proactive steer needs
  //    `twice approve`), unless a probe just found its condition absent.
  for (const cell of cellsForAction(c.db, c.ws, c.runtime, call.row.actionKey, c.now)) {
    const l = cell.lesson;
    if (!firm(cell) || l.safety !== 'safe' || !SPEAKS.has(cell.level) || steered.has(l.id)) {
      continue;
    }
    if (absent.has(l.id)) continue;
    const m = matcherOf(l);
    if (!m?.isAttempt(call.row) || m.rShape(call.row)) continue;
    if (treatments(c, l, m).some((f) => done.some(f.isR))) continue;
    const recent = ms(c.now) - ms(cell.lastEvidenceLts) <= RECENT_MS;
    if (cell.approved === 1 && rateOf(cell) >= PRE_ACTION_BASE_RATE && recent) {
      if (holdout(c.sid, l.id)) {
        intervention(c, 'PreToolUse', ref, l.id, {
          level: 'steer',
          at: 'pre_action',
          mode: 'holdout',
          message: `[twice:${l.id}] holdout`,
        });
        continue;
      }
      return steer(l, `it fails with ${causeText(l)} in ${pct(rateOf(cell))} of sessions here`);
    }
  }

  // 4. Rewrite: read-only tools and approved templates only.
  if (READ_ONLY.has(call.row.toolClass ?? '')) return rewrite(c, call, ref);
  // Block: only approved irreversible templates. ponytail: none is defined yet, so never.
  // ponytail: the stale-steer rule (context after 20 steers without an untreated trial) waits
  // for steers that aren't probe-gated or session-local; both of those observe the world anew.
  return undefined;
}

/** read-unique-basename: Read of a missing path, and exactly one file of that name here. */
function rewrite(c: Ctx, call: Call, ref: string): HookOutput | undefined {
  const path = str(call.toolInput.file_path);
  if (call.tool !== 'Read' || !path || existsSync(path)) return undefined;
  const cell = cellsForAction(c.db, c.ws, c.runtime, call.row.actionKey ?? '', c.now).find(
    (x) =>
      firm(x) &&
      x.approved === 1 &&
      x.lesson.safety === 'safe' &&
      x.lesson.causeClass === 'wrong-location',
  );
  const found = cell ? uniqueFile(c.ws, basename(path)) : undefined;
  if (!cell || !found) return undefined;
  const message = `[twice:${cell.lessonId}] ${path} does not exist; reading ${found}, the only ${basename(path)} here.`;
  intervention(c, 'PreToolUse', ref, cell.lessonId, {
    level: 'rewrite',
    at: 'pre_action',
    mode: 'live',
    message,
  });
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: message,
      updatedInput: { ...call.toolInput, file_path: found },
    },
  };
}

const WALK_LIMIT = 5000;

/** The one file named `name` under `root` (bounded walk, no dot dirs or node_modules). */
function uniqueFile(root: string, name: string): string | undefined {
  const found: string[] = [];
  const queue = [root];
  let seen = 0;
  // ponytail: a bounded breadth-first walk; `git ls-files` when a repo outgrows it.
  while (queue.length && seen < WALK_LIMIT && found.length < 2) {
    const dir = queue.shift() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      seen++;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      if (e.isDirectory()) queue.push(join(dir, e.name));
      else if (e.name === name) found.push(join(dir, e.name));
    }
  }
  return found.length === 1 && seen < WALK_LIMIT ? found[0] : undefined;
}

// ---------------------------------------------------------------------------------------------
// Probes (VERIFICATION rung 3): a live check that the lesson's condition holds.

function probeFor(
  l: CauseOf,
  c: Ctx,
  /** The file the call names (a wrong-location lesson probes it). */
  path = '',
): { probe: Probe; what: string; how: string } | undefined {
  const d = detailOf(l);
  const cwd = str(c.input.cwd);
  // A check the user declared for this action and cause: it sees the call's own target, so only
  // before a call (never on a prompt, where there is no call yet).
  const declared = c.declared.find(
    (x) =>
      x.when === l.actionKey &&
      (!x.cause || x.cause === l.causeClass) &&
      (!x.detail || x.detail === l.causeDetail),
  );
  if (declared) {
    if (str(c.input.hook_event_name) !== 'PreToolUse') return undefined;
    return {
      probe: { kind: 'declared', id: declared.id },
      what: `${causeText(l)} holds for this call`,
      how: declared.how,
    };
  }
  if (l.causeClass === 'service-unavailable') {
    // Only a local service (`:5432`): a detail that names a remote host (`db:5432`) is not probed.
    const port = Number(/^:(\d{2,5})\b/.exec(d)?.[1]);
    if (!port || port > 65535) return undefined;
    return {
      probe: { kind: 'tcp', host: '127.0.0.1', port },
      what: `nothing is listening on :${port}${d.includes(' ') ? ` (${d.split(' ')[1]})` : ''}`,
      how: `TCP connect to 127.0.0.1:${port}`,
    };
  }
  if (l.causeClass === 'missing-dependency' && d.startsWith('/')) {
    // Only where a dependency is installed: the workspace, /usr, /opt. A path from error text is
    // never stat'ed elsewhere (/net/<host>/… mounts on an autofs host map).
    const p = resolve(d);
    if (![`${c.ws}/`, `${cwd}/`, '/usr/', '/opt/'].some((r) => r !== '/' && p.startsWith(r))) {
      return undefined;
    }
    return { probe: { kind: 'path', path: p }, what: `${p} is missing`, how: `looked for ${p}` };
  }
  if (l.causeClass === 'missing-dependency' && /^[\w.+-]+$/.test(d)) {
    return {
      probe: { kind: 'binary', name: d, cwd },
      what: `${d} is not installed`,
      how: `looked for ${d} on PATH, in node_modules/.bin and .venv/bin`,
    };
  }
  if (l.causeClass === 'auth' && /^[A-Z][A-Z0-9_]*$/.test(d)) {
    return {
      probe: { kind: 'env', name: d, cwd },
      what: `${d} is not set`,
      how: `looked for ${d} in the environment and .env files`,
    };
  }
  if (l.causeClass === 'wrong-location' && path) {
    return {
      probe: { kind: 'path', path },
      what: `${path} does not exist`,
      how: `looked for ${path}`,
    };
  }
  return undefined;
}

/** A probe's answer, once per session (by probe: siblings share it), within the hook's budget.
 * A throw, a timeout or no budget left is unknown: nothing is denied (fail open). */
function probeOnce(c: Ctx, p: Probe): ProbeResult {
  const key = JSON.stringify(p);
  const cached = spooled(c, 'probe', key)[0];
  if (cached) return (str(cached.data.result) || undefined) as ProbeResult;
  if (PROBE_COST_MS[p.kind] > c.budget) return undefined;
  c.budget -= PROBE_COST_MS[p.kind];
  let result: ProbeResult;
  try {
    const r = c.probe(p);
    result = r === 'present' || r === 'absent' ? r : undefined;
  } catch {
    result = undefined;
  }
  spool(c, 'probe', key, { result: result ?? '' });
  return result;
}

/** The last word on this failure's probe here (this workspace, any runtime, the lesson or a
 * sibling) was a false alarm: a validate deny, then A worked without R. Validation of it pauses
 * until R is seen working again (a resolution or a followed success). */
function falseAlarm(c: Ctx, l: LessonView): boolean {
  const ids = [l.id, ...siblingsOf(c.db, l).map((x) => x.id)];
  const r = c.db
    .prepare(
      `SELECT dimension FROM evidence WHERE object_id IN (${ids.map(() => '?').join(', ')})
       AND json_extract(cell_key, '$[0]') = ?
       AND dimension IN ('probe_false_alarm', 'resolution', 'delivered_followed_success')
       ORDER BY lts DESC, dimension = 'probe_false_alarm' DESC LIMIT 1`,
    )
    .get(...ids, c.ws);
  return r?.dimension === 'probe_false_alarm';
}

const ENV_FILES = ['.env', '.env.local'];
const ENV_BYTES = 65_536;

/** The first 64 KB of a regular file; '' for anything else. The repo controls these files: a
 * symlink to /dev/zero or a FIFO must not hang the hook (non-blocking open, fstat, bounded read). */
function head(file: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return '';
    const buf = Buffer.alloc(ENV_BYTES);
    return buf.toString('utf8', 0, readSync(fd, buf, 0, ENV_BYTES, 0));
  } catch {
    return ''; // no such file
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Where a project installs its tools: node_modules/.bin from cwd up to the root, .venv/bin and
 * venv/bin; the package directory too (a package named as its binary). */
function toolDirs(cwd: string): string[] {
  const out = [join(cwd, '.venv', 'bin'), join(cwd, 'venv', 'bin'), join(cwd, 'node_modules')];
  for (let d = cwd, up = ''; d !== up; up = d, d = dirname(d)) {
    out.push(join(d, 'node_modules', '.bin'));
  }
  return out;
}

/** Real probes: TCP connect (30 ms), PATH and project tool lookup, path existence, an environment
 * variable (this process's environment, then a key in the workspace's .env files). */
export function realProbe(p: Probe): ProbeResult {
  if (p.kind === 'declared') return undefined; // the caller runs declared checks
  if (p.kind === 'path') return existsSync(p.path) ? 'absent' : 'present';
  if (p.kind === 'env') {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(p.name)) return undefined;
    if (process.env[p.name]) return 'absent';
    const key = new RegExp(`^\\s*(?:export\\s+)?${p.name}\\s*=\\s*\\S`, 'm');
    return ENV_FILES.some((f) => key.test(head(join(p.cwd, f)))) ? 'absent' : 'present';
  }
  if (p.kind === 'binary') {
    const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), ...toolDirs(p.cwd)];
    return dirs.some((d) => existsSync(join(d, p.name))) ? 'absent' : 'present';
  }
  if (!/^[\w.-]+$/.test(p.host) || !Number.isInteger(p.port)) return undefined;
  // ponytail: a synchronous connect through bash's /dev/tcp keeps decide() synchronous; no bash
  // (or a timeout) reads as unknown, so nothing is denied.
  const r = spawnSync('bash', ['-c', 'exec 3<>"/dev/tcp/$1/$2"', 'probe', p.host, String(p.port)], {
    timeout: 30,
    stdio: 'ignore',
  });
  if (r.error || r.signal) return undefined;
  return r.status === 0 ? 'absent' : 'present';
}
