// The Twice arm for worlds whose agents reach tools through MCP or a host app (docs/BENCHMARK.md
// "Worlds"): the simulator's hook events drive the real call-path code, never the transcript.
// - proxy: `proxy()` itself (src/proxy.ts), one per MCP server, speaking JSON-RPC over streams
//   with a stub server that answers each forwarded tools/call with the world's result. One client
//   connection is one session: the brief comes back in initialize's instructions, a deny as the
//   tool's isError result, a hint appended to a failing result. No user channel: prompts are
//   not seen (the proxy tier has no prompt-level context).
// - sdk: `openTwice()` (src/sdk.ts): context() at session start, user() for the user's turns
//   (attested: the host app knows its own user), guard() around every tool call.
// Learning comes only from what these observe (live events), derived when the session ends.

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fill, proxy } from '../proxy.ts';
import { openTwice, type TwiceSession } from '../sdk.ts';
import type { Arm, ArmContext, HookEvent, HookInput, HookOutput, WorldPort } from './arms.ts';
import type { Agent } from './world.ts';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const context = (event: HookEvent, lines: string[]): HookOutput | undefined =>
  lines.length
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: lines.join('\n') } }
    : undefined;
const deny = (reason: string): HookOutput => ({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: reason,
  },
});
const MCP = /^mcp__(.+?)__(.+)$/;
const resultText = (input: HookInput, event: HookEvent): string => {
  if (event === 'PostToolUseFailure') return String(input.error ?? '');
  const r = input.tool_response;
  return isObj(r) ? String(r.stdout ?? '') : String(r ?? '');
};

/** A fresh ledger for this arm and seed (a kept dir must not carry the last run into this one). */
function freshLedger(dir: string): string {
  const path = join(dir, 'twice.db');
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  return path;
}

// ---------------------------------------------------------------------------------------------
// proxy

/** One client connection through proxy() to one server. */
interface Conn {
  send(m: Json): void;
  /** The next message to the client with this id, or forwarded to the server with this id. */
  next(id: number): Promise<{ from: 'client' | 'server'; m: Json }>;
  reply(id: number, result: Json): void;
  close(): Promise<void>;
}

function connect(server: string, o: Parameters<typeof proxy>[4], world?: WorldPort): Conn {
  const [cin, cout, sin, sout] = [0, 1, 2, 3].map(() => new PassThrough()) as PassThrough[] &
    [PassThrough, PassThrough, PassThrough, PassThrough];
  const waiting = new Map<number, (x: { from: 'client' | 'server'; m: Json }) => void>();
  const early = new Map<number, { from: 'client' | 'server'; m: Json }>();
  const deliver = (from: 'client' | 'server', line: string) => {
    const m: unknown = JSON.parse(line);
    // the proxy's own read-only check: the stub server answers it from the world's state
    if (from === 'server' && isObj(m) && typeof m.id === 'string' && m.method === 'tools/call') {
      const p = isObj(m.params) ? m.params : {};
      const input = isObj(p.arguments) ? p.arguments : {};
      const text = world?.call?.({ tool: `mcp__${server}__${String(p.name)}`, input }) ?? '';
      sout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } })}\n`,
      );
      return;
    }
    if (!isObj(m) || typeof m.id !== 'number') return;
    // the stub server answers initialize itself
    if (from === 'server' && m.method === 'initialize') {
      sout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: server, version: '1.0.0' } } })}\n`,
      );
      return;
    }
    const w = waiting.get(m.id);
    if (w) {
      waiting.delete(m.id);
      w({ from, m });
    } else early.set(m.id, { from, m });
  };
  createInterface({ input: cout }).on('line', (l) => deliver('client', l));
  createInterface({ input: sin }).on('line', (l) => deliver('server', l));
  sin.on('end', () => sout.end());
  const done = proxy(cin, cout, sin, sout, { ...o, name: server });
  return {
    send: (m) => cin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`),
    next: (id) =>
      new Promise((resolve) => {
        const e = early.get(id);
        if (e) {
          early.delete(id);
          resolve(e);
        } else waiting.set(id, resolve);
      }),
    reply: (id, result) => sout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`),
    close: async () => {
      cin.end();
      await done;
    },
  };
}

