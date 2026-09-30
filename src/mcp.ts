// `twice mcp`: a minimal MCP server over stdio (JSON-RPC 2.0, one message per line) giving agents
// on-demand experience for the server's cwd workspace. Agents are not the user: what they teach is
// agent-relayed (a candidate, LEARNING_MODEL §8), what they report never promotes, and governance
// (forget, correct) is refused here, since it is accepted only from the CLI on a TTY (THREAT_MODEL).
// Every result starts with a [twice:…] marker, so ingest censors it from evidence like any hook
// output. stdout carries protocol messages only.

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { workspaceOf } from './adapters/claude-code.ts';
import { formedBy, teachEvent } from './commands/govern.ts';
import { deriveIncremental } from './knowledge/index.ts';
import { activePoliciesAndFacts, LEARN_SCHEMA, type LessonView, why } from './learn/index.ts';
import { type Ledger, openLedger } from './ledger/index.ts';
import { renderWhy } from './render.ts';
import { contentTokens, stem } from './text.ts';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SAFE_ID = /^[\w.-]{1,128}$/;
const RECALL_CHARS = 600;
const LINE_CHARS = 300;
const MARK = '[twice:mcp]';

const id = { type: 'string', description: 'a lesson, policy or fact id (l-…, p-…, f-…)' };
const TOOLS = [
  {
    name: 'recall',
    description:
      'What Twice knows for this workspace that matches a task: active user instructions, current facts and lessons (failures and the fixes that cleared them; unverified ones say so). Smallest useful set.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'the task or error, in a few words' },
        limit: { type: 'integer', minimum: 1, maximum: 10, description: 'default 3' },
      },
      required: ['query'],
    },
  },
  {
    name: 'teach',
    description:
      "Relay something the user asked you to remember. It is recorded as agent-relayed: a candidate only, unless it matches what the user said in this session. Don't use it for your own conclusions.",
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: "the user's instruction or fact, in their words" },
        kind: { type: 'string', enum: ['fact', 'preference', 'rule'] },
        global: { type: 'boolean', description: 'applies in every workspace' },
      },
      required: ['text'],
    },
  },
  {
    name: 'why',
    description: 'The evidence behind a lesson, policy or fact: every number and its events.',
    inputSchema: { type: 'object', properties: { id }, required: ['id'] },
  },
  {
    name: 'forget',
    description:
      'Refused over MCP: only the user can forget, with `twice forget <id>` in a terminal.',
    inputSchema: { type: 'object', properties: { id }, required: ['id'] },
  },
  {
    name: 'correct',
    description:
      'Refused over MCP: only the user can correct, with `twice correct <id> "<text>"` in a terminal.',
    inputSchema: {
      type: 'object',
      properties: { id, text: { type: 'string' } },
      required: ['id', 'text'],
    },
  },
  {
    name: 'report_outcome',
    description:
      'Report whether something Twice told you helped. Recorded as agent-relayed evidence; it never changes a state or level (only observed outcomes do).',
    inputSchema: {
      type: 'object',
      properties: { id, helped: { type: 'boolean' } },
      required: ['id', 'helped'],
    },
  },
];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);
const termsOf = (s: string) => new Set(contentTokens(s).map(stem));

class BadParams extends Error {}
const text = (t: string, isError = false) => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError: true } : {}),
});

export interface ServerOptions {
  cwd: string;
  /** Default: $TWICE_HOME/twice.db. */
  ledgerPath?: string;
  version: string;
  /** Wall clock (the CLI's); tests pass a fixed one. */
  now?: () => string;
}

