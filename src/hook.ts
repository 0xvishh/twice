// The Claude Code hook (docs/ARCHITECTURE.md "Hooks"): hook JSON on stdin, decide() on the ledger,
// hook output JSON on stdout, decide()'s intervention (and attested prompt) events appended to the
// ledger. At Stop the session's own transcript tail goes through the real adapter into the ledger,
// and a detached process derives it: learning happens there. The Learning Lab's Twice arm (src/lab/arms.ts) is this same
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
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  type HookRuntime,
  NATIVE_EVENTS,
  sessionLogOf,
  tailOf,
  toCanonical,
  toNative,
} from './adapters/hooks.ts';
import type { Ledger } from './ledger/index.ts';

/** The events the installer registers for Claude Code. */
export const HOOK_EVENTS = NATIVE_EVENTS['claude-code'];

/** A hook never waits long for a lock another session holds: it fails open instead. */
const BUSY_MS = 250;
/** The detached derivation waits longer: nothing waits on it. */
const DERIVE_BUSY_MS = 10_000;
/** Self-timeout for reading stdin (Claude Code's own timeout is 5 s). */
const STDIN_MS = 1500;
/** A tool call still waiting for its result holds the Stop cursor back at most this far. */
const HOLD_BYTES = 1 << 20;
/** Most of one transcript tail read per Stop; the rest waits for the next Stop. ponytail: sized
 * for the Stop budget (~4k tool calls); a long backlog, e.g. the first Stop after install in a
 * big resumed session, catches up over several Stops. */
