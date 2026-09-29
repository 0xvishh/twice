// L2 facts and L5 user policies from conversation (docs/LEARNING_MODEL.md §8), plus the
// governance that targets them. Deterministic rules only: an extraction table (extract) and a
// chronological fold of messages, deliveries and governance (foldConversation).

import { h } from '../experience/index.ts';
import { contentTokens, jaccard, words } from '../text.ts';
import { COMPLIANCE_WINDOW, POLICY_CAP_FAILURES } from './gate.ts';
import {
  type ActionIndex,
  type ActionRow,
  anchorOf,
  type Compliance,
  type Intervention,
  type Outcome,
} from './lessons.ts';
import { type ChangeRow, type EvidenceRow, independent } from './replay.ts';

// ---------------------------------------------------------------------------------------------
// Extraction: one message -> policies and facts, per sentence of the first 3.

export type Polarity = 'do' | 'dont';

export type Extraction =
  | {
      type: 'policy';
      strength: 'strong' | 'soft';
      polarity: Polarity;
      /** The sentence as said. */
      text: string;
      /** The instruction without its markers; what clustering compares. */
      body: string;
      /** Programs, flags and files named, lowercased: the subject. */
      entities: string[];
      /** entity -> +1 (use it) or -1 (don't). */
      stance: Record<string, 1 | -1>;
      global: boolean;
    }
  | {
      type: 'fact';
      kind: 'fact' | 'preference';
      text: string;
      subjectKey: string;
      subjectText: string;
      value: string;
    };

const MAX_SENTENCES = 3;
const MAX_TEXT = 300;