/** Serve MCP over newline-delimited JSON-RPC until the input ends. */
export async function serve(input: Readable, output: Writable, o: ServerOptions): Promise<void> {
  let ledger: Ledger | undefined;
  const db = () => {
    ledger ??= openLedger(o.ledgerPath);
    return ledger;
  };
  const send = (m: Json) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  try {
    for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
      if (!line.trim()) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ id: null, error: { code: -32700, message: 'parse error' } });
        continue;
      }
      // ponytail: no JSON-RPC batches (2025-06-18 dropped them); an array is an invalid request.
      if (!isObj(msg) || typeof msg.method !== 'string') {
        const response = isObj(msg) && ('result' in msg || 'error' in msg);
        const rid = isObj(msg) ? (msg.id ?? null) : null;
        if (!response) send({ id: rid, error: { code: -32600, message: 'invalid request' } });
        continue;
      }
      const reply = 'id' in msg && msg.id !== null;
      try {
        const result = handle(msg.method, isObj(msg.params) ? msg.params : {}, o, db);
        if (reply) {
          if (result === undefined) {
            send({ id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } });
          } else send({ id: msg.id, result });
        }
      } catch (e) {
        if (reply) {
          const bad = e instanceof BadParams;
          send({
            id: msg.id,
            error: { code: bad ? -32602 : -32603, message: bad ? e.message : 'internal error' },
          });
        }
      }
    }
  } finally {
    ledger?.close();
  }
}

function handle(method: string, p: Json, o: ServerOptions, db: () => Ledger): Json | undefined {
  switch (method) {
    case 'initialize': {
      const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : '';
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'twice', version: o.version },
        instructions:
          'Twice remembers what failed in this workspace and what fixed it. Call recall before an unfamiliar task or after an error; teach only what the user asked you to remember.',
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call':
      return call(String(p.name), isObj(p.arguments) ? p.arguments : {}, o, db);
    default:
      // Notifications (notifications/initialized, cancelled, …) need no answer.
      return method.startsWith('notifications/') ? {} : undefined;
  }
}

function call(name: string, a: Json, o: ServerOptions, ledger: () => Ledger): Json {
  const now = o.now?.() ?? new Date().toISOString();
  const ws = workspaceOf(o.cwd);
  const str = (k: string, max = 2000) => {
    const v = a[k];
    if (typeof v !== 'string' || !v.trim() || v.length > max) {
      throw new BadParams(`${k}: a non-empty string of at most ${max} characters`);
    }
    return v;
  };
  const objectId = () => {
    const v = str('id', 128);
    if (!SAFE_ID.test(v)) throw new BadParams('id: letters, digits, . _ - only');
    return v;
  };
  switch (name) {
    case 'recall':
      return text(recall(ledger(), ws, str('query'), a.limit));
    case 'teach': {
      const l = ledger();
      // The server can't see its session id; it borrows the workspace's latest attested prompt,
      // which only lets a relay be recognized as the user's own words (adding nothing to them).
      const s = l.db
        .prepare(
          `SELECT session_id FROM events WHERE channel = 'hook-user-prompt' AND workspace = ?
           ORDER BY lts DESC LIMIT 1`,
        )
        .get(ws);
      const kind =
        a.kind === 'fact' || a.kind === 'preference' || a.kind === 'rule' ? a.kind : null;
      const e = teachEvent(str('text'), {
        channel: 'mcp',
        runtime: 'mcp',
        sessionId: typeof s?.session_id === 'string' ? s.session_id : 'mcp',
        now,
        ...(a.global === true ? {} : { workspace: ws }),
        ...(kind ? { payload: { as: kind } } : {}),
      });
      l.append([e], { now });
      deriveIncremental(l);
      const formed = formedBy(l.db, e.id);
      return text(
        [
          `${MARK} Recorded as agent-relayed teaching (${e.id}): a candidate only. It counts as the user's only where they said the same thing themselves in this session (LEARNING_MODEL §8); the user can adopt it with \`twice approve <id>\` or say it with \`twice teach\`.`,
          ...(formed.length
            ? formed.map((x) => `${x.kind} ${x.id}: ${x.state} — ${x.text}`)
            : ['Nothing new formed: it restates what is known, or holds no instruction or fact.']),
        ].join('\n'),
      );
    }
    case 'why': {
      const oid = objectId();
      const w = why(ledger().db, oid, now);
      if (w.kind === 'unknown')
        return text(`${MARK} no lesson, policy or fact with id ${oid}`, true);
      return text(`[twice:${oid}] ${renderWhy(w)}`);
    }
    case 'forget':
    case 'correct':
      return text(
        `${MARK} Refused: ${name} is governance, accepted only from the CLI on a TTY (THREAT_MODEL). Ask the user to run \`twice ${name} ${typeof a.id === 'string' && SAFE_ID.test(a.id) ? a.id : '<id>'}${name === 'correct' ? ' "<text>"' : ''}\` in their terminal.`,
        true,
      );
    case 'report_outcome': {
      const oid = objectId();
      if (typeof a.helped !== 'boolean') throw new BadParams('helped: a boolean');
      const l = ledger();
      if (why(l.db, oid, now).kind === 'unknown') {
        return text(`${MARK} no lesson, policy or fact with id ${oid}`, true);
      }
      // ponytail: a text-less agent-relayed teach event, which the fold skips: kept for audit,
      // never evidence. A dedicated event kind if anything should ever read it.
      const e = teachEvent('', {
        channel: 'mcp',
        runtime: 'mcp',
        sessionId: 'mcp',
        now,
        workspace: ws,
        payload: { report: { objectId: oid, helped: a.helped } },
      });
      l.append([e], { now });
      return text(
        `${MARK} Noted (${e.id}). Reports are agent-relayed: they never change a state, a level or a score; Twice promotes only on observed outcomes.`,
      );
    }
    default:
      throw new BadParams(`no tool ${name}`);
  }
}

