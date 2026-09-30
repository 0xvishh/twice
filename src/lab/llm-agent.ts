// The LLM-agent tier's model (docs/BENCHMARK.md "Benchmark v2"): Claude Haiku through the Claude
// Code CLI (`claude -p`, no tools, no session persistence; no API key needed), as
// scripts/mem0-local.py drives it. Every reply is taped under a hash of the model, system prompt
// and situation, so a replay is deterministic, free and offline, and a recording resumes by simply
// running again. The CLI has no temperature setting: one recording is one sample of the model.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LlmPolicy } from './sim.ts';

export const LLM_MODEL = 'haiku';

/** One `claude -p` call; rate and concurrency limits are waited out, as mem0-local does. */
export function claudeCli(model = LLM_MODEL): LlmPolicy {
  const cwd = mkdtempSync(join(tmpdir(), 'twice-llm-')); // no project settings or CLAUDE.md
  const once = (system: string, user: string) =>
    new Promise<string>((resolve, reject) => {
      const p = spawn(
        'claude',
        ['-p', '--no-session-persistence', '--tools', '', '--model', model].concat([
          '--output-format',
          'json',
          '--system-prompt',
          system,
        ]),
        { cwd, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let out = '';
      p.stdout.on('data', (b) => {
        out += b;
      });
      p.on('error', reject);
      p.on('close', () => {
        try {
          const r = JSON.parse(out) as { is_error?: boolean; result?: string };
          if (r.is_error || typeof r.result !== 'string') reject(new Error(out.slice(0, 300)));
          else resolve(r.result);
        } catch {
          reject(new Error(`claude -p: ${out.slice(0, 300)}`));
        }
      });
      p.stdin.end(user);
    });
  return {
    async choose(system, user) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await once(system, user);
        } catch (e) {
          if (attempt >= 7) throw e;
          await new Promise((r) => setTimeout(r, Math.min(120_000, 5000 * 2 ** attempt)));
        }
      }
    },
  };
}

interface TapeEntry {
  key: string;
  reply: string;
}

/** Replies keyed by the situation: `record` asks `live` for what the tape lacks and appends it;
 * `replay` answers from the tape and throws on a situation it never saw. */
export function tapedLlm(file: string, mode: 'record' | 'replay', live?: LlmPolicy): LlmPolicy {
  const tape = new Map<string, string>();
  if (existsSync(file)) {
    for (const l of readFileSync(file, 'utf8').split('\n')) {
      if (!l) continue;
      const e = JSON.parse(l) as TapeEntry;
      tape.set(e.key, e.reply);
    }
  } else if (mode === 'replay') throw new Error(`no LLM tape at ${file}: record it with --live`);
  mkdirSync(dirname(file), { recursive: true });
  return {
    async choose(system, user) {
      const key = createHash('sha256')
        .update(JSON.stringify([LLM_MODEL, system, user]))
        .digest('hex');
      const hit = tape.get(key);
      if (hit !== undefined) return hit;
      if (mode === 'replay' || !live) throw new Error(`LLM tape ${file}: no reply for ${key}`);
      const reply = await live.choose(system, user);
      tape.set(key, reply);
      appendFileSync(file, `${JSON.stringify({ key, reply } satisfies TapeEntry)}\n`);
      return reply;
    },
  };
}