const FENCED = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g;
const QUOTE_LINE = /^\s*>.*$/gm;
/** Quoted speech: a double-quoted span of more than one word. A quoted single word is a name. */
const QUOTED = /"[^"\n]*\s[^"\n]*"|“[^”]*”/g;
const SENTENCE = /(?<=[.!?])\s+|\n+/;

const QUESTION =
  /\?\s*$|^(?:what|why|how|when|where|who|which|whose|could|would|is|are|was|were|does|did|will|shall|may|might|can (?:you|we|i)|do (?:you|we|i|they)|should (?:i|we))\b/i;
const PLEASANTRY =
  /^(?:never\s?mind|no worries|no problem|no thanks|no need|thanks|thank you|ty|ok(?:ay)?|great|cool|sounds good|sure|nice|perfect|lgtm|got it|good job|well done)\b/i;
const THIRD_PERSON =
  /^(?:it|this|that|they|he|she|there|everything|nothing|something|the\s+[\w.-]+(?:\s+[\w.-]+)?)\s+(?:\w+\s+)?(?:always|never|keeps?)\b/i;
const SOFT =
  /^(?:(?:no|nope|nah|wrong|incorrect|not quite|actually|instead|hmm|wait)\b|(?:that'?s|that is|this is|it'?s)\s+(?:wrong|not right|incorrect|not it|not what i (?:meant|asked(?: for)?|wanted))\b)[\s,.!:;-]*/i;
/** "not npm, pnpm": a soft "use pnpm not npm". */
const NOT_X = /^not\s+(\S+)\s*,\s*(.+)$/i;
const FROM_NOW = /\bfrom now on\b[\s,]*/i;
const LEAD =
  /^(?:(?:please|and|so|also|ok|okay)[\s,]+)*(?:(?:you|we)\s+(?:(?:should|must|need to)\s+)?)?/i;
const ALWAYS_NEVER = /^(?:always|never)\b/i;
const REMEMBER = /^remember\b(?:\s+(?:that|to))?[\s,:]*/i;
const AGAIN = /\b(?:don'?t|do not|never)\b.*\bagain\b/i;
const USE_NOT =
  /^(?:(?:please|always)\s+)*use\s+(.+?)[\s,]+(?:not|instead of|rather than)\s+(.+?)$/i;
const DONT =
  /^(?:(?:please|you|we|from now on)[\s,]+)*(?:never|don'?t|do not|stop|avoid|no longer|quit)\b/i;
const GLOBAL =
  /\b(?:everywhere|globally|in (?:all|every) (?:projects?|repos?|repositories|workspaces?))\b/i;

const FACTS: [RegExp, 'fact' | 'preference'][] = [
  [
    /^(?:our|my)\s+(.{2,60}?)\s+(?:is|are|lives?|runs?)\s+(?:now\s+)?(?:(?:at|on|in|under)\s+)?(.+)$/i,
    'fact',
  ],
  [
    /^(?:(?:the|our|my)\s+)?(.{2,60}?)\s+(?:(?:has|have|was|were)\s+)?(?:moved|migrated)\s+(?:to|into)\s+(.+)$/i,
    'fact',
  ],
  [/^(?:the\s+)?(.{2,60}?)\s+(?:is|are)\s+now\s+(?:(?:at|on|in)\s+)?(.+)$/i, 'fact'],
  [/^i\s+(?:prefer|like)\s+(.+?)()$/i, 'preference'],
  [/^i(?:'ve|\s+have)?\s+already\s+(.+?)()$/i, 'fact'],
];

const PROGRAMS = new Set(
  (
    'npm pnpm yarn bun npx node deno python python3 pip pip3 uv poetry docker podman kubectl ' +
    'helm terraform git gh make cmake cargo go rustc java mvn gradle jest vitest pytest mocha ' +
    'eslint biome prettier tsc webpack vite psql mysql redis sqlite sqlite3 postgres postgresql ' +
    'mongo curl wget ssh brew apt apt-get ruby gem bundle rails php composer'
  ).split(' '),
);

const trimEnd = (s: string) => s.replace(/[\s.!;:,]+$/, '').trim();

/** Programs, flags and file names a sentence mentions (backticked spans count whole). */
export function entities(s: string): string[] {
  const out = new Set<string>();
  const flag = (t: string) => out.add((t.split('=')[0] ?? t).toLowerCase());
  for (const m of s.matchAll(/`([^`]+)`/g)) {
    const t = (m[1] ?? '').trim().split(/\s+/);
    if (t[0]) out.add(t[0].toLowerCase());
    for (const x of t.slice(1)) if (/^--?[a-z]/i.test(x)) flag(x);
  }
  for (const raw of s.replace(/`[^`]*`/g, ' ').split(/\s+/)) {
    const t = raw.replace(/^[("'[]+|[)"'\],.;:!?]+$/g, '');
    if (/^--?[a-z][\w-]*(?:=\S*)?$/i.test(t)) flag(t);
    else if (PROGRAMS.has(t.toLowerCase())) out.add(t.toLowerCase());
    else if (/^[\w-]{2,}\.[a-z]{1,5}$/i.test(t) || /\w\/\w/.test(t)) out.add(t.toLowerCase());
  }
  return [...out].sort();
}

const subjectKeyOf = (s: string) => [...words(s)].sort().join(' ');

function policy(
  text: string,
  body: string,
  strength: 'strong' | 'soft',
  useNot: RegExpExecArray | null,
): Extraction | null {
  if (!contentTokens(body).length) return null;
  const stance: Record<string, 1 | -1> = {};
  let polarity: Polarity = 'do';
  if (useNot) {
    for (const e of entities(useNot[2] ?? '')) stance[e] = -1;
    for (const e of entities(useNot[1] ?? '')) stance[e] = 1;
  } else {
    polarity = DONT.test(body) || AGAIN.test(body) ? 'dont' : 'do';
    for (const e of entities(body)) stance[e] = polarity === 'do' ? 1 : -1;
  }
  return {
    type: 'policy',
    strength,
    polarity,
    text: text.slice(0, MAX_TEXT),
    body,
    entities: Object.keys(stance).sort(),
    stance,
    global: GLOBAL.test(body),
  };
}

function fact(text: string, body: string): Extraction | null {
  for (const [re, kind] of FACTS) {
    const m = re.exec(body);
    if (!m) continue;
    const subject = trimEnd(m[1] ?? '');
    const value = m[2] ? trimEnd(m[2]) : kind === 'preference' ? subject : 'done';
    const subjectKey = subjectKeyOf(subject);
    if (!subjectKey || !value) continue;
    return {
      type: 'fact',
      kind,
      text: text.slice(0, MAX_TEXT),
      subjectKey,
      subjectText: subject,
      value,
    };
  }
  return null;
}

/**
 * Policies and facts in a human message (LEARNING_MODEL §8). Rejected: questions, pleasantries,
 * third-person habit statements, quoted or fenced text, and anything past the first 3 sentences.
 * `teach` (an explicit `twice teach`) makes any remaining instruction strong.
 */
export function extract(message: string, opts: { teach?: boolean } = {}): Extraction[] {
  const clean = message.replace(FENCED, ' ').replace(QUOTE_LINE, ' ').replace(QUOTED, ' ');
  const sentences = clean
    .split(SENTENCE)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_SENTENCES);
  const out: Extraction[] = [];
  for (const raw of sentences) {
    const text = trimEnd(raw);
    if (!text || QUESTION.test(raw) || PLEASANTRY.test(text)) continue;
    let body = text;
    let soft = false;
    for (let m = SOFT.exec(body); m?.[0]; m = SOFT.exec(body)) {
      body = body.slice(m[0].length).trim();
      soft = true;
    }
    const notX = NOT_X.exec(body);
    if (notX) {
      body = `use ${notX[2]} not ${notX[1]}`;
      soft = true;
    }
    if (!body || THIRD_PERSON.test(body) || PLEASANTRY.test(body)) continue;
    const fromNow = FROM_NOW.test(body);
    body = body.replace(FROM_NOW, '').replace(LEAD, '').trim();
    const remember = REMEMBER.exec(body);
    if (remember) {
      const rest = body.slice(remember[0].length).trim();
      const x = fact(text, rest) ?? policy(text, rest, 'strong', USE_NOT.exec(rest));
      if (x) out.push(x);
      continue;
    }
    const useNot = USE_NOT.exec(body);
    const strong = fromNow || ALWAYS_NEVER.test(body) || AGAIN.test(body) || useNot !== null;
    let x: Extraction | null = null;
    if (strong && !(soft && notX)) x = policy(text, body, 'strong', useNot);
    else x = fact(text, body);
    if (!x && soft) {
      // A correction needs something to cluster on: a content word of >= 4 characters.
      if (contentTokens(body).some((t) => t.length >= 4)) x = policy(text, body, 'soft', useNot);
    } else if (!x && opts.teach) x = policy(text, body, 'strong', useNot);
    if (x) out.push(x);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The fold.

export interface Message {
  eventId: string;
  lts: string;
  sessionId: string;
  workspace: string | null;
  kind: 'user_message' | 'teach';
  /** user-said (attested), user-said-unattested (backfill) or agent-relayed. */
  provenance: string;
  text: string;
  unit: string;
}

export interface ConvGov {
  eventId: string;
  lts: string;
  kind: 'approve' | 'off' | 'forget' | 'correct';
  targetKind: 'policy' | 'fact' | 'lesson';
  anchorEventId: string;
  /** correct: the corrected instruction or fact. */
  text: string;
  workspace: string | null;
  /** lesson targets: resolved by the lesson side. */
  lessonId: string | null;
  unit: string;
}

export interface PolicyRow {
  id: string;
  workspace: string;
  subjectKey: string;
  polarity: Polarity;
  text: string;
  level: 'context' | 'explain';
  at: 'session_start';
  authority: 'user' | 'correction' | 'user-unattested' | 'agent-relayed';
  verification: 'unverified' | 'confirmed';
  sourceEventId: string;
  state: 'active' | 'candidate' | 'superseded' | 'degraded' | 'retired';
  stateSinceLts: string;
}

export interface FactRow {
  id: string;
  kind: 'fact' | 'preference';
  workspace: string;
  subjectKey: string;
  subjectText: string;
  value: string;
  authority: 'user' | 'user-unattested' | 'agent-relayed';
  sourceEventId: string;
  validFromLts: string;
  validToLts: string | null;
  supersededBy: string | null;
  state: 'active' | 'candidate' | 'superseded' | 'retired';
}

export interface RelationRow {
  src: string;
  type: string;
  dst: string;
  lts: string;
  eventId: string;
}

export interface ConvOut {
  policies: PolicyRow[];
  facts: FactRow[];
  relations: RelationRow[];
  changes: ChangeRow[];
  evidence: EvidenceRow[];
  /** Intervention event id -> what the agent did after a policy delivery. */
  observed: Map<string, { compliance: Compliance; outcome: Outcome | null }>;
  unresolved: ConvGov[];
}

interface Pol extends PolicyRow {
  stance: Record<string, 1 | -1>;
  tokens: Set<string>;
  members: { eventId: string; unit: string; lts: string; attested: boolean }[];
  ff: number;
}

const GLOBAL_WS = '*';

/** Formed from an attested channel (a user's instruction or correction). */
const byUser = (p: { authority: string }) => p.authority === 'user' || p.authority === 'correction';

const conflicts = (a: Record<string, number>, b: Record<string, number>) =>
  Object.keys(a).some((e) => b[e] !== undefined && b[e] === -(a[e] as number));

type Instruction = { polarity: Polarity; tokens: Set<string>; stance: Record<string, number> };

/** Same instruction: equal polarity and no opposed entity ("use yarn, not pnpm" is not "use pnpm,
 * not npm"), Jaccard >= 0.5, a shared content token of >= 4 chars. */
export function sameInstruction(a: Instruction, b: Instruction): boolean {
  if (a.polarity !== b.polarity || conflicts(a.stance, b.stance)) return false;
  if (jaccard(a.tokens, b.tokens) < 0.5) return false;
  for (const t of a.tokens) if (t.length >= 4 && b.tokens.has(t)) return true;
  return false;
}

/** The command uses an entity the policy takes this stance on (1: said to use, -1: not to). */
export function takes(
  stance: Record<string, 1 | -1>,
  cmdNorm: string | null,
  sign: 1 | -1,
): boolean {
  const toks = (cmdNorm ?? '').toLowerCase().split(/\s+/);
  return Object.entries(stance).some(
    ([e, s]) => s === sign && toks.some((t) => t === e || t.startsWith(`${e}=`)),
  );
}

/** What the agent did in the next 5 calls after a policy delivery, by the entities it names. */
export function observePolicy(
  stance: Record<string, 1 | -1>,
  arr: ActionRow[],
  anchor: number,
): { compliance: Compliance; outcome: Outcome | null; attempt: ActionRow | null } {
  const has = (x: ActionRow, sign: 1 | -1) => takes(stance, x.cmdNorm, sign);
  for (const x of arr.slice(anchor + 1, anchor + 1 + COMPLIANCE_WINDOW)) {
    const ignored = has(x, -1);
    if (!ignored && !has(x, 1)) continue;
    const outcome: Outcome =
      x.censored || (x.outcome !== 'ok' && x.outcome !== 'fail')
        ? 'unknown'
        : x.outcome === 'ok'
          ? 'success'
          : 'failure';
    return { compliance: ignored ? 'ignored' : 'followed', outcome, attempt: x };
  }
  return { compliance: 'unobserved', outcome: null, attempt: null };
}

/**
 * Fold messages, teach events, policy deliveries and governance, in derivation order, into
 * policies and facts. Authority needs an attested channel; everything else stays a candidate.
 */
export function foldConversation(input: {
  messages: Message[];
  govs: ConvGov[];
  deliveries: Intervention[];
  ix: ActionIndex;
}): ConvOut {
  type Item =
    | { t: 0; lts: string; id: string; m: Message }
    | { t: 1; lts: string; id: string; v: Intervention }
    | { t: 2; lts: string; id: string; g: ConvGov };
  const items: Item[] = [
    ...input.messages.map((m): Item => ({ t: 0, lts: m.lts, id: m.eventId, m })),
    ...input.deliveries.map((v): Item => ({ t: 1, lts: v.lts, id: v.eventId, v })),
    ...input.govs.map((g): Item => ({ t: 2, lts: g.lts, id: g.eventId, g })),
  ];
  const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  items.sort((x, y) => cmp(x.lts, y.lts) || x.t - y.t || cmp(x.id, y.id));

  const pols: Pol[] = [];
  const facts: FactRow[] = [];
  const out: ConvOut = {
    policies: [],
    facts,
    relations: [],
    changes: [],
    evidence: [],
    observed: new Map(),
    unresolved: [],
  };
  const prompts = new Map<string, Message[]>(); // attested user prompts per session
  const sources = new Map<string, (Pol | FactRow)[]>(); // anchor event id -> objects

  const change = (
    id: string,
    ws: string,
    lts: string,
    action: string,
    from: string | null,
    to: string | null,
    reason: string,
    eventId: string,
  ) =>
    out.changes.push({
      objectId: id,
      cellKey: ws,
      lts,
      action,
      fromState: from,
      toState: to,
      reason,
      eventId,
    });
  const relate = (src: string, dst: string, lts: string, eventId: string) => {
    if (!out.relations.some((r) => r.src === src && r.dst === dst && r.type === 'contradicts')) {
      out.relations.push({ src, type: 'contradicts', dst, lts, eventId });
    }
  };
  const setPol = (p: Pol, to: Pol['state'], lts: string, reason: string, eventId: string) => {
    if (p.state === to) return;
    change(p.id, p.workspace, lts, 'transition', p.state, to, reason, eventId);
    p.state = to;
    p.stateSinceLts = lts;
  };
  const anchor = (id: string, x: Pol | FactRow) => {
    const list = sources.get(id) ?? [];
    if (!list.length) sources.set(id, list);
    list.push(x);
  };

  /** A newer active policy wins over older ones on the same subject. */
  const supersede = (p: Pol, lts: string, eventId: string) => {
    for (const q of pols) {
      if (q === p || (q.state !== 'active' && q.state !== 'candidate')) continue;
      if (q.workspace !== p.workspace) continue;
      const opposed = conflicts(p.stance, q.stance);
      if (opposed) relate(p.id, q.id, lts, eventId);
      if (p.state !== 'active') continue;
      if (
        opposed ||
        (p.subjectKey !== '' && p.subjectKey === q.subjectKey && p.polarity === q.polarity) ||
        (q.state === 'candidate' && !byUser(q) && byUser(p) && sameInstruction(p, q))
      ) {
        setPol(q, 'superseded', lts, `superseded by ${p.id}`, eventId);
      }
    }
  };

  const addPolicy = (
    x: Extraction & { type: 'policy' },
    src: { eventId: string; lts: string; unit: string; workspace: string | null },
    i: number,
    user: boolean,
    authority: PolicyRow['authority'],
  ): Pol => {
    const ws = x.global || src.workspace === null ? GLOBAL_WS : src.workspace;
    const tokens = new Set(contentTokens(x.body));
    const member = { eventId: src.eventId, unit: src.unit, lts: src.lts, attested: user };
    // The user's words never promote someone else's: an attested instruction near an agent-relayed
    // or backfilled candidate forms its own policy (and supersedes that candidate once active).
    const same = pols.find(
      (p) =>
        p.workspace === ws &&
        (p.state === 'active' || p.state === 'candidate') &&
        (!user || byUser(p)) &&
        sameInstruction(p, { polarity: x.polarity, tokens, stance: x.stance }),
    );
    if (same) {
      same.members.push(member);
      anchor(src.eventId, same);
      if (same.state === 'candidate') {
        const units = independent(same.members.filter((m) => m.attested));
        const why =
          user && x.strength === 'strong'
            ? 'explicit instruction'
            : units.length >= 2
              ? 'recurred in a second independent unit'
              : '';
        if (why) {
          if (same.authority !== 'user' && user)
            same.authority = x.strength === 'strong' ? 'user' : 'correction';
          setPol(same, 'active', src.lts, why, src.eventId);
          supersede(same, src.lts, src.eventId);
        }
      }
      return same;
    }
    const p: Pol = {
      id: h('p-', src.eventId, i),
      workspace: ws,
      subjectKey: x.entities.join(' '),
      polarity: x.polarity,
      text: x.text,
      level: 'context',
      at: 'session_start',
      authority,
      verification: 'unverified',
      sourceEventId: src.eventId,
      state: user && x.strength === 'strong' ? 'active' : 'candidate',
      stateSinceLts: src.lts,
      stance: x.stance,
      tokens,
      members: [member],
      ff: 0,
    };
    pols.push(p);
    anchor(src.eventId, p);
    change(p.id, ws, src.lts, 'form', null, p.state, `${x.strength} ${authority}`, src.eventId);
    supersede(p, src.lts, src.eventId);
    return p;
  };

  const setFact = (f: FactRow, to: FactRow['state'], lts: string, why: string, eventId: string) => {
    if (f.state === to) return;
    change(f.id, f.workspace, lts, 'transition', f.state, to, why, eventId);
    f.state = to;
  };
  const supersedeFacts = (f: FactRow, lts: string, eventId: string) => {
    for (const q of facts) {
      if (q === f || q.workspace !== f.workspace || q.subjectKey !== f.subjectKey) continue;
      if (q.state !== 'active' && q.state !== 'candidate') continue;
      if (f.state !== 'active') {
        relate(f.id, q.id, lts, eventId);
        continue;
      }
      q.validToLts = f.validFromLts;
      q.supersededBy = f.id;
      setFact(q, 'superseded', lts, `superseded by ${f.id}`, eventId);
    }
  };
  const addFact = (
    x: Extraction & { type: 'fact' },
    src: { eventId: string; lts: string; workspace: string | null },
    i: number,
    user: boolean,
    authority: FactRow['authority'],
  ): FactRow => {
    const ws = src.workspace ?? GLOBAL_WS;
    const same = facts.find(
      (f) =>
        f.workspace === ws &&
        f.subjectKey === x.subjectKey &&
        f.value.toLowerCase() === x.value.toLowerCase() &&
        (f.state === 'active' || f.state === 'candidate'),
    );
    if (same) {
      anchor(src.eventId, same);
      if (user && same.state === 'candidate') {
        same.authority = 'user';
        setFact(same, 'active', src.lts, 'said on an attested channel', src.eventId);
        supersedeFacts(same, src.lts, src.eventId);
      }
      return same;
    }
    const f: FactRow = {
      id: h('f-', src.eventId, i),
      kind: x.kind,
      workspace: ws,
      subjectKey: x.subjectKey,
      subjectText: x.subjectText,
      value: x.value,
      authority,
      sourceEventId: src.eventId,
      validFromLts: src.lts,
      validToLts: null,
      supersededBy: null,
      state: user ? 'active' : 'candidate',
    };
    facts.push(f);
    anchor(src.eventId, f);
    change(f.id, ws, src.lts, 'form', null, f.state, authority, src.eventId);
    supersedeFacts(f, src.lts, src.eventId);
    return f;
  };

  const message = (m: Message) => {
    const attested = m.provenance === 'user-said';
    if (attested && m.kind === 'user_message') {
      const list = prompts.get(m.sessionId) ?? [];
      if (!list.length) prompts.set(m.sessionId, list);
      list.push(m);
    }
    const relayed = m.provenance === 'agent-relayed';
    // An agent's relayed teaching is the user's only where the user said the same thing on an
    // attested channel in this session: then it is what the user said (their words, strength and
    // source event), and the relay adds nothing. Word overlap alone is not enough: "never X" is not
    // "always X", and a question is no instruction.
    const own = relayed
      ? (prompts.get(m.sessionId) ?? []).flatMap((p) => sources.get(p.eventId) ?? [])
      : [];
    const live = (y: Pol | FactRow) => y.state === 'active' || y.state === 'candidate';
    extract(m.text, { teach: m.kind === 'teach' }).forEach((x, i) => {
      if (x.type === 'fact') {
        const echo = own.find(
          (y) =>
            live(y) &&
            'value' in y &&
            y.subjectKey === x.subjectKey &&
            y.value.toLowerCase() === x.value.toLowerCase(),
        );
        if (echo) anchor(m.eventId, echo);
        else
          addFact(
            x,
            m,
            i,
            attested,
            attested ? 'user' : relayed ? 'agent-relayed' : 'user-unattested',
          );
        return;
      }
      const tokens = new Set(contentTokens(x.body));
      const echo = own.find(
        (y) =>
          live(y) &&
          'polarity' in y &&
          sameInstruction(y, { polarity: x.polarity, tokens, stance: x.stance }),
      );
      if (echo) {
        anchor(m.eventId, echo);
        return;
      }
      const authority = !attested
        ? relayed
          ? 'agent-relayed'
          : 'user-unattested'
        : x.strength === 'strong'
          ? 'user'
          : 'correction';
      addPolicy(x, m, i, attested, authority);
    });
  };

  const deliver = (v: Intervention) => {
    const p = pols.find((q) => q.id === v.objectId);
    if (!p || v.mode !== 'live') return;
    const { arr, anchor: at } = anchorOf(v, input.ix);
    const o = observePolicy(p.stance, arr, at);
    out.observed.set(v.eventId, { compliance: o.compliance, outcome: o.outcome });
    if (!o.attempt || o.outcome === 'unknown' || o.outcome === null) return;
    const dimension = `delivered_${o.compliance}_${o.outcome}`;
    const cited = o.attempt.eventId;
    // Two deliveries followed by one attempt are one observation.
    if (
      out.evidence.some(
        (e) => e.objectId === p.id && e.dimension === dimension && e.eventId === cited,
      )
    )
      return;
    out.evidence.push({
      objectId: p.id,
      cellKey: p.workspace,
      dimension,
      eventId: cited,
      unitId: o.attempt.unitId,
      runtime: o.attempt.runtime,
      lts: v.lts,
    });
    if (o.compliance === 'followed' && o.outcome === 'failure') {
      p.ff++;
      // Authority without verification: after 2 followed failures it's capped and asked (§8).
      if (p.ff >= POLICY_CAP_FAILURES && p.level !== 'explain') {
        change(
          p.id,
          p.workspace,
          v.lts,
          'level',
          p.level,
          'explain',
          `${p.ff} followed failures`,
          v.eventId,
        );
        p.level = 'explain';
      }
    }
  };

  const govern = (g: ConvGov) => {
    if (g.targetKind === 'lesson') {
      if (g.kind === 'correct' && g.lessonId !== null && g.text) {
        const x = correction(g.text);
        const src = { eventId: g.eventId, lts: g.lts, unit: g.unit, workspace: g.workspace };
        const p =
          x.type === 'fact' ? addFact(x, src, 0, true, 'user') : addPolicy(x, src, 0, true, 'user');
        relate(p.id, g.lessonId, g.lts, g.eventId);
      }
      return;
    }
    const targets = (sources.get(g.anchorEventId) ?? []).filter((x) =>
      g.targetKind === 'fact' ? 'value' in x : 'polarity' in x,
    );
    if (!targets.length) {
      out.unresolved.push(g);
      return;
    }
    for (const x of targets) {
      if ('polarity' in x) {
        if (g.kind === 'approve') {
          x.verification = 'confirmed';
          x.ff = 0;
          if (x.level !== 'context') {
            change(
              x.id,
              x.workspace,
              g.lts,
              'level',
              x.level,
              'context',
              'twice approve',
              g.eventId,
            );
            x.level = 'context';
          }
          if (x.state === 'candidate') {
            x.authority = 'user';
            setPol(x, 'active', g.lts, 'twice approve', g.eventId);
            supersede(x, g.lts, g.eventId);
          }
        } else if (g.kind === 'off' || g.kind === 'forget') {
          setPol(x, 'retired', g.lts, `twice ${g.kind}`, g.eventId);
        } else {
          if (g.text) {
            const c = correction(g.text);
            const src = { eventId: g.eventId, lts: g.lts, unit: g.unit, workspace: x.workspace };
            const y =
              c.type === 'fact'
                ? addFact(c, src, 0, true, 'user')
                : addPolicy(c, src, 0, true, 'user');
            relate(y.id, x.id, g.lts, g.eventId);
          }
          if (x.state !== 'retired') setPol(x, 'degraded', g.lts, 'twice correct', g.eventId);
        }
      } else if (g.kind === 'approve') {
        if (x.state === 'candidate') {
          x.authority = 'user';
          setFact(x, 'active', g.lts, 'twice approve', g.eventId);
          supersedeFacts(x, g.lts, g.eventId);
        }
      } else if (g.kind === 'off' || g.kind === 'forget') {
        setFact(x, 'retired', g.lts, `twice ${g.kind}`, g.eventId);
      } else {
        let y: Pol | FactRow | null = null;
        if (g.text) {
          const c = correction(g.text);
          const src = { eventId: g.eventId, lts: g.lts, unit: g.unit, workspace: x.workspace };
          y =
            c.type === 'fact'
              ? addFact(c, src, 0, true, 'user')
              : addPolicy(c, src, 0, true, 'user');
          relate(y.id, x.id, g.lts, g.eventId);
        }
        if (x.state === 'active' || x.state === 'candidate') {
          x.validToLts = g.lts;
          x.supersededBy = y?.id ?? null;
          setFact(x, 'superseded', g.lts, 'twice correct', g.eventId);
        }
      }
    }
  };

  for (const it of items) {
    if (it.t === 0) message(it.m);
    else if (it.t === 1) deliver(it.v);
    else govern(it.g);
  }
  out.policies = pols.map(({ stance, tokens, members, ff, ...row }) => row);
  return out;
}

/** The text of a `twice correct`: whatever it extracts to, else the whole text as an instruction. */
function correction(text: string): Extraction & ({ type: 'policy' } | { type: 'fact' }) {
  const x = extract(text, { teach: true })[0];
  if (x) return x;
  const body = text.trim().slice(0, MAX_TEXT);
  return {
    type: 'policy',
    strength: 'strong',
    polarity: DONT.test(body) ? 'dont' : 'do',
    text: body,
    body,
    entities: entities(body),
    stance: Object.fromEntries(entities(body).map((e) => [e, DONT.test(body) ? -1 : 1])),
    global: false,
  };
}