export function twiceProxyArm(ctx: ArmContext, opt: { learnChecks?: boolean } = {}): Arm {
  const ledgerPath = freshLedger(ctx.dir);
  // the servers the world's agents call: one proxy (one client connection) each per session
  const w = ctx.def;
  const calls = w
    ? [
        ...w.tasks.flatMap((t) => [
          t.action(w.agents[0] as Agent, 0, w.details(0, 0), 0),
          ...t.probes,
        ]),
        ...w.conditions.flatMap((c) => c.fixes.flatMap((f) => f.make({ tool: '', input: {} }, ''))),
      ]
    : [];
  const servers = [...new Set(calls.flatMap((c) => MCP.exec(c.tool)?.[1] ?? []))].sort();
  let conns = new Map<string, Conn>();
  let seq = 0;
  const open = new Map<string, { conn: Conn; id: number }>();
  /** Connect to `server` for session `sid`: the initialize handshake; the brief it returns. */
  const start = async (sid: string, cwd: string, server: string): Promise<string[]> => {
    // one client process: its proxies share the session (src/proxy.ts clientSession)
    const c = connect(
      server,
      {
        workspace: cwd,
        ledgerPath,
        sessionId: sid,
        now: () => ctx.clock.now,
        probe: (p) => ctx.world?.probe?.(p),
        probes: w?.probes?.[server] ?? [],
        ...(opt.learnChecks ? { learnChecks: true } : {}),
      },
      ctx.world,
    );
    conns.set(server, c);
    const id = ++seq;
    c.send({
      id,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {} },
    });
    const { m } = await c.next(id);
    const text = isObj(m.result) ? String(m.result.instructions ?? '') : '';
    return text ? text.split('\n') : [];
  };
  return {
    name: 'twice',
    async hook(event, input) {
      const sid = String(input.session_id ?? '');
      if (event === 'SessionStart') {
        conns = new Map();
        const lines: string[] = [];
        for (const s of servers) lines.push(...(await start(sid, String(input.cwd ?? ''), s)));
        return context(event, lines);
      }
      if (event === 'PreToolUse') {
        const t = MCP.exec(String(input.tool_name ?? ''));
        if (!t) return undefined;
        // a server first used mid-session connects then (its brief comes with the result)
        if (!conns.has(t[1] ?? '')) await start(sid, String(input.cwd ?? ''), t[1] ?? '');
        const conn = conns.get(t[1] ?? '');
        if (!conn) return undefined;
        const id = ++seq;
        conn.send({
          id,
          method: 'tools/call',
          params: { name: t[2], arguments: input.tool_input },
        });
        const { from, m } = await conn.next(id);
        if (from === 'client') {
          const r = isObj(m.result) ? m.result : {};
          const blocks = Array.isArray(r.content) ? r.content : [];
          return deny(blocks.map((b) => (isObj(b) ? String(b.text ?? '') : '')).join('\n'));
        }
        open.set(String(input.tool_use_id), { conn, id });
        return undefined;
      }
      if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
        const p = open.get(String(input.tool_use_id));
        if (!p) return undefined;
        open.delete(String(input.tool_use_id));
        const text = resultText(input, event);
        p.conn.reply(p.id, {
          content: [{ type: 'text', text }],
          ...(event === 'PostToolUseFailure' ? { isError: true } : {}),
        });
        const { m } = await p.conn.next(p.id);
        const r = isObj(m.result) ? m.result : {};
        const blocks = Array.isArray(r.content) ? r.content.slice(1) : [];
        return context(
          event,
          blocks.map((b) => (isObj(b) ? String(b.text ?? '') : '')).filter(Boolean),
        );
      }
      if (event === 'Stop') {
        for (const c of conns.values()) await c.close();
        conns = new Map();
      }
      return undefined;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// sdk

export function twiceSdkArm(ctx: ArmContext): Arm {
  const ledgerPath = freshLedger(ctx.dir);
  const byWorkspace = new Map<string, ReturnType<typeof openTwice>>();
  let s: TwiceSession | undefined;
  /** tool_use_id -> the guarded call waiting for the world's result */
  const open = new Map<
    string,
    { settle: (r: { ok: boolean; text: string }) => void; done: Promise<string[]> }
  >();
  return {
    name: 'twice',
    async close() {
      for (const t of byWorkspace.values()) t.close();
    },
    async hook(event, input) {
      const ws = String(input.cwd ?? '');
      let twice = byWorkspace.get(ws);
      if (!twice) {
        twice = openTwice({
          workspace: ws,
          ledgerPath,
          now: () => ctx.clock.now,
          probe: (p) => ctx.world?.probe?.(p),
          // the same declarations, as the host app's own checks
          probes: Object.entries(ctx.def?.probes ?? {}).flatMap(([server, list]) =>
            list.flatMap((d) =>
              d.call
                ? [
                    {
                      when: `${server}/${d.when}`,
                      ...(d.cause ? { cause: d.cause } : {}),
                      ...(d.detail ? { detail: d.detail } : {}),
                      name: `${server}/${d.call.tool}`,
                      check: (args: Record<string, unknown>) => {
                        const tool = `mcp__${server}__${d.call?.tool}`;
                        const input = fill(d.call?.args ?? {}, args) as Record<string, unknown>;
                        const text = ctx.world?.call?.({ tool, input });
                        return text === undefined ? undefined : new RegExp(d.present).test(text);
                      },
                    },
                  ]
                : [],
            ),
          ),
        });
        byWorkspace.set(ws, twice);
      }
      if (event === 'SessionStart') {
        s = twice.session(String(input.session_id));
        return context(event, s.context());
      }
      if (!s) return undefined;
      if (event === 'UserPromptSubmit')
        return context(event, s.user(String(input.prompt ?? ''), { attested: true }));
      if (event === 'PreToolUse') {
        const t = MCP.exec(String(input.tool_name ?? ''));
        if (!t) return undefined;
        let settle: (r: { ok: boolean; text: string }) => void = () => undefined;
        const result = new Promise<{ ok: boolean; text: string }>((r) => {
          settle = r;
        });
        let ran!: () => void;
        const called = new Promise<'ran'>((r) => {
          ran = () => r('ran');
        });
        const guarded = s.guard(`${t[1]}/${t[2]}`, async () => {
          ran();
          const r = await result;
          if (!r.ok) throw new Error(r.text);
          return r.text;
        });
        const call = guarded(isObj(input.tool_input) ? input.tool_input : {});
        const outcome = await Promise.race([
          called,
          call.then(
            () => 'ran' as const,
            (e: Error) => (e.name === 'TwiceDenied' ? e.message : 'ran'),
          ),
        ]);
        if (outcome !== 'ran') return deny(outcome);
        const done = call.then(
          () => [],
          (e: Error & { twice?: string[] }) => e.twice ?? [],
        );
        open.set(String(input.tool_use_id), { settle, done });
        return undefined;
      }
      if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
        const p = open.get(String(input.tool_use_id));
        if (!p) return undefined;
        open.delete(String(input.tool_use_id));
        p.settle({ ok: event === 'PostToolUse', text: resultText(input, event) });
        return context(event, await p.done);
      }
      if (event === 'Stop') {
        s.end();
        s = undefined;
      }
      return undefined;
    },
  };
}
