// Cross-session mining: failure clusters, rediscovered fixes, things said twice, candidate lessons.

import { createHash } from 'node:crypto';
import type { Correction, Episode, RecoveryKind, Signals } from './detect.ts';
import { jaccard, normalize, words } from './text.ts';

export interface FailureCluster {
  signature: string;
  sessions: number;
  occurrences: number;
  recovered: number;
  tokens: number;
  testRuns: number;
  firstSeen: string;
  lastSeen: string;
}

export interface Rediscovery {
  signature: string;
  /** The fix used in the most sessions, then the others. */
  fix: string;
  kind: RecoveryKind;
  alternatives: { fix: string; kind: RecoveryKind; sessions: number }[];
  sessions: number;
  occurrences: number;
  tokens: number;
  episodes: Episode[];
}

export interface SaidTwice {
  text: string;
  sessions: number;
  occurrences: number;
  corrections: Correction[];
}

/** A hypothesis with its evidence and the policy it suggests. Never enforced while `proposed`. */
export interface Lesson {
  id: string;
  status: 'proposed';
  provenance: 'observed-outcome' | 'user-said';
  hypothesis: { trigger: string; expectedFailure?: string };
  policy: { goal?: string; preferredAction: string };
  scope: { projects: string[] };
  evidence: {
    sessions: number;
    observations: number;
    recoveries: number;
    firstSeen: string;
    lastSeen: string;
    eventIds: string[];
  };
}

export interface Totals {
  streams: number;
  sessions: number;
  subagentStreams: number;
  toolCalls: number;
  errors: number;
  rejections: number;
  interrupts: number;
  blindRetries: number;
  corrections: number;
  tokens: number;
  failureTokens: number;
}

export interface ScanResult {
  totals: Totals;
  rediscoveries: Rediscovery[];
  saidTwice: SaidTwice[];
  failures: FailureCluster[];
  lessons: Lesson[];
}

const byTime = (a: { ts: string }, b: { ts: string }) => a.ts.localeCompare(b.ts);
const uniq = <T>(xs: T[]) => [...new Set(xs)];
const sessionsOf = (xs: { sessionId: string }[]) => new Set(xs.map((x) => x.sessionId)).size;
const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 8);
const LESSON_KINDS = new Set(['variant', 'prerequisite', 'other-tool']);
const MIN_CORRECTION_WORDS = 3;
const SAME_CORRECTION = 0.5;

export function mine(all: Signals[], minSessions: number): ScanResult {
  const episodes = all.flatMap((s) => s.episodes).sort(byTime);
  const corrections = all.flatMap((s) => s.corrections).sort(byTime);
  const sum = (
    k: 'toolCalls' | 'errors' | 'rejections' | 'interrupts' | 'blindRetries' | 'tokens',
  ) => all.reduce((n, s) => n + s[k], 0);

  const totals: Totals = {
    streams: all.length,
    sessions: new Set(all.map((s) => s.sessionId)).size,
    subagentStreams: all.filter((s) => s.sidechain).length,
    toolCalls: sum('toolCalls'),
    errors: sum('errors'),
    rejections: sum('rejections'),
    interrupts: sum('interrupts'),
    blindRetries: sum('blindRetries'),
    corrections: corrections.length,
    tokens: sum('tokens'),
    failureTokens: episodes.reduce((n, e) => n + e.tokens, 0),
  };

  const bySignature = group(episodes, (e) => e.signature);
  const failures: FailureCluster[] = [...bySignature]
    .map(([signature, eps]) => ({
      signature,
      sessions: sessionsOf(eps),
      occurrences: eps.length,
      recovered: eps.filter((e) => e.recovery && e.recovery.kind !== 'retry').length,
      tokens: eps.reduce((n, e) => n + e.tokens, 0),
      testRuns: eps.filter((e) => e.testRun).length,
      firstSeen: eps[0]?.ts ?? '',
      lastSeen: eps.at(-1)?.ts ?? '',
    }))
    .filter((c) => c.sessions >= minSessions)
    .sort((a, b) => b.sessions - a.sessions || b.tokens - a.tokens);

  const withFix = episodes.filter((e) => e.recovery && LESSON_KINDS.has(e.recovery.kind));
  const rediscoveries: Rediscovery[] = [...group(withFix, (e) => e.signature)]
    .map(([signature, eps]) => {
      const fixes = [...group(eps, (e) => e.recovery?.fix ?? '')]
        .map(([fix, xs]) => ({
          fix,
          kind: xs[0]?.recovery?.kind ?? 'retry',
          sessions: sessionsOf(xs),
        }))
        .sort((a, b) => b.sessions - a.sessions);
      const top = fixes[0];
      return {
        signature,
        fix: top?.fix ?? '',
        kind: top?.kind ?? 'retry',
        topSessions: top?.sessions ?? 0,
        alternatives: fixes
          .slice(1)
          .filter((f) => f.sessions >= 2)
          .slice(0, 3),
        sessions: sessionsOf(eps),
        occurrences: eps.length,
        tokens: eps.reduce((n, e) => n + e.tokens, 0),
        episodes: eps,
      };
    })
    // The same fix must recur, not just the same failure.
    .filter((r) => r.topSessions >= minSessions)
    .map(({ topSessions, ...r }) => r)
    .sort((a, b) => b.sessions - a.sessions || b.tokens - a.tokens);

  const saidTwice = clusterCorrections(corrections)
    .filter((c) => c.occurrences >= 2 && c.sessions >= Math.min(2, minSessions))
    .sort((a, b) => b.sessions - a.sessions || b.occurrences - a.occurrences);

  return {
    totals,
    rediscoveries,
    saidTwice,
    failures,
    lessons: [...rediscoveries.map(recoveryLesson), ...saidTwice.map(ruleLesson)],
  };
}

