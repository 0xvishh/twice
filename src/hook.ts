// The Claude Code hook (docs/ARCHITECTURE.md "Hooks"): hook JSON on stdin, decide() on the ledger,
// hook output JSON on stdout, decide()'s intervention (and attested prompt) events appended to the
// ledger. At Stop the session's transcript tail goes through the real adapter into the ledger and
// is derived: learning happens here. The Learning Lab's Twice arm (src/lab/arms.ts) is this same
// flow with a simulated clock.
//
// Fail open, always: exit 0, nothing on stderr, no output on any error, a self-timeout.
//
// PreToolUse fast path: most tool calls have no lesson in their workspace, so they are answered
// from $TWICE_HOME/hook-index.json (written atomically after each derivation at Stop) without
// loading the pipeline or opening SQLite: process start plus a JSON read. Measured
// (test/hook/latency.test.ts), the full path (node:crypto, the modules, SQLite, decide) costs
// ~100 ms at p50 and misses the 120 ms p95 budget, so only calls a lesson could be about take it.

import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Ledger } from './ledger/index.ts';

/** The events the installer registers. */
export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
] as const;

/** A hook never waits long for a lock another session holds: it fails open instead. */
const BUSY_MS = 250;
/** Self-timeout for reading stdin (Claude Code's own timeout is 5 s). */
const STDIN_MS = 1500;
/** A tool call still waiting for its result holds the Stop cursor back at most this far. */
const HOLD_BYTES = 1 << 20;
/** Most of one transcript tail read per Stop; the rest waits for the next Stop. */
const TAIL_BYTES = 64 << 20;
export const SNAPSHOT = 'hook-index.json';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * One hook call: the stdin text in, the stdout text out ('' for no output). Never rejects. `now`
 * is the clock (tests pin it); `ledgerPath` defaults to $TWICE_HOME/twice.db.
 */