const TAIL_BYTES = 4 << 20;
/** A whole Codex, Gemini CLI or Muse Code session log read at Stop, at most. */
const LOG_BYTES = 32 << 20;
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
  opts: {
    now?: string;
    ledgerPath?: string;
    projects?: string;
    detach?: boolean;
    /** Whose hook this is (default claude-code): the other agents speak their own JSON. */
    runtime?: HookRuntime;
  } = {},
): Promise<string> {
  let ledger: Ledger | undefined;
  const rt = opts.runtime ?? 'claude-code';
  try {
    const parsed: unknown = JSON.parse(stdin);
    if (!isObj(parsed)) return '';
    const input =
      rt === 'claude-code' ? { hook_event_name: event, ...parsed } : toCanonical(rt, event, parsed);
    if (!input) return '';
    const name = String(input.hook_event_name);
    // defaultLedgerPath(), without loading the ledger module on the fast path
    const path =
      opts.ledgerPath ?? join(process.env.TWICE_HOME ?? join(homedir(), '.twice'), 'twice.db');
    if (rt === 'cursor' && name.startsWith('PostToolUse'))
      spoolCursor(dirname(path), parsed, input);
    // Only a prompt (attested user text) or a finished turn (the transcript) brings anything to
    // store; with no ledger yet, nothing has been learned, so every other event is a no-op.
    if (name !== 'Stop' && name !== 'UserPromptSubmit' && !existsSync(path)) return '';
    if (name === 'PreToolUse' && !mayMatter(readSnapshot(dirname(path)), input)) return '';
    const { openLedger } = await import('./ledger/index.ts');
    const now = opts.now ?? new Date().toISOString();
    if (name === 'Stop') {
      const projects =
        opts.projects ??
        join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
      const log = String(input.transcript_path ?? '');
      const file =
        rt === 'claude-code'
          ? transcriptOf(projects, log, input.session_id)
          : sessionLogOf(rt, log, input.session_id);
      // Locked past BUSY_MS (another session's derivation is writing), opening the db or writing
      // the tail: the detached process below, which may wait for the lock, ingests the tail
      // instead. Otherwise a session's last Stop would lose its last turn for good (no later Stop
      // comes to catch up).
      let later = false;
      try {
        ledger = openLedger(path, BUSY_MS);
        if (file) await ingestLog(ledger, rt, file, now, String(input.session_id), dirname(path));
      } catch (e) {
        if (!opts.detach || !/locked|busy/i.test(String((e as Error).message))) throw e;
        later = true;
      }
      // Deriving is O(session) for L1 and O(ledger) for the fold: past a few thousand calls or
      // ~50k events it outgrows the Stop budget. The installed hook hands it to a detached process
      // and returns; in process (tests, the lab's flow) it runs inline.
      if (opts.detach) {
        const { spawn } = await import('node:child_process');
        const tail = later && file ? [log, String(input.session_id), rt] : [];
        spawn(
          process.execPath,
          [...process.execArgv, process.argv[1] ?? '', 'derive', path, ...tail],
          { detached: true, stdio: 'ignore' },
        ).unref();
      } else if (ledger) await deriveNow(ledger, path);
      return '';
    }
    ledger = openLedger(path, BUSY_MS);
    const { decide } = await import('./intervene/index.ts');
    const { output, events } = decide(ledger.db, input, { now, runtime: rt });
    try {
      if (events.length) ledger.append(events, { now });
    } catch {
      // Locked past BUSY_MS (another session's Stop) or refused: the decision stands, its record
      // is lost (fail open). ponytail: a lost delivery is missing from `twice report`; spool it to
      // a side file for the next Stop if that undercount shows. A prompt is the exception: "noted"
      // would be a promise the lost attested event can't keep, so it says nothing.
      if (name === 'UserPromptSubmit') return '';
    }
    const native = toNative(rt, event, output);
    return native ? JSON.stringify(native) : '';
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

/** Claude Code's own transcript for this session, resolved, or undefined: Stop's input is not
 * trusted (an agent can run the hook by hand), so only `<projects>/<dir>/<session_id>.jsonl` is
 * read. A file anywhere else (an agent's forged, backdated sessions) is never ingested. */
export function transcriptOf(projects: string, path: string, sid: unknown): string | undefined {
  try {
    const file = realpathSync(path);
    return typeof sid === 'string' &&
      basename(file) === `${sid}.jsonl` &&
      file.startsWith(realpathSync(projects) + sep)
      ? file
      : undefined;
  } catch {
    return undefined;
  }
}

/** The main transcript and its subagents' (`<session>/subagents/*.jsonl`, regular files under the
 * same projects dir only). */
export async function ingestSession(
  ledger: Ledger,
  transcript: string,
  now: string,
): Promise<number> {
  if (!transcript.endsWith('.jsonl')) return 0;
  const sub = join(dirname(transcript), basename(transcript, '.jsonl'), 'subagents');
  const root = dirname(transcript) + sep;
  let files = [transcript];
  try {
    files = files.concat(
      readdirSync(sub, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith('.jsonl'))
        .map((d) => d.name)
        .sort()
        .map((f) => join(sub, f))
        .filter((f) => realpathSync(f).startsWith(root)),
    );
  } catch {
    // no subagents
  }
  let n = 0;
  for (const f of files) n += await ingestTail(ledger, f, now);
  return n;
}

/** A session's log through its runtime's adapter: Claude Code by tail (a cursor per file, its
 * subagents too); a Codex rollout, a Gemini CLI or a Muse Code session whole; Hermes' and
 * OpenClaw's rows of the session from their SQLite stores (its meta line keys the rest;
 * canonical ids dedupe what an earlier Stop stored). ponytail: whole-file re-reads, up to
 * LOG_BYTES; a cursor with the meta line kept once long sessions make Stop slow. */
export async function ingestLog(
  ledger: Ledger,
  rt: HookRuntime,
  file: string,
  now: string,
  sid = '',
  home = '',
): Promise<number> {
  if (rt === 'claude-code') return ingestSession(ledger, file, now);
  if (rt === 'hermes') {
    const { parseHermesDb } = await import('./adapters/hermes.ts');
    return ledger.append(parseHermesDb(file, sid).events, { now });
  }
  if (rt === 'cursor') {
    const { parseCursorSession } = await import('./adapters/cursor.ts');
    const text = tailOf(file, LOG_BYTES);
    const spool = tailOf(join(home, 'cursor', `${sid}.jsonl`), LOG_BYTES);
    const at = statSync(file).mtimeMs;
    return ledger.append(parseCursorSession(file, text, spool, at).events, { now });
  }
  if (rt === 'openclaw') {
    const { parseOpenclawDb } = await import('./adapters/openclaw.ts');
    return ledger.append(parseOpenclawDb(file, sid).events, { now });
  }
  const text = tailOf(file, LOG_BYTES);
  if (!text || Buffer.byteLength(text) >= LOG_BYTES) return 0;
  const { events } =
    rt === 'codex'
      ? (await import('./adapters/codex.ts')).parseRollout(file, text, new Set())
      : rt === 'muse'
        ? (await import('./adapters/muse.ts')).parseMuseSession(file, text)
        : (await import('./adapters/gemini.ts')).parseGeminiSession(file, text);
  return ledger.append(events, { now });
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
    // Non-blocking and regular files only: opening a FIFO planted there would hang the hook.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) return 0;
    const size = st.size;
    if (size < start) start = 0; // rewritten
    buf = Buffer.alloc(Math.min(size - start, TAIL_BYTES));
    buf = buf.subarray(0, readSync(fd, buf, 0, buf.length, start));
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let end = buf.lastIndexOf(0x0a) + 1;
  // One line longer than a whole tail (a huge tool result): skip past it rather than stall on it
  // forever; its rest parses as a bad line and is dropped.
  if (!end && buf.length === TAIL_BYTES) end = buf.length;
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

/** Derive whatever changed, then the PreToolUse snapshot. */
export async function deriveNow(ledger: Ledger, path: string): Promise<void> {
  const { deriveIncremental } = await import('./knowledge/index.ts');
  deriveIncremental(ledger);
  writeSnapshot(ledger.db, dirname(path));
}

/** The runtime a hook command names after its event (`hook PreToolUse codex`); default Claude Code. */
/** A Cursor post-tool hook's outcome, kept for its conversation's transcript (which has no
 * results) until the turn's end: one line per call, joined to the calls the transcript has. */
function spoolCursor(home: string, native: Json, input: Json): void {
  try {
    const sid = String(input.session_id ?? '');
    if (!/^[\w.-]{1,128}$/.test(sid)) return;
    const dir = join(home, 'cursor');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const failed = input.hook_event_name === 'PostToolUseFailure';
    const line = {
      id: native.tool_use_id,
      tool: native.tool_name,
      input: native.tool_input,
      isError: failed,
      text: String((failed ? input.error : input.tool_response) ?? ''),
      cwd: input.cwd,
    };
    appendFileSync(join(dir, `${sid}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // fail open: the outcome is lost, the call still runs
  }
}

const runtimeOf = (s: string | undefined): HookRuntime =>
  s === 'codex' ||
  s === 'gemini' ||
  s === 'muse' ||
  s === 'hermes' ||
  s === 'openclaw' ||
  s === 'cursor'
    ? s
    : 'claude-code';

export async function main(argv: string[]): Promise<void> {
  // Nothing reaches stderr: Claude Code would show it, and a hook must never get in the way.
  process.stderr.write = () => true;
  const quit = () => process.exit(0);
  process.on('uncaughtException', quit).on('unhandledRejection', quit);
  if (argv[0] === 'derive') {
    // The detached derivation after a Stop: no one waits on it, so it may wait for the lock.
    // ponytail: Stops of busy parallel sessions each start one; the later ones find little left.
    const { openLedger } = await import('./ledger/index.ts');
    const ledger = openLedger(argv[1] ?? '', DERIVE_BUSY_MS);
    // A Stop that found the db locked left its tail here. Checked again: anyone can run this.
    const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
    const rt = runtimeOf(argv[4]);
    const file = !argv[2]
      ? undefined
      : rt === 'claude-code'
        ? transcriptOf(projects, argv[2], argv[3])
        : sessionLogOf(rt, argv[2], argv[3]);
    await (file
      ? ingestLog(ledger, rt, file, new Date().toISOString(), argv[3], dirname(argv[1] ?? ''))
      : Promise.resolve(0)
    )
      .then(() => deriveNow(ledger, argv[1] ?? ''))
      .finally(() => ledger.close());
    return quit();
  }
  const out = await runHook(argv[1] ?? '', await readStdin(STDIN_MS), {
    detach: true,
    runtime: runtimeOf(argv[2]),
  });
  if (out) process.stdout.write(out, quit);
  else quit();
}

const self = process.argv[1] ?? '';
if (/[/\\]hook\.(?:mjs|js|ts)$/.test(self) && /^(?:hook|derive)$/.test(process.argv[2] ?? '')) {
  main(process.argv.slice(2)).catch(() => process.exit(0));
}
