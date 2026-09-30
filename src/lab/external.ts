// Real memory systems as bench arms (docs/BENCHMARK.md "Real memory systems"): mem0 and
// Supermemory over their REST APIs, called with fetch (no SDKs, no runtime dependencies). They see
// what `memoryArm` sees: hook JSON in, at most five "Relevant memories" lines out, the session
// transcript at Stop. Their extraction is an LLM, so a live run is recorded to a tape and every
// later run replays it: the lab stays deterministic and runs without keys or network.
//
// Endpoints, checked against the published SDKs (mem0ai 3.3.1, supermemory 4.25.4):
//
// | system      | auth                   | add                         | search                    | session start                 | cleanup                           |
// |-------------|------------------------|-----------------------------|---------------------------|-------------------------------|-----------------------------------|
// | mem0        | `Token <key>`          | POST /v3/memories/add/      | POST /v3/memories/search/ | POST /v3/memories/ (list)     | DELETE /v1/memories/?user_id=     |
// | Supermemory | `Bearer <key>`         | POST /v3/documents          | POST /v4/search           | POST /v4/profile              | DELETE /v3/documents/bulk         |
//
// Both process an add asynchronously. The arm waits at Stop until it is processed, so the next
// session can retrieve it, as it can in `memoryArm` (generous: a real session may start sooner).
// Supermemory's document is `done` before its memories are extracted (`dreamingStatus`); the arm
// asks for instant extraction and waits for it too.
// mem0's event status endpoint (GET /v1/event/<id>/) isn't in its SDK; when the add response has
// no event id, or the endpoint fails, the arm waits a fixed MEM0_SETTLE_MS (mem0 docs: 2-3 s).

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  type Arm,
  type ArmContext,
  type ArmFactory,
  type HookEvent,
  type HookInput,
  type HookOutput,
  injector,
  sessionMessages,
  situationalQuery,
} from './arms.ts';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: unknown;
  /** Keep only these top-level fields of the response (status polls: the tape stays small). */
  keep?: string[];
}

/** An HTTP client and a clock to wait on: live, taped or fake. */
export interface Http {
  send(req: HttpRequest): Promise<unknown>;
  sleep(ms: number): Promise<void>;
}

/** `-situ`: the same system, also retrieved at the moments Twice speaks (arms.ts
 * `situationalQuery`): by the pending call before it runs, by the error after a failure. */
export const EXTERNAL_ARMS = [
  'mem0',
  'mem0-local',
  'supermemory',
  'mem0-local-situ',
  'supermemory-situ',
] as const;
export type ExternalArm = (typeof EXTERNAL_ARMS)[number];

type Api = { base: string; env: string; auth: (key: string) => string; timeoutMs?: number };
const BASE_API: Record<'mem0' | 'mem0-local' | 'supermemory', Api> = {
  mem0: { base: 'https://api.mem0.ai', env: 'MEM0_API_KEY', auth: (k) => `Token ${k}` },
  // open-source mem0 behind scripts/mem0-local.py, which serves the platform API's paths: no key
  'mem0-local': {
    base: process.env.MEM0_LOCAL_URL ?? 'http://127.0.0.1:8765',
    env: '',
    auth: () => 'none',
    // its add runs mem0's LLM calls before it answers (the platform queues them): minutes, not 30 s
    // (the server waits out LLM rate limits too)
    timeoutMs: 1_800_000,
  },
  supermemory: {
    base: 'https://api.supermemory.ai',
    env: 'SUPERMEMORY_API_KEY',
    auth: (k) => `Bearer ${k}`,
  },
};
export const API: Record<ExternalArm, Api> = {
  ...BASE_API,
  'mem0-local-situ': BASE_API['mem0-local'],
  'supermemory-situ': BASE_API.supermemory,
};

const RETRIES = 5;
const TIMEOUT_MS = 30_000;
const MEM0_SETTLE_MS = 3_000;
const POLL_MS = 1_000;
const MAX_POLLS = 60;
/** Supermemory's instant extraction takes a minute or two after the document is `done`. */
const SM_POLL_MS = 5_000;
const SM_MAX_POLLS = 60;
const TOP_K = 5;

