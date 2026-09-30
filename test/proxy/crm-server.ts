// A synthetic MCP server for the proxy tests: a CRM whose refund fails while the account's license
// is active (revoke_license first). Newline-delimited JSON-RPC on stdio, or in process via serveCrm.

import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export const ACTIVE =
  'HTTP 409 Conflict: account has an active license; revoke it before refunding';

export async function serveCrm(input: Readable, output: Writable, licensed = true): Promise<void> {
  let active = licensed;
  const send = (m: object) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  for await (const line of createInterface({ input })) {
    const m = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
    if (m.id === undefined) continue;
    if (m.method === 'initialize') {
      send({
        id: m.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'crm', version: '1.0.0' },
          instructions: 'CRM tools for support.',
        },
      });
    } else if (m.method === 'tools/list') {
      send({ id: m.id, result: { tools: [{ name: 'refund' }, { name: 'revoke_license' }] } });
    } else if (m.method === 'tools/call') {
      const name = m.params?.name;
      const text = (t: string, isError = false) =>
        send({
          id: m.id,
          result: { content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) },
        });
      if (name === 'get_license') {
        text(active ? '{"license":"active"}' : '{"license":"none"}');
      } else if (name === 'revoke_license') {
        active = false;
        text('license revoked');
      } else if (name === 'refund') {
        if (active) text(ACTIVE, true);
        else text('refund issued');
      } else send({ id: m.id, error: { code: -32602, message: `no tool ${String(name)}` } });
    } else send({ id: m.id, error: { code: -32601, message: 'no method' } });
  }
}

if (process.argv[1]?.endsWith('crm-server.ts')) {
  await serveCrm(process.stdin, process.stdout, process.argv[2] !== 'unlicensed');
}
