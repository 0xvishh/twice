import { readFile } from 'node:fs/promises';
import { findTranscripts, parseTranscript } from './adapters/claude-code.ts';
import { detect, type Signals } from './detect.ts';
import { mine, type ScanResult } from './mine.ts';

export interface ScanOptions {
  root: string;
  minSessions: number;
}

/** Read every transcript under `root` once, streaming file by file so memory stays flat. */
export async function scan({ root, minSessions }: ScanOptions): Promise<ScanResult> {
  const seen = new Set<string>();
  const signals: Signals[] = [];
  // ponytail: single-threaded; JSON.parse dominates (~70 MB/s here). Split files across worker_threads if real corpora are slow.
  for (const file of await findTranscripts(root)) {
    const stream = parseTranscript(file, await readFile(file, 'utf8'), seen);
    if (stream.events.length) signals.push(detect(stream));
  }
  return mine(signals, minSessions);
}
