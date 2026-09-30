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
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { type LiveOptions, type LiveSession, openLive, toolName } from './adapters/live.ts';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface ProxyOptions extends Omit<LiveOptions, 'runtime'> {
  /** The server's name in tool keys (`mcp__<name>__<tool>`); default: its serverInfo.name. */
  name?: string;
  /** The session id; default a random one per connection. */
  sessionId?: string;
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
  try {
    live = openLive({ ...o, runtime: 'mcp', agent: `mcp@${o.name ?? 'server'}` });
    session = live.session(o.sessionId ?? `mcp-${randomUUID()}`);
  } catch {
    // no ledger: a plain pass-through
  }
  let name = o.name ?? '';
  /** request id (JSON) -> what it was: initialize, or a gated call. */
  const pending = new Map<string, { kind: 'init' } | { kind: 'call'; id: string }>();
  const toClient = (line: string) => clientOut.write(`${line}\n`);
  const toServer = (line: string) => serverIn.write(`${line}\n`);

  const fromClient = (line: string): void => {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      return void toServer(line);
    }
    try {
      if (!session || !isObj(m) || !('id' in m) || m.id === null) return void toServer(line);
      const key = JSON.stringify(m.id);
      if (m.method === 'initialize') pending.set(key, { kind: 'init' });
      if (m.method === 'tools/call' && isObj(m.params) && typeof m.params.name === 'string') {
        const args = isObj(m.params.arguments) ? m.params.arguments : {};
        const g = session.gate(toolName(name || 'server', m.params.name), args);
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
      if (!session || !isObj(m) || !('id' in m) || 'method' in m) return void toClient(line);
      const key = JSON.stringify(m.id);
      const p = pending.get(key);
      if (!p) return void toClient(line);
      pending.delete(key);
      if (p.kind === 'init') {
        const r = isObj(m.result) ? m.result : undefined;
        if (!r) return void toClient(line);
        const info = isObj(r.serverInfo) ? r.serverInfo : {};
        if (!name && typeof info.name === 'string') name = info.name;
        const brief = session.start();
        if (!brief.length) return void toClient(line);
        const own =
          typeof r.instructions === 'string' && r.instructions ? `${r.instructions}\n\n` : '';
        return void toClient(
          JSON.stringify({ ...m, result: { ...r, instructions: `${own}${brief.join('\n')}` } }),
        );
      }
      const hint = session.result(p.id, textOf(m));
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
  for await (const line of client) fromClient(line);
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
