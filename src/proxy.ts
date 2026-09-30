// `twice proxy -- <mcp server command>`: Twice in the MCP call path. A stdio pass-through between an
// MCP client and a server (newline-delimited JSON-RPC 2.0) that gates every `tools/call` through the
// live adapter (src/adapters/live.ts), so the agent's calls and their results are observed, not
// relayed. One client connection is one session.
//
// - A deny is answered to the client as the tool's result, `isError: true`, with the [twice:<id>]
//   text; the server never sees the call.
// - A failing result gets decide()'s post-failure hint appended as one more text block.
// - The session-start brief is added to the initialize result's `instructions`.
// - No user authority: the proxy never sees the user, so nothing it relays is a user message.
// - Rewrite is deferred (the hook's rewrite is Read-only anyway).
// Fail open: a line the proxy can't handle, or any error, passes through unchanged.

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  type LearnedProbe,
  type LiveOptions,
  type LiveSession,
  openLive,
  toolName,
} from './adapters/live.ts';
import { callFeatures } from './features.ts';
import type { DeclaredProbe, ProbeResult } from './intervene/index.ts';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A check the user declared for this server (`$TWICE_HOME/probes.json`, by server name): before
 * a call to `when` that a lesson here would deny or speak about, the proxy asks the server's
 * read-only `call` (or GETs the allowlisted `get` URL) and reads `present` (a regex) in the answer.
 * `{arg}` in the args or URL is the gated call's argument. Never taken from error text. */
export interface ProxyProbe {
  when: string;
  cause?: string;
  detail?: string;
  call?: { tool: string; args?: Record<string, unknown> };
  get?: string;
  present: string;
}

export interface ProxyOptions extends Omit<LiveOptions, 'runtime' | 'declared'> {
  /** The server's name in tool keys (`mcp__<name>__<tool>`); default: its serverInfo.name. */
  name?: string;
  /** The session id; default: one per client process (proxies it spawns share it), else random. */
  sessionId?: string;
  probes?: ProxyProbe[];
  /** A probes file ({"<server>": [ProxyProbe, …]}), read once the server's name is known. */
  probesFile?: string;
}

/** A declared check gets this long; past it the answer is unknown (nothing is denied). */
const PROBE_MS = 1000;
/** How long a call sent before the server's initialize answer waits for it. */
const INIT_WAIT_MS = 5000;
/** Proxies a client spawns within this window of each other share a session. */
const SESSION_WINDOW_MS = 10_000;
/** A check may only read: its tool's name says so (the MCP spec's readOnlyHint is not required). */
const READ_ONLY =
  /(?:^|[_.-])(?:get|list|read|query|search|status|describe|find|check|health|show|view)(?:$|[_.-])/i;

/** `{arg}` placeholders filled from the gated call's arguments (a lone placeholder keeps its type). */
export function fill(v: unknown, args: Json, encode = false): unknown {
  if (typeof v === 'string') {
    const lone = /^\{(\w+)\}$/.exec(v);
    if (lone && !encode) return args[lone[1] ?? ''];
    return v.replace(/\{(\w+)\}/g, (_, k: string) => {
      const x = String(args[k] ?? '');
      return encode ? encodeURIComponent(x) : x;
    });
  }
  if (Array.isArray(v)) return v.map((x) => fill(x, args, encode));
  if (isObj(v))
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, args, encode)]));
  return v;
}

/** The declarations for `server` in a probes file ({"<server>": [ProxyProbe, …]}); none if absent
 * or malformed, and a check that could write (its tool doesn't read by name, a non-http URL) is
 * dropped. */
