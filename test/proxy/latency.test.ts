// Proxy latency: what Twice adds to a tools/call round trip, measured against the same server
// spawned directly. The proxy is one long-lived process with the ledger open; every call runs the
// live gate (decide() PreToolUse) and the observed result (decide() PostToolUse). Budget
// (docs/ARCHITECTURE.md): p95 overhead <= 30 ms per call once a lesson in the workspace names the
// tool. The assert is generous (shared CPUs); the diagnostic carries the real numbers.

import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { openLive, toolName } from '../../src/adapters/live.ts';
import { ACTIVE } from './crm-server.ts';

const CLI = join(import.meta.dirname, '..', '..', 'src', 'cli.ts');
const SERVER = join(import.meta.dirname, 'crm-server.ts');
const RUNS = 60;
const BUDGET_MS = 30;
const SLACK = 3;

/** Send each request once the previous answer is back; the per-call round trips in ms. */
async function roundTrips(child: ChildProcessWithoutNullStreams): Promise<number[]> {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (m: object) => {
    const t = performance.now();
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
    await lines.next();
    return performance.now() - t;
  };
  await ask({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  const out: number[] = [];
  for (let i = 1; i <= RUNS; i++) {
    const name = i % 2 ? 'refund' : 'revoke_license';
    out.push(
      await ask({ id: i, method: 'tools/call', params: { name, arguments: { account_id: 'a' } } }),
    );
  }
  child.stdin.end();
  return out;
}

const p = (xs: number[], q: number) =>
  [...xs].sort((a, b) => a - b)[Math.floor(q * (xs.length - 1))] ?? 0;

test('proxy latency: p95 overhead per tools/call', async () => {
  const home = mkdtempSync(join(tmpdir(), 'twice-proxy-lat-'));
  // a lesson about refund in this workspace, so every call takes decide()'s full path
  let t = Date.UTC(2026, 8, 1);
  const live = openLive({
    workspace: 'support',
    runtime: 'mcp',
    ledgerPath: join(home, 'twice.db'),
    now: () => {
      t += 60_000;
      return new Date(t).toISOString();
    },
  });
  const s = live.session('seed');
  s.result(s.gate(toolName('crm', 'refund'), {}).id, { ok: false, text: ACTIVE });
  s.result(s.gate(toolName('crm', 'revoke_license'), {}).id, { ok: true, text: 'ok' });
  s.result(s.gate(toolName('crm', 'refund'), {}).id, { ok: true, text: 'ok' });
  s.end();
  live.close();

  const env = { ...process.env, TWICE_HOME: home };
  const direct = await roundTrips(spawn(process.execPath, [SERVER, 'unlicensed'], { env }));
  const proxied = await roundTrips(
    spawn(
      process.execPath,
      [CLI, 'proxy', '--workspace', 'support', '--', process.execPath, SERVER, 'unlicensed'],
      {
        env,
      },
    ),
  );
  const over = proxied.map((x, i) => x - (direct[i] ?? 0));
  const d = {
    direct: [p(direct, 0.5), p(direct, 0.95)],
    proxied: [p(proxied, 0.5), p(proxied, 0.95)],
    overhead: [p(over, 0.5), p(over, 0.95)],
  };
  console.log(`# proxy latency ms (p50, p95): ${JSON.stringify(d)}`);
  assert.ok(p(proxied, 0.95) - p(direct, 0.95) <= BUDGET_MS * SLACK, JSON.stringify(d));
});