export async function runHook(
  event: string,
  stdin: string,
  opts: { now?: string; ledgerPath?: string } = {},
): Promise<string> {
  let ledger: Ledger | undefined;
  try {
    const parsed: unknown = JSON.parse(stdin);
    if (!isObj(parsed)) return '';
    const input: Json = { hook_event_name: event, ...parsed };
    const name = String(input.hook_event_name);
    // defaultLedgerPath(), without loading the ledger module on the fast path
    const path =
      opts.ledgerPath ?? join(process.env.TWICE_HOME ?? join(homedir(), '.twice'), 'twice.db');
    // Only a prompt (attested user text) or a finished turn (the transcript) brings anything to
    // store; with no ledger yet, nothing has been learned, so every other event is a no-op.
    if (name !== 'Stop' && name !== 'UserPromptSubmit' && !existsSync(path)) return '';
    if (name === 'PreToolUse' && !mayMatter(readSnapshot(dirname(path)), input)) return '';
    const { openLedger } = await import('./ledger/index.ts');
    const now = opts.now ?? new Date().toISOString();
    ledger = openLedger(path);
    ledger.db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    if (name === 'Stop') {
      const { deriveIncremental } = await import('./knowledge/index.ts');
      await ingestSession(ledger, String(input.transcript_path ?? ''), now);
      deriveIncremental(ledger);
      writeSnapshot(ledger.db, dirname(path));
      return '';
    }
    const { decide } = await import('./intervene/index.ts');
    const { output, events } = decide(ledger.db, input, { now });
    try {
      if (events.length) ledger.append(events, { now });
    } catch {
      // locked or refused: the decision stands, its record is lost (fail open)
    }
    return output ? JSON.stringify(output) : '';
  } catch {
    return '';
  } finally {
    try {
      ledger?.close();
    } catch {
      // fail open
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The PreToolUse snapshot: per workspace, what a lesson there could be about. A superset: a match
// only means decide() runs. A miss is certain, since every PreToolUse decision (escalation after a
// hint, validate, steer, rewrite) needs a lesson cell in this workspace for this action key.

export interface Snapshot {
  /** workspace -> tool names (`Read`, `mcp__crm__refund`) and shell programs (`pnpm`). */
  workspaces: Record<string, { tools: string[]; programs: string[] }>;
}

/** Every lesson cell's (workspace, action key), any state or runtime; written atomically.
 * ponytail: written at Stop only; after `twice ingest` or `rebuild` a new lesson waits for the
 * next Stop to act before the call (it still hints after a failure). */
export function writeSnapshot(db: DatabaseSync, home: string): void {
  const snap: Snapshot = { workspaces: {} };
  const rows = db
    .prepare(
      `SELECT DISTINCT c.workspace AS ws, l.action_key AS k FROM lesson_cells c
       JOIN lessons l ON l.id = c.lesson_id ORDER BY 1, 2`,
    )
    .all();
  for (const r of rows) {
    const k = String(r.k);
    snap.workspaces[String(r.ws)] ??= { tools: [], programs: [] };
    const e = snap.workspaces[String(r.ws)] as { tools: string[]; programs: string[] };
    const mcp = /^mcp:([^/]+)\/(.+)$/.exec(k);
    if (k.startsWith('shell:')) e.programs.push(k.slice(6).split(' ')[0] ?? '');
    else e.tools.push(mcp ? `mcp__${mcp[1]}__${mcp[2]}` : k.slice(k.indexOf(':') + 1));
  }
  const file = join(home, SNAPSHOT);
  writeFileSync(`${file}.tmp`, JSON.stringify(snap), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

function readSnapshot(home: string): Snapshot | undefined {
  try {
    const s: unknown = JSON.parse(readFileSync(join(home, SNAPSHOT), 'utf8'));
    return isObj(s) && isObj(s.workspaces) ? (s as unknown as Snapshot) : undefined;
  } catch {
    return undefined;
  }
}

/** Could a lesson apply to this call? No snapshot (never derived, unreadable): assume so. The
 * workspace is cwd's git toplevel (cwd or an ancestor), and a shell lesson's program is the
 * basename of the command's program, so it appears in the raw command text. */
export function mayMatter(snap: Snapshot | undefined, input: Json): boolean {
  if (!snap) return true;
  const cwd = String(input.cwd ?? '');
  const tool = String(input.tool_name ?? '');
  const cmd = isObj(input.tool_input) ? input.tool_input.command : undefined;
  return Object.entries(snap.workspaces).some(
    ([ws, e]) =>
      isObj(e) &&
      (cwd === ws || cwd.startsWith(ws.endsWith('/') ? ws : `${ws}/`)) &&
      ((Array.isArray(e.tools) && e.tools.includes(tool)) ||
        (typeof cmd === 'string' &&
          Array.isArray(e.programs) &&
          e.programs.some((p) => typeof p === 'string' && p !== '' && cmd.includes(p)))),
  );
}

// ---------------------------------------------------------------------------------------------
// Stop: incremental ingest from a byte-offset cursor per transcript file.

const CURSORS = `CREATE TABLE IF NOT EXISTS hook_cursors(file TEXT PRIMARY KEY, offset INTEGER NOT NULL)`;

/** The main transcript and its subagents' (`<session>/subagents/*.jsonl`). */
export async function ingestSession(
  ledger: Ledger,
  transcript: string,
  now: string,
): Promise<number> {
  if (!transcript.endsWith('.jsonl')) return 0;
  const sub = join(dirname(transcript), basename(transcript, '.jsonl'), 'subagents');
  let files = [transcript];
  try {
    files = files.concat(
      readdirSync(sub)
        .filter((f) => f.endsWith('.jsonl'))
        .sort()
        .map((f) => join(sub, f)),
    );
  } catch {
    // no subagents
  }
  let n = 0;
  for (const f of files) n += await ingestTail(ledger, f, now);
  return n;
}

/**
 * Appends the complete lines past this file's cursor and moves the cursor. A partial last line (the
 * session is still writing) waits for the next Stop. A tool call whose result isn't written yet
 * holds the cursor at its line, so the result is parsed next time with its call's features: the
 * incremental ledger equals one full ingest. Re-read lines dedupe by canonical id.
 */
export async function ingestTail(ledger: Ledger, file: string, now: string): Promise<number> {
  const { parseTranscript } = await import('./adapters/claude-code.ts');
  const { db } = ledger;
  db.exec(CURSORS);
  let start = Number(
    db.prepare('SELECT offset FROM hook_cursors WHERE file = ?').get(file)?.offset ?? 0,
  );
  let fd: number | undefined;
  let buf: Buffer;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (size < start) start = 0; // rewritten
    buf = Buffer.alloc(Math.min(size - start, TAIL_BYTES));
    buf = buf.subarray(0, readSync(fd, buf, 0, buf.length, start));
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const end = buf.lastIndexOf(0x0a) + 1;
  if (!end) return 0;
  const text = buf.toString('utf8', 0, end);
  const { events } = parseTranscript(file, text, new Set());
  const answered = new Set(events.flatMap((e) => (e.kind === 'tool_result' ? [e.refCallId] : [])));
  let next = start + end;
  for (const e of events) {
    if (e.kind !== 'tool_call' || answered.has(e.id)) continue;
    const at = text.indexOf(`"id":"${e.id.slice(e.id.lastIndexOf(':call:') + 6)}"`);
    if (at < 0) continue;
    const line = start + Buffer.byteLength(text.slice(0, text.lastIndexOf('\n', at) + 1));
    if (start + end - line <= HOLD_BYTES) next = Math.min(next, line);
  }
  const added = ledger.append(events, { now });
  db.prepare(
    'INSERT INTO hook_cursors (file, offset) VALUES (?, ?) ON CONFLICT(file) DO UPDATE SET offset = excluded.offset',
  ).run(file, next);
  return added;
}

// ---------------------------------------------------------------------------------------------
// Process entry: `node dist/hook.mjs hook <Event>` (the command `twice install` writes).

async function readStdin(ms: number): Promise<string> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => done(''), ms);
    process.stdin
      .on('data', (c: Buffer) => chunks.push(c))
      .on('end', () => {
        clearTimeout(timer);
        done(Buffer.concat(chunks).toString('utf8'));
      })
      .on('error', () => done(''));
  });
}

export async function main(argv: string[]): Promise<void> {
  // Nothing reaches stderr: Claude Code would show it, and a hook must never get in the way.
  process.stderr.write = () => true;
  const quit = () => process.exit(0);
  process.on('uncaughtException', quit).on('unhandledRejection', quit);
  const out = await runHook(argv[1] ?? '', await readStdin(STDIN_MS));
  if (out) process.stdout.write(out, quit);
  else quit();
}

const self = process.argv[1] ?? '';
if (/[/\\]hook\.(?:mjs|js|ts)$/.test(self) && process.argv[2] === 'hook') {
  main(process.argv.slice(2)).catch(() => process.exit(0));
}
