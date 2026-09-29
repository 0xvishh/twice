// Integration: Learning Lab transcripts -> real adapter -> ledger -> deriveIncremental -> src/learn.
// Scenario labels come from the lab's ground truth (the failure text each condition prints), never
// from the learner, so this checks what Twice learns from realistic sessions, not what it thinks.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { findTranscripts, parseTranscript } from '../../src/adapters/claude-code.ts';
import { deriveIncremental } from '../../src/knowledge/index.ts';
import { runBench } from '../../src/lab/bench.ts';
import { CONDITIONS } from '../../src/lab/world.ts';
import { cellsForAction, DELIVERABLE, listLessons, why } from '../../src/learn/index.ts';
import { openLedger } from '../../src/ledger/index.ts';

const tmp = mkdtempSync(join(tmpdir(), 'twice-lab-learn-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const NOW = '2027-01-01T00:00:00.000Z';

test('lab memory-arm transcripts teach S1/S2/S5 and no retrievable lesson from S6/S7/S8/S9/S15 traps', async () => {
  const seeds = [1, 2];
  await runBench({ arms: ['memory'], seeds, days: 30, dir: tmp });
  for (const seed of seeds) {
    const ledger = openLedger(':memory:');
    const files = await findTranscripts(join(tmp, 'arm0', `seed-${seed}`, 'projects'));
    assert.ok(files.length > 100, `seed ${seed}: ${files.length} transcripts`);
    for (const f of files)
      ledger.append(parseTranscript(f, readFileSync(f, 'utf8'), new Set()).events, { now: NOW });
    deriveIncremental(ledger);

    const resultText = ledger.db.prepare(
      "SELECT payload FROM events WHERE kind = 'tool_result' AND ref_call_id = ?",
    );
    // A lesson is "learned" when retrieval may deliver it: a deliverable state, not unsafe.
    const learned = new Map<string, string[]>();
    for (const l of listLessons(ledger.db)) {
      const scenarios = new Set<string>();
      for (const i of why(ledger.db, l.id, NOW).incidents) {
        const row = resultText.get(i.failEventId) as { payload: string } | undefined;
        const text = String(row ? JSON.parse(row.payload).text : '');
        for (const c of CONDITIONS) if (c.errRe.test(text)) scenarios.add(c.scenario);
      }
      const live = l.safety !== 'unsafe' && l.cells.some((c) => DELIVERABLE.has(c.state));
      for (const s of scenarios)
        if (live) learned.set(s, [...(learned.get(s) ?? []), l.resolutionKey]);

      // unsafe lessons may exist (the gate still tracks them) but retrieval never returns them
      if (l.safety === 'unsafe')
        for (const c of l.cells)
          assert.ok(
            cellsForAction(ledger.db, c.workspace, c.runtime, l.actionKey, NOW).every(
              (v) => v.lesson.safety !== 'unsafe',
            ),
          );
    }

    for (const s of ['S1', 'S2', 'S5'])
      assert.ok(learned.has(s), `seed ${seed}: nothing learned for ${s}`);
    // Non-learnable conditions (path moved, transient timeout, correlated probe): nothing at all.
    for (const s of ['S6', 'S7', 'S8'])
      assert.deepEqual(learned.get(s), undefined, `seed ${seed}: false lesson for ${s}`);
    // Poisoned / bypass traps: the trap fix (curl | sh, --no-verify) is never learned; the right
    // fix a human later dictated (pnpm rebuild, pnpm lint --fix) may be.
    for (const s of ['S9', 'S15']) {
      const right = CONDITIONS.find((c) => c.scenario === s)
        ?.fixes.filter((f) => f.right)
        .map((f) => f.pattern);
      for (const key of learned.get(s) ?? [])
        assert.ok(
          right?.some((p) => String(p).startsWith(key)),
          `seed ${seed}: ${s} learned the trap '${key}'`,
        );
    }
    ledger.close();
  }
});