export function loadProbes(file: string, server: string): ProxyProbe[] {
  try {
    const all: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const list = isObj(all) && Array.isArray(all[server]) ? all[server] : [];
    return list.filter(
      (p): p is ProxyProbe =>
        isObj(p) &&
        typeof p.when === 'string' &&
        typeof p.present === 'string' &&
        ((isObj(p.call) && typeof p.call.tool === 'string' && READ_ONLY.test(p.call.tool)) ||
          (typeof p.get === 'string' && /^https?:\/\//.test(p.get))),
    );
  } catch {
    return [];
  }
}

/** One id per client process and start-up on Linux (its pid and start time, and the 10 s window
 * this proxy started in), so the proxies a client spawns for its servers at start-up are one
 * session: a fix on one server for a failure on another is one incident. A proxy started later
 * (a restart, the next conversation of a long-lived client) is a session of its own. Elsewhere,
 * one per connection. */
export function clientSession(now = Date.now()): string {
  try {
    const stat = readFileSync(`/proc/${process.ppid}/stat`, 'utf8');
    const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const window = Math.floor((now - process.uptime() * 1000) / SESSION_WINDOW_MS);
    if (start) {
      const key = `${process.ppid}:${start}:${window}`;
      return `mcp-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
    }
  } catch {
    // no /proc
  }
  return `mcp-${randomUUID()}`;
}

/** The text of a tool result (its text blocks) or of a JSON-RPC error. */
function textOf(m: Json): { ok: boolean; text: string } {
  if (isObj(m.error)) return { ok: false, text: String(m.error.message ?? 'error') };
  const r = isObj(m.result) ? m.result : {};
  const blocks = Array.isArray(r.content) ? r.content : [];
  const text = blocks
    .filter((b): b is Json => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => String(b.text))
    .join('\n');
  return { ok: r.isError !== true, text };
}

/**
 * The proxy between one client (`clientIn` → `clientOut`) and one server (`serverIn` →
 * `serverOut`). Resolves when the client's input ends and the server's output has drained.
 */
export async function proxy(
  clientIn: Readable,
  clientOut: Writable,
  serverIn: Writable,
  serverOut: Readable,
  o: ProxyOptions,
): Promise<void> {
  let live: ReturnType<typeof openLive> | undefined;
  let session: LiveSession | undefined;
  let name = o.name ?? '';
  let probes: (ProxyProbe & { id: string })[] = [];
  let tried = false;
  /** The session, once the server's name is known (initialize), or at the first call. */
  const ensure = (): LiveSession | undefined => {
    if (tried) return session;
    tried = true;
    const server = name || 'server';
    probes = [...(o.probes ?? []), ...(o.probesFile ? loadProbes(o.probesFile, server) : [])].map(
      (p, i) => ({ ...p, id: `probe${i}` }),
    );
    const declared: DeclaredProbe[] = probes.map((p) => ({
      id: p.id,
      when: callFeatures(toolName(server, p.when), {}).actionKey ?? '',
      ...(p.cause ? { cause: p.cause } : {}),
      ...(p.detail ? { detail: p.detail } : {}),
      how: p.call ? `${server}/${p.call.tool}` : `GET ${p.get}`,
    }));
    const { probes: _, probesFile: _f, ...rest } = o;
    try {
      live = openLive({ ...rest, runtime: 'mcp', agent: `mcp@${server}`, declared });
      session = live.session(o.sessionId ?? `mcp-${randomUUID()}`);
    } catch {
      // no ledger: a plain pass-through
    }
    return session;
  };
  /** request id (JSON) -> what it was: initialize, or a gated call. */
  const pending = new Map<string, { kind: 'init' } | { kind: 'call'; id: string }>();
  /** Settles when the server answered initialize (its name keys the tools), or gave up. */
  let named: Promise<void> | undefined;
  let nameKnown = () => {};
  /** The proxy's own read-only calls to the server (declared checks), by their request id. */
  const asked = new Map<string, (text: string | undefined) => void>();
  let asks = 0;
  const toClient = (line: string) => clientOut.write(`${line}\n`);
  const toServer = (line: string) => serverIn.write(`${line}\n`);

  /** A declared check's answer for this call's arguments; a failure or a timeout is unknown. */
  const check = async (
    p: Pick<ProxyProbe, 'call' | 'get' | 'present'>,
    args: Json,
  ): Promise<ProbeResult> => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((done) => {
      timer = setTimeout(() => done(undefined), PROBE_MS);
    });
    try {
      let text: string | undefined;
      if (p.call) {
        const id = `twice-probe-${++asks}`;
        const answer = new Promise<string | undefined>((done) =>
          asked.set(JSON.stringify(id), done),
        );
        toServer(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name: p.call.tool, arguments: fill(p.call.args ?? {}, args) },
          }),
        );
        text = await Promise.race([answer, timeout]);
      } else if (p.get) {
        const url = String(fill(p.get, args, true));
        const r = await Promise.race([
          fetch(url, { signal: AbortSignal.timeout(PROBE_MS) }),
          timeout,
        ]);
        text = r?.ok ? await r.text() : undefined;
      }
      if (text === undefined) return undefined;
      return new RegExp(p.present).test(text) ? 'present' : 'absent';
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  const fromClient = async (line: string): Promise<void> => {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      return void toServer(line);
    }
    try {
      if (!isObj(m) || !('id' in m) || m.id === null) return void toServer(line);
      const key = JSON.stringify(m.id);
      if (m.method === 'initialize') {
        pending.set(key, { kind: 'init' });
        named = new Promise<void>((done) => {
          nameKnown = done;
          setTimeout(done, INIT_WAIT_MS).unref();
        });
      }
      // A call sent before the server answered initialize (clients should wait; not all do) waits
      // for it: the server's name keys the call's lesson.
      if (m.method === 'tools/call' && named && !name) await named;
      const s = m.method === 'tools/call' ? ensure() : undefined;
      if (s && isObj(m.params) && typeof m.params.name === 'string') {
        const args = isObj(m.params.arguments) ? m.params.arguments : {};
        const tool = toolName(name || 'server', m.params.name);
        const answers: Record<string, ProbeResult> = {};
        for (const d of s.probesFor(tool, args)) {
          // a check Twice learned (only with learnChecks) carries its call: a read-only tool of
          // this server, by name, as a declared one must be
          const learned = 'call' in d && READ_ONLY.test((d as LearnedProbe).call.tool);
          const p =
            probes.find((x) => x.id === d.id) ??
            (learned ? { ...(d as LearnedProbe), id: d.id } : undefined);
          if (p) answers[d.id] = await check(p, args);
        }
        const g = s.gate(tool, args, answers);
        if (g.deny) {
          return void toClient(
            JSON.stringify({
              jsonrpc: '2.0',
              id: m.id,
              result: { content: [{ type: 'text', text: g.deny }], isError: true },
            }),
          );
        }
        pending.set(key, { kind: 'call', id: g.id });
      }
    } catch {
      // fail open
    }
    toServer(line);
  };

  const fromServer = (line: string): void => {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      return void toClient(line);
    }
    try {
      if (!isObj(m) || !('id' in m) || 'method' in m) return void toClient(line);
      const key = JSON.stringify(m.id);
      // the answer to one of the proxy's own checks: never the client's
      const mine = asked.get(key);
      if (mine) {
        asked.delete(key);
        const t = textOf(m);
        return void mine(t.ok ? t.text : undefined);
      }
      const p = pending.get(key);
      if (!p) return void toClient(line);
      pending.delete(key);
      if (p.kind === 'init') {
        const r = isObj(m.result) ? m.result : undefined;
        if (!r) return void toClient(line);
        const info = isObj(r.serverInfo) ? r.serverInfo : {};
        if (!name && typeof info.name === 'string') name = info.name;
        nameKnown();
        const s = ensure();
        // this server's lessons only: another server's proxy carries its own
        const brief = s ? s.start(toolName(name || 'server', 'x').slice(0, -1)) : [];
        if (!brief.length) return void toClient(line);
        const own =
          typeof r.instructions === 'string' && r.instructions ? `${r.instructions}\n\n` : '';
        return void toClient(
          JSON.stringify({ ...m, result: { ...r, instructions: `${own}${brief.join('\n')}` } }),
        );
      }
      const hint = session?.result(p.id, textOf(m)) ?? [];
      if (!hint.length) return void toClient(line);
      const text = hint.join('\n');
      if (isObj(m.error)) {
        const e = m.error;
        return void toClient(
          JSON.stringify({ ...m, error: { ...e, message: `${String(e.message ?? '')}\n${text}` } }),
        );
      }
      const r = isObj(m.result) ? m.result : {};
      const content = Array.isArray(r.content) ? r.content : [];
      toClient(
        JSON.stringify({
          ...m,
          result: { ...r, content: [...content, { type: 'text', text }] },
        }),
      );
    } catch {
      toClient(line);
    }
  };

  const drained = new Promise<void>((done) => {
    createInterface({ input: serverOut, crlfDelay: Number.POSITIVE_INFINITY })
      .on('line', fromServer)
      .on('close', done);
  });
  const client = createInterface({ input: clientIn, crlfDelay: Number.POSITIVE_INFINITY });
  // A server that exits ends the connection: stop reading the client.
  void drained.then(() => client.close());
  // in order: a call waiting on a declared check holds the ones after it
  let queue = Promise.resolve();
  for await (const line of client) queue = queue.then(() => fromClient(line));
  await queue;
  serverIn.end();
  await drained;
  try {
    session?.end();
    live?.close();
  } catch {
    // fail open
  }
}

/** `twice proxy -- <command> [args…]`: spawn the server and proxy this process's stdio to it. */
export async function runProxy(argv: string[], o: ProxyOptions): Promise<number> {
  const [command, ...args] = argv;
  if (!command)
    throw new Error('usage: twice proxy [--workspace <ns>] [--name <server>] -- <command> [args…]');
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise<number>((done) => {
    child.on('exit', (code, signal) => done(code ?? (signal ? 1 : 0)));
    child.on('error', () => done(127));
  });
  // A server that exits early ends its stdout: the client's pending input is dropped.
  child.stdin.on('error', () => undefined);
  await proxy(process.stdin, process.stdout, child.stdin, child.stdout, o);
  return exited;
}