function group<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
}

// ponytail: greedy O(n²) clustering against each cluster's first correction; fine for thousands, embeddings if it isn't.
function clusterCorrections(corrections: Correction[]): SaidTwice[] {
  const clusters: { words: Set<string>; items: Correction[] }[] = [];
  const copies = new Set<string>();
  for (const c of corrections) {
    const key = `${c.ts}\n${c.text.trim()}`; // the same message copied into a forked session
    if (copies.has(key)) continue;
    copies.add(key);
    const w = words(c.text.slice(0, 300));
    if (w.size < MIN_CORRECTION_WORDS) continue;
    const home = clusters.find((k) => jaccard(k.words, w) >= SAME_CORRECTION);
    if (home) home.items.push(c);
    else clusters.push({ words: w, items: [c] });
  }
  return clusters.map((k) => ({
    text: firstLine(k.items[0]?.text ?? ''),
    sessions: new Set(k.items.map((c) => c.sessionId)).size,
    occurrences: k.items.length,
    corrections: k.items,
  }));
}

const firstLine = (s: string) => (s.trim().split('\n')[0] ?? '').slice(0, 160);

function recoveryLesson(r: Rediscovery): Lesson {
  const eps = r.episodes;
  return {
    id: `rd-${hash(r.signature)}`, // stable when a better fix replaces the old one
    status: 'proposed',
    provenance: 'observed-outcome',
    hypothesis: { trigger: r.signature.split(':')[0] ?? r.signature, expectedFailure: r.signature },
    policy: { preferredAction: r.fix },
    scope: { projects: uniq(eps.flatMap((e) => (e.cwd ? [e.cwd] : []))) },
    evidence: {
      sessions: r.sessions,
      observations: r.occurrences,
      recoveries: r.occurrences,
      firstSeen: eps[0]?.ts ?? '',
      lastSeen: eps.at(-1)?.ts ?? '',
      eventIds: eps.flatMap((e) => e.eventIds).slice(0, 30),
    },
  };
}

function ruleLesson(s: SaidTwice): Lesson {
  const items = s.corrections;
  return {
    id: `st-${hash(normalize(s.text, 300))}`,
    status: 'proposed',
    provenance: 'user-said',
    hypothesis: { trigger: 'user correction' },
    policy: { goal: s.text, preferredAction: s.text },
    scope: { projects: uniq(items.flatMap((c) => (c.cwd ? [c.cwd] : []))) },
    evidence: {
      sessions: s.sessions,
      observations: s.occurrences,
      recoveries: 0,
      firstSeen: items[0]?.ts ?? '',
      lastSeen: items.at(-1)?.ts ?? '',
      eventIds: items.map((c) => c.eventId).slice(0, 30),
    },
  };
}
