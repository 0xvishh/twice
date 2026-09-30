// In-process fakes of the mem0 and Supermemory APIs for tests and smoke runs: never the network.

import type { Http, HttpRequest } from '../../src/lab/external.ts';

type Json = Record<string, unknown>;
const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? []);
const overlap = (a: string, b: string) => [...words(a)].filter((w) => words(b).has(w)).length;

/** A fake of both APIs. "Extraction" keeps the user's words and every step that worked. */
export function fake() {
  const log: HttpRequest[] = [];
  const mems: { ns: string; cwd: string; text: string; at: number }[] = [];
  let clock = 0;
  let polls = 0;
  const extract = (ns: string, cwd: string, content: string) => {
    for (const line of content.split('\n')) {
      const text = line.replace(/^(user|assistant): /, '');
      if (!line.includes('failed')) mems.push({ ns, cwd, text, at: clock++ });
    }
  };
  const hits = (ns: string, q: string, k: number) =>
    mems
      .filter((m) => m.ns === ns && overlap(q, m.text) > 0)
      .sort((a, b) => overlap(q, b.text) - overlap(q, a.text) || b.at - a.at)
      .slice(0, k);
  const http: Http = {
    sleep: async () => {},
    async send(req) {
      log.push(req);
      const b = (req.body ?? {}) as Json;
      const f = (b.filters ?? {}) as Json;
      const p = req.path;
      if (p.startsWith('/v1/memories/?user_id=')) {
        const ns = decodeURIComponent(p.split('=')[1] ?? '');
        mems.splice(0, mems.length, ...mems.filter((m) => m.ns !== ns));
        return { message: 'ok' };
      }
      if (p === '/v3/memories/add/') {
        const msgs = b.messages as { content: string }[];
        extract(
          String(b.user_id),
          String((b.metadata as Json).cwd),
          msgs.map((m) => m.content).join('\n'),
        );
        return [{ event_id: 'e1', status: 'PENDING' }];
      }
      if (p === '/v1/event/e1/') return { status: 'SUCCEEDED' };
      if (p === '/v3/memories/search/') {
        return {
          results: hits(String(f.user_id), String(b.query), Number(b.top_k)).map((m) => ({
            memory: m.text,
          })),
        };
      }
      if (p.startsWith('/v3/memories/?page=')) {
        const mine = mems.filter((m) => m.ns === f.user_id);
        return {
          count: mine.length,
          next: null,
          results: mine.map((m) => ({
            memory: m.text,
            metadata: { cwd: m.cwd },
            created_at: new Date(Date.UTC(2026, 0, 1) + m.at * 1000).toISOString(),
          })),
        };
      }
      if (p === '/v3/documents/bulk') {
        const [ns] = b.containerTags as string[];
        mems.splice(0, mems.length, ...mems.filter((m) => m.ns !== ns));
        return {};
      }
      if (p === '/v3/documents') {
        extract(String(b.containerTag), String((b.metadata as Json).cwd), String(b.content));
        return { id: 'd1', status: 'queued' };
      }
      // done first, memories extracted ("dreaming" over) one poll later
      if (p === '/v3/documents/d1') {
        return { status: 'done', dreamingStatus: polls++ % 2 ? 'done' : 'dreaming', title: 'x' };
      }
      if (p === '/v4/profile') {
        const [cond] = (f.AND ?? []) as { value: string }[];
        const mine = mems.filter((m) => m.ns === b.containerTag && m.cwd === cond?.value);
        return { profile: { static: mine.reverse().map((m) => m.text), dynamic: [] } };
      }
      if (p === '/v4/search') {
        return {
          results: hits(String(b.containerTag), String(b.q), Number(b.limit)).map((m) => ({
            memory: m.text,
            similarity: 1,
          })),
        };
      }
      throw new Error(`fake: no route for ${req.method} ${p}`);
    },
  };
  return { http, log, mems };
}