/** The real API: 30 s timeout, 429 and 5xx retried with backoff (1, 2, 4, 8, 16 s). */
export function liveHttp(base: string, authorization: string, timeoutMs = TIMEOUT_MS): Http {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  return {
    sleep,
    async send(req) {
      for (let attempt = 0; ; attempt++) {
        const res = await fetch(base + req.path, {
          method: req.method,
          headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        if (res.ok) return text ? JSON.parse(text) : null;
        if ((res.status === 429 || res.status >= 500) && attempt < RETRIES) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new Error(`${req.method} ${req.path}: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
    },
  };
}

interface TapeEntry {
  req: HttpRequest;
  res?: unknown;
  error?: string;
}

/**
 * Record: pass each request to `inner` and append it with its response (or error) to `file`.
 * Replay: answer each request with the next recorded response, in order; a request that differs
 * from the recorded one throws (the simulator fails open and counts a hook error). Waits are
 * real when recording and skipped when replaying.
 */
export function taped(file: string, mode: 'record' | 'replay' | 'resume', inner?: Http): Http {
  if (mode !== 'replay') {
    if (!inner) throw new Error('recording needs a live client');
    mkdirSync(dirname(file), { recursive: true });
    if (mode === 'record' && existsSync(file)) {
      throw new Error(`tape ${file} exists: record to a new --tapes directory`);
    }
    // resume: an interrupted recording replays what it has (the simulator repeats itself exactly,
    // nothing is sent, the remote namespace still holds it all) and records live from there. A
    // request cut off mid-flight was not taped, so it is sent again.
    const prefix = mode === 'resume' && existsSync(file) ? taped(file, 'replay') : undefined;
    let left = prefix ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
    return {
      sleep: (ms) => (left > 0 ? Promise.resolve() : inner.sleep(ms)),
      async send(req) {
        if (prefix && left > 0) {
          left--;
          return prefix.send(req);
        }
        try {
          const full = await inner.send(req);
          const res =
            req.keep && isObj(full)
              ? Object.fromEntries(req.keep.filter((k) => k in full).map((k) => [k, full[k]]))
              : full;
          appendFileSync(file, `${JSON.stringify({ req, res } satisfies TapeEntry)}\n`);
          return res;
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          appendFileSync(file, `${JSON.stringify({ req, error } satisfies TapeEntry)}\n`);
          throw e;
        }
      },
    };
  }
  if (!existsSync(file)) throw new Error(`no tape at ${file}: record it first with --live`);
  const tape = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as TapeEntry);
  let i = 0;
  return {
    sleep: async () => {},
    async send(req) {
      const e = tape[i];
      const want = JSON.stringify(e?.req);
      const got = JSON.stringify(req);
      if (!e || want !== got) {
        throw new Error(`tape ${file} #${i}: expected ${want ?? 'end of tape'}, got ${got}`);
      }
      i++;
      if (e.error !== undefined) throw new Error(e.error);
      return e.res;
    },
  };
}

export interface ExternalOptions {
  /** Namespace tag: memories go to `twice-lab-<tag>-s<seed>`. */
  tag: string;
  /** The client for one seed of this arm. */
  http: (arm: ExternalArm, seed: number) => Http;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] =>
  Array.isArray(v) ? v : isObj(v) && Array.isArray(v.results) ? v.results : [];
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function transcriptOf(input: HookInput): string {
  try {
    return readFileSync(String(input.transcript_path), 'utf8');
  } catch {
    return '';
  }
}

/** The shared hook shell: SessionStart and prompt retrieval through `injector`, Stop ingests. */
function memoryShell(
  name: ExternalArm,
  ctx: ArmContext,
  o: ExternalOptions,
  sys: (
    http: Http,
    ns: string,
  ) => {
    start(cwd: string): Promise<string[]>;
    /** With `cwd`: only that workspace's memories (situational retrieval). */
    search(prompt: string, cwd?: string): Promise<string[]>;
    add(transcript: string, cwd: string): Promise<void>;
    clear(): Promise<void>;
  },
): Arm {
  const http = o.http(name, ctx.seed);
  const s = sys(http, `twice-lab-${o.tag}-s${ctx.seed}`);
  const { inject, end } = injector();
  // a namespace left over from an interrupted recording under the same tag starts empty
  let ready: Promise<void> | undefined;
  return {
    name,
    async hook(event: HookEvent, input: HookInput): Promise<HookOutput | undefined> {
      ready ??= s.clear().catch(() => {});
      await ready;
      const sid = String(input.session_id ?? '');
      const cwd = String(input.cwd ?? '');
      // one memory, one line (an LLM's memory may span several)
      const lines = (xs: string[]) => xs.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (event === 'SessionStart') return inject(event, sid, lines(await s.start(cwd)));
      if (event === 'UserPromptSubmit') {
        return inject(event, sid, lines(await s.search(String(input.prompt ?? ''))));
      }
      const query = name.endsWith('-situ') ? situationalQuery(event, input) : undefined;
      if (query !== undefined) return inject(event, sid, lines(await s.search(query, cwd)));
      if (event === 'Stop') {
        end(sid);
        const transcript = transcriptOf(input);
        if (transcript) await s.add(transcript, cwd);
      }
      return undefined;
    },
    async close() {
      if (ready) await s.clear().catch(() => {});
    },
  };
}

/** mem0 (platform API): its LLM extracts and ADD/UPDATE/DELETEs memories from the session.
 * `mem0-local` is the same client against the open-source package (scripts/mem0-local.py). */
export const mem0Arm =
  (o: ExternalOptions, name: 'mem0' | 'mem0-local' | 'mem0-local-situ' = 'mem0'): ArmFactory =>
  (ctx) =>
    memoryShell(name, ctx, o, (http, ns) => ({
      async start(cwd) {
        // the workspace's newest memories (as memoryArm and Supermemory's profile give)
        const mine: Json[] = [];
        for (let page = 1; page <= 10; page++) {
          const r = await http.send({
            method: 'POST',
            path: `/v3/memories/?page=${page}&page_size=100`,
            body: { filters: { user_id: ns } },
          });
          const got = list(r).filter(isObj);
          mine.push(...got.filter((m) => isObj(m.metadata) && m.metadata.cwd === cwd));
          if (!isObj(r) || !r.next || !got.length) break;
        }
        return mine
          .sort((a, b) => str(b.created_at).localeCompare(str(a.created_at)))
          .map((m) => str(m.memory));
      },
      async search(prompt, cwd) {
        // situational: twice the candidates, then this workspace's (mem0 keeps the add's metadata)
        const r = await http.send({
          method: 'POST',
          path: '/v3/memories/search/',
          body: { query: prompt, filters: { user_id: ns }, top_k: cwd ? 2 * TOP_K : TOP_K },
        });
        return list(r)
          .filter(isObj)
          .filter((m) => cwd === undefined || !isObj(m.metadata) || m.metadata.cwd === cwd)
          .map((m) => str(m.memory));
      },
      async add(transcript, cwd) {
        const messages = sessionMessages(transcript);
        if (!messages.length) return;
        const r = await http.send({
          method: 'POST',
          path: '/v3/memories/add/',
          body: { messages, user_id: ns, metadata: { cwd } },
        });
        const first = list(r)[0];
        const eventId =
          str(isObj(r) ? r.event_id : undefined) || str(isObj(first) && first.event_id);
        if (!eventId) return http.sleep(MEM0_SETTLE_MS);
        for (let i = 0; i < MAX_POLLS; i++) {
          await http.sleep(POLL_MS);
          let status = '';
          try {
            const e = await http.send({
              method: 'GET',
              path: `/v1/event/${eventId}/`,
              keep: ['status'],
            });
            status = str(isObj(e) && e.status).toUpperCase();
          } catch {
            return http.sleep(MEM0_SETTLE_MS);
          }
          if (status && status !== 'PENDING' && status !== 'RUNNING') return;
        }
      },
      async clear() {
        await http.send({
          method: 'DELETE',
          path: `/v1/memories/?user_id=${encodeURIComponent(ns)}`,
        });
      },
    }));

/** Supermemory: each session is a document; it extracts memories and keeps a profile. */
export const supermemoryArm =
  (o: ExternalOptions, name: 'supermemory' | 'supermemory-situ' = 'supermemory'): ArmFactory =>
  (ctx) =>
    memoryShell(name, ctx, o, (http, ns) => ({
      async start(cwd) {
        const r = await http.send({
          method: 'POST',
          path: '/v4/profile',
          body: {
            containerTag: ns,
            filters: { AND: [{ key: 'cwd', value: cwd, filterType: 'metadata' }] },
          },
        });
        const p = isObj(r) && isObj(r.profile) ? r.profile : {};
        return [...list(p.static), ...list(p.dynamic)].map(str);
      },
      async search(prompt, cwd) {
        const r = await http.send({
          method: 'POST',
          path: '/v4/search',
          body: {
            q: prompt,
            containerTag: ns,
            limit: TOP_K,
            searchMode: 'memories',
            // situational: this workspace's memories, as its profile is filtered
            ...(cwd === undefined
              ? {}
              : { filters: { AND: [{ key: 'cwd', value: cwd, filterType: 'metadata' }] } }),
          },
        });
        return list(r)
          .filter(isObj)
          .map((m) => str(m.memory) || str(m.chunk));
      },
      async add(transcript, cwd) {
        const content = sessionMessages(transcript)
          .map((m) => `${m.role}: ${m.content}`)
          .join('\n\n');
        if (!content) return;
        // `instant`: extract memories from this document now; the default (`dynamic`) batches
        // documents first, and in a test no memory was extracted within minutes of `done`
        const r = await http.send({
          method: 'POST',
          path: '/v3/documents',
          body: { content, containerTag: ns, metadata: { cwd }, dreaming: 'instant' },
        });
        const id = str(isObj(r) && r.id);
        if (!id) return;
        for (let i = 0; i < SM_MAX_POLLS; i++) {
          await http.sleep(SM_POLL_MS);
          const d = await http.send({
            method: 'GET',
            path: `/v3/documents/${id}`,
            keep: ['status', 'dreamingStatus'],
          });
          const status = str(isObj(d) && d.status);
          // memories exist once extraction ("dreaming") is over, which follows `done`
          const dreaming = str(isObj(d) && d.dreamingStatus);
          if (status === 'failed') return;
          if (status === 'done' && dreaming !== 'dreaming' && dreaming !== 'queued') return;
        }
      },
      async clear() {
        await http.send({
          method: 'DELETE',
          path: '/v3/documents/bulk',
          body: { containerTags: [ns] },
        });
      },
    }));

export const EXTERNAL_FACTORIES: Record<ExternalArm, (o: ExternalOptions) => ArmFactory> = {
  mem0: mem0Arm,
  'mem0-local': (o) => mem0Arm(o, 'mem0-local'),
  supermemory: (o) => supermemoryArm(o),
  'mem0-local-situ': (o) => mem0Arm(o, 'mem0-local-situ'),
  'supermemory-situ': (o) => supermemoryArm(o, 'supermemory-situ'),
};

/**
 * The key for `arm` from the environment, minus whitespace and zero-width characters: a key
 * pasted with an invisible U+200B makes fetch throw on the Authorization header before sending.
 */
export function apiKey(arm: ExternalArm, env: NodeJS.ProcessEnv = process.env): string {
  if (!API[arm].env) return 'none';
  return (env[API[arm].env] ?? '').replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '');
}

/** Clients for a recording (live, needs the API keys; `resume` continues an interrupted one) or a
 * replay of `dir`'s tapes. */
export function tapedClients(
  dir: string,
  mode: 'record' | 'replay' | 'resume',
): ExternalOptions['http'] {
  return (arm, seed) => {
    const file = join(dir, arm, `seed-${seed}.jsonl`);
    if (mode === 'replay') return taped(file, 'replay');
    const { base, env, auth, timeoutMs } = API[arm];
    const key = apiKey(arm);
    if (!key) throw new Error(`recording ${arm} needs ${env} in the environment`);
    return taped(file, mode, liveHttp(base, auth(key), timeoutMs));
  };
}