/** Active user instructions, current facts and safe lessons of this workspace that share words
 * with the query (>= 2, or all of a one-word query, or a policy's subject), smallest useful set. */
function recall(ledger: Ledger, ws: string, query: string, limit: unknown): string {
  const { db } = ledger;
  db.exec(LEARN_SCHEMA);
  const max = Number.isInteger(limit) ? Math.min(Math.max(Number(limit), 1), 10) : 3;
  const { policies, facts } = activePoliciesAndFacts(db, ws);
  // `key`: words any one of which is enough (a policy's subject: `npm install` finds "use pnpm,
  // not npm").
  const items: { id: string; line: string; match: string; key?: string }[] = [];
  for (const p of policies) {
    if (p.level !== 'context') continue;
    items.push({ id: p.id, line: `Your instruction: ${p.text}`, match: p.text, key: p.subjectKey });
  }
  for (const f of facts) {
    const t = `${f.subjectText}: ${f.value}`;
    items.push({ id: f.id, line: `Fact: ${t}`, match: t });
  }
  // Any runtime of this workspace; not yet verified ones labelled so, as the post-failure hint
  // does; never unsafe (never delivered), never retired or degraded.
  for (const r of db
    .prepare(
      `SELECT l.id, l.text, max(c.state IN ('verified', 'active')) AS firm FROM lessons l
       JOIN lesson_cells c ON c.lesson_id = l.id
       WHERE c.workspace = ? AND l.safety != 'unsafe'
         AND c.state IN ('tentative', 'candidate', 'shadow', 'verified', 'active')
       GROUP BY l.id ORDER BY l.id`,
    )
    .all(ws) as (Pick<LessonView, 'id' | 'text'> & { firm: number })[]) {
    const head = r.firm ? 'Known issue' : 'Known issue (not yet verified)';
    items.push({ id: r.id, line: `${head}: ${r.text}`, match: r.text });
  }
  const q = termsOf(query);
  const floor = Math.min(2, q.size);
  let used = 0;
  const out: string[] = [];
  const ranked = items
    .map((it) => ({ it, m: [...termsOf(it.match)].filter((t) => q.has(t)).length }))
    .filter(
      (x) => floor > 0 && (x.m >= floor || [...termsOf(x.it.key ?? '')].some((t) => q.has(t))),
    )
    .sort(
      (x, y) => y.m - x.m || x.it.line.length - y.it.line.length || (x.it.id < y.it.id ? -1 : 1),
    );
  for (const { it } of ranked) {
    const line = clip(`[twice:${it.id}] ${it.line}`, LINE_CHARS);
    if (out.length >= max || used + line.length + 1 > RECALL_CHARS) continue;
    out.push(line);
    used += line.length + 1;
  }
  return out.length
    ? `${out.join('\n')}\n(the why tool shows the evidence behind an id)`
    : `${MARK} Nothing Twice knows here matches that.`;
}
