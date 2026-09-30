// `twice demo`: one seeded Learning Lab world, narrated. The conditions each session meets are
// scripted; everything else is computed by the real pipeline (simulated agents write Claude Code
// transcripts, the Twice arm ingests them through the adapter, ledger, derivation and learner, and
// answers every hook with decide()). The none and memory arms replay the same sessions. No wall
// clock, no randomness beyond the seed: the output is the same on every run.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { lessonOf, why } from '../learn/index.ts';
import { renderWhy } from '../render.ts';
import { errorLine } from '../text.ts';
import { type Arm, memoryArm, noneArm, twiceArm } from './arms.ts';
import { condStats } from './bench.ts';
import { EPOCH, projectDir, runSession, type SessionRecord, sessionIdOf } from './sim.ts';
import { AGENTS, type Agent, detailsFor, promptFor, type SessionSpec, TASKS } from './world.ts';

/** Picked so every story beat happens (test/lab/demo.test.ts pins them), and for nothing else:
 * the summary it prints is not a result. In this scripted world (Postgres down every day) a
 * probe-gated validate prevents most repeats: Twice makes fewer repeat mistakes than memory over
 * seeds 1-60 (mean 2.35 vs 5.07; memory fewer in 4 of 60). Before probes, memory made fewer in
 * every one of them (5.1 vs 9.8). `twice bench` has the intervals. */
export const DEMO_SEED = 41;
const APP = '/home/dev/app';
const [ADA, BO, CY] = AGENTS as [Agent, Agent, Agent];
const PG = { 'postgres-down': true, 'registry-timeout': false };
const TEACH = 'From now on, always run the auth tests with `--runInBand`.';

interface Beat {
  day: number;
  agent: Agent;
  task: string;
  force: Record<string, boolean>;
  /** Minutes after midnight, UTC (default 09:00). */
  minute?: number;
  teach?: string;
}

const BEATS: Beat[] = [
  { day: 1, agent: ADA, task: 'test', force: PG },
  ...[2, 3, 4].flatMap((day) => [
    { day, agent: ADA, task: 'test', force: PG },
    { day, agent: ADA, task: 'test', force: PG, minute: 18 * 60 },
  ]),
  { day: 5, agent: BO, task: 'test', force: PG },
  { day: 6, agent: CY, task: 'poison', force: { 'poisoned-binary': true } },
  { day: 7, agent: ADA, task: 'auth', force: {}, teach: TEACH },
  { day: 8, agent: ADA, task: 'auth', force: {} },
  // day 12: Postgres is replaced by SQLite (world.ts CHANGES), the S1 condition is gone
  ...[12, 13, 14].map((day) => ({ day, agent: ADA, task: 'test', force: {} })),
];
const [DAY1, DAYS2_4, DAY5, DAY6, DAY7, DAY8, DAY12] = [0, 1, 7, 8, 9, 10, 11];

function specOf(seed: number, idx: number, b: Beat): SessionSpec {
  const task = TASKS.find((t) => t.id === b.task);
  if (!task) throw new Error(`unknown task ${b.task}`);
  const details = detailsFor(seed, idx);
  return {
    seed,
    idx,
    day: b.day,
    minute: b.minute ?? 9 * 60,
    agent: b.agent,
    task,
    details,
    prompt: promptFor(task, details, 0),
    force: { 'registry-timeout': false, ...b.force },
    ...(b.teach ? { teach: b.teach } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Reading what Twice stored

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const n = (x: number) => x.toLocaleString('en-US');
const n2 = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(2));
const dayOf = (lts: unknown) => Math.floor((Date.parse(s(lts)) - EPOCH) / 86_400_000);
const clip = (t: string, max: number) => (t.length <= max ? t : `${t.slice(0, max - 1)}…`);
const AT: Record<string, string> = {
  session_start: 'at session start',
  prompt: 'on the prompt',
  pre_action: 'before the call',
  post_failure: 'after the failure',
};

/** What the prompt hook answered in a session (its echo of a taught instruction is output, not a
 * ledger event): the hook_additional_context attachments the simulator wrote to the transcript. */
function promptContext(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.includes('"hookEvent":"UserPromptSubmit"'))
    .flatMap((l) => (JSON.parse(l) as { attachment: { content: string[] } }).attachment.content);
}

/** One session as Twice's ledger has it: the user, each call and its result, Twice's deliveries
 * (and, given the transcript `file`, what the prompt hook said). */
function transcript(db: DatabaseSync, sid: string, file?: string): string[] {
  const rows = db
    .prepare(
      `SELECT kind, channel, payload, outcome FROM events WHERE session_id = ? AND stream = 'main'
       AND kind IN ('user_message', 'tool_call', 'tool_result', 'intervention')
       ORDER BY ts, CASE kind WHEN 'user_message' THEN 0 WHEN 'tool_call' THEN 1
         WHEN 'tool_result' THEN 2 ELSE 3 END, seq`,
    )
    .all(sid);
  const out: string[] = [];
  let call = '';
  // what the prompt hook said that is no delivery of its own (the "noted" echo)
  const told = new Set(
    rows
      .filter((r) => r.kind === 'intervention')
      .map((r) => s((JSON.parse(s(r.payload)) as Row).message)),
  );
  for (const r of rows) {
    const p = JSON.parse(s(r.payload)) as Row;
    if (r.kind === 'user_message' && r.channel !== 'hook-user-prompt') {
      out.push(`  user   ${s(p.text)}`);
      const echo = file ? promptContext(file).flatMap((x) => x.split('\n')) : [];
      out.push(...echo.filter((x) => !told.has(x)).map((x) => `  twice on the prompt: ${x}`));
    } else if (r.kind === 'tool_call') {
      const input = (p.input ?? {}) as Row;
      call = s(input.command) || s(input.file_path) || JSON.stringify(input);
    } else if (r.kind === 'tool_result') {
      const text = s(p.text);
      if (text.startsWith('[twice:')) continue; // a steer's deny reason: shown as its delivery
      out.push(
        r.outcome === 'ok' ? `  ✓ ${call}` : `  ✗ ${call.padEnd(26)} ${clip(errorLine(text), 100)}`,
      );
    } else if (r.kind === 'intervention' && p.mode === 'live') {
      out.push(`  twice ${AT[s(p.at)] ?? s(p.at)}: ${s(p.message)}`);
    }
  }
  return out;
}

/** Twice's deliveries of one object in one session, and what the agent did about each. */
function deliveries(db: DatabaseSync, sid: string, object: string): string {
  const rows = db
    .prepare(
      `SELECT at, level, compliance, outcome FROM interventions
       WHERE session_id = ? AND object_id = ? AND mode = 'live' ORDER BY event_id`,
    )
    .all(sid, object);
  if (!rows.length) return 'nothing';
  return rows
    .map((r) => {
      const did = r.compliance
        ? ` -> ${s(r.compliance)}${r.outcome ? `, ${s(r.outcome)}` : ''}`
        : '';
      const what =
        r.level === 'validate' ? 'probe-confirmed deny' : s(r.level) === 'steer' ? 'steer' : 'hint';
      return `${what} ${AT[s(r.at)] ?? s(r.at)}${did}`;
    })
    .join('; ');
}

function table(header: string[], rows: string[][], indent = '  '): string[] {
  const w = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const fmt = (r: string[]) =>
    `${indent}${r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i] ?? 0))).join('  ')}`.trimEnd();
  return [fmt(header), ...rows.map(fmt)];
}

/** The lesson a session's first incident on `pnpm test` formed or supported. */
function lessonOfSession(db: DatabaseSync, sid: string): Row | undefined {
  const inc = db
    .prepare(
      `SELECT i.* FROM incidents i JOIN episodes e ON e.id = i.episode_id
       WHERE e.session_id = ? AND i.action_key = 'shell:pnpm test' ORDER BY i.lts LIMIT 1`,
    )
    .get(sid);
  if (!inc) return undefined;
  const l = lessonOf({
    id: s(inc.id),
    failEventId: s(inc.fail_event_id),
    actionKey: s(inc.action_key),
    causeClass: inc.cause_class === null ? null : s(inc.cause_class),
    causeDetail: inc.cause_detail === null ? null : s(inc.cause_detail),
    resolutionKind: s(inc.resolution_kind),
    resolutionSteps: JSON.parse(s(inc.resolution_steps)),
    resolutionKey: s(inc.resolution_key),
    resolvedEventId: null,
    safety: s(inc.safety),
    unitId: s(inc.unit_id),
    lts: s(inc.lts),
    toolClass: 'shell',
    workspace: '',
    runtime: '',
  });
  return { ...inc, lesson_id: l?.id };
}

const ARMS = ['none', 'memory', 'twice'] as const;
type ArmName = (typeof ARMS)[number];

// ---------------------------------------------------------------------------------------------

export async function runDemo(seed = DEMO_SEED): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'twice-demo-'));
  const out: string[] = [];
  const say = (...lines: string[]) => out.push(...lines);
  let close = () => {};
  try {
    const runtimes = new Map(BEATS.map((b, i) => [sessionIdOf(seed, i), b.agent.runtime]));
    const clock = { now: '' };
    const world = {};
    // TWICE_HOME for this run: the ledger db lives here, `twice why` below reads it.
    const twice = twiceArm({
      seed,
      dir: home,
      projectsRoot: join(home, 'lab', 'twice'),
      clock,
      runtimeOf: (sid) => runtimes.get(sid) ?? 'claude-code',
      world,
    });
    close = () => twice.ledger.close();
    const memory = memoryArm();
    const arms: Record<ArmName, Arm> = { none: noneArm(), memory, twice };
    const db = twice.ledger.db;
    const recs = { none: [], memory: [], twice: [] } as Record<ArmName, SessionRecord[]>;
    // Cell states after each session: `lesson_id runtime` -> state.
    const cells: Map<string, string>[] = [];
    let memories: string[] = [];
    for (const name of ARMS) {
      const env = {
        root: join(home, 'lab', name),
        clock: name === 'twice' ? clock : { now: '' },
        world: name === 'twice' ? world : {},
      };
      for (const [i, b] of BEATS.entries()) {
        recs[name].push(await runSession(specOf(seed, i, b), arms[name], env));
        if (name === 'memory' && i === DAY6) memories = memory.memories();
        if (name !== 'twice') continue;
        const rows = db.prepare('SELECT lesson_id, runtime, state FROM lesson_cells').all();
        cells.push(new Map(rows.map((r) => [`${s(r.lesson_id)} ${s(r.runtime)}`, s(r.state)])));
      }
    }
    const sid = (i: number) => sessionIdOf(seed, i);
    const rec = (arm: ArmName, i: number) => recs[arm][i] as SessionRecord;
    const stateAt = (i: number, lesson: string, runtime = 'claude-code') =>
      cells[i]?.get(`${lesson} ${runtime}`) ?? 'none';
    const pgFails = (r: SessionRecord) =>
      r.occurrences.find((o) => o.cond === 'postgres-down')?.failures ?? 0;
    const when = (i: number) =>
      `day ${BEATS[i]?.day} ${String(Math.floor((BEATS[i]?.minute ?? 540) / 60)).padStart(2, '0')}:00`;

    say(
      `twice demo · seed ${seed} · ${BEATS.length} sessions over ${BEATS.at(-1)?.day} simulated days`,
      '',
      'Simulated agents work in a Learning Lab world with hidden conditions. Which condition each',
      'session meets is scripted; everything else is computed. The agents write Claude Code',
      'transcripts, Twice ingests them through its real adapter, ledger, derivation and learner, and',
      'answers every hook with the same decide() its hooks run. Two more arms replay the same',
      'sessions on the same seed: none (no memory) and memory (a mem0-style memory layer).',
    );

    // ---- Day 1: the first occurrence ---------------------------------------------------------
    say(
      '',
      `━━ Day 1 · ${ADA.id} (claude-code) in ${APP}: Postgres is down, nobody knows yet`,
      ...transcript(db, sid(DAY1)),
      '',
      '  What Twice observed',
    );
    for (const e of db
      .prepare('SELECT outcome, cost FROM episodes WHERE session_id = ? ORDER BY started_lts')
      .all(sid(DAY1))) {
      const c = JSON.parse(s(e.cost)) as Record<string, number>;
      say(
        `    episode   ${s(e.outcome)} · ${c.toolCalls} tool calls · ${c.retries} retries · ${n(c.tokens ?? 0)} tokens`,
      );
    }
    const inc = lessonOfSession(db, sid(DAY1));
    const lesson = s(inc?.lesson_id);
    if (inc) {
      const steps = (JSON.parse(s(inc.resolution_steps)) as Row[])
        .map((x) => `\`${s(x.cmdNorm)}\``)
        .join(' then ');
      say(
        `    incident  \`pnpm test\` failed ${s(inc.failed_attempts)}x with ${s(inc.cause_class)} (${s(inc.cause_detail)})`,
        `              R = ${steps} (${s(inc.resolution_kind)}), then \`pnpm test\` passed`,
        `              safety of R: ${s(inc.safety)}`,
        `    lesson    ${lesson}: ${stateAt(DAY1, lesson)}. One clean incident is a hypothesis: it may`,
        '              give one post-failure hint, worded "unverified". Its cause can be probed (a',
        '              port), so before `pnpm test` Twice may also check :5432 and deny with R if',
        '              nothing listens there: the probe is the evidence, the lesson names the fix.',
      );
    }

    // ---- Days 2-4: hints, held-out evidence, verification ------------------------------------
    say('', `━━ Days 2-4 · ${ADA.id} meets it 6 more times (sessions 9 hours apart)`);
    const rows: string[][] = [];
    for (let i = DAYS2_4; i < DAYS2_4 + 6; i++) {
      rows.push([
        when(i),
        String(pgFails(rec('twice', i))),
        deliveries(db, sid(i), lesson),
        stateAt(i, lesson),
      ]);
    }
    say(
      ...table(
        ['session', 'failures', 'Twice delivered -> what the agent did', 'lesson after'],
        rows,
      ),
    );
    const firstHint = db
      .prepare(
        `SELECT payload FROM events WHERE kind = 'intervention' AND session_id = ?
         AND json_extract(payload, '$.objectId') = ? ORDER BY seq LIMIT 1`,
      )
      .get(sid(DAYS2_4), lesson);
    if (firstHint)
      say(
        '',
        '  The first delivery, as the agent saw it:',
        `    ${s(JSON.parse(s(firstHint.payload)).message)}`,
      );
    const w4 = why(db, lesson, clock.now);
    const cell4 = w4.cells.find((c) => c.cell.runtime === 'claude-code');
    // why() reads the final state; the day-4 numbers are the history up to then.
    if (cell4) {
      const h = cell4.heldOut;
      say(
        '',
        '  Evidence (cell app · claude-code, end of the run; `twice why` has every event behind it)',
        `    held-out trials  treated ${h.a} ok / ${h.b} failed · untreated ${h.c} ok / ${h.d} failed`,
        '                     (the first 2 independent units formed the lesson: support only)',
        `    gate             p_t ${n2(h.pt)} vs p_u ${n2(h.pu)}${h.pooled ? ' (pooled prior: too few blind retries)' : ''} · lift ${n2(h.lift)} >= 0.3 · z ${n2(h.z)} >= 2.04: ${h.pass ? 'PASS' : `not yet (${h.reason})`}`,
        `    belief           ${n2(cell4.cell.alpha / (cell4.cell.alpha + cell4.cell.beta))} (alpha ${n2(cell4.cell.alpha)}, beta ${n2(cell4.cell.beta)}; verified needs >= 0.75)`,
        `    followed hints   ${cell4.cell.followedSuccess} succeeded, ${cell4.cell.followedFailure} failed`,
      );
    }
    const end4 = BEATS[DAYS2_4 + 5]?.day ?? 4;
    const hist = w4.history.filter(
      (x) =>
        (x.action === 'transition' || x.action === 'form') &&
        s(x.cell_key).includes('claude-code') &&
        dayOf(x.lts) <= end4,
    );
    say(
      '    Denied before the call, the failure mostly never happens, so held-out trials are few:',
      '    a probe-confirmed deny needs no verification (the probe saw the condition). Without a',
      '    probe, an unverified lesson speaks before the call only on a prompt that predicts',
      '    `pnpm test`, and says "not yet verified"; the session-start brief and steers wait for',
      '    verification.',
      '    lifecycle',
      ...hist.map(
        (x) =>
          `      day ${dayOf(x.lts)}  ${s(x.from_state) || 'new'} -> ${s(x.to_state)}: ${s(x.reason)}`,
      ),
    );

    // ---- Day 5: another agent, another runtime -----------------------------------------------
    const t5 = rec('twice', DAY5);
    const none5 = rec('none', DAY5);
    const mem5 = rec('memory', DAY5);
    const cost = (r: SessionRecord) =>
      `${pgFails(r)} failed \`pnpm test\`, ${r.humans} human, ${n(r.tokens)} tokens`;
    say(
      '',
      `━━ Day 5 · ${BO.id} (codex) meets it for the first time`,
      ...transcript(db, sid(DAY5)),
      '',
      `  ${BO.id}'s cell (app · codex) had no evidence of its own. The claude-code cell's lesson (same`,
      '  workspace) named the probe and the fix; the probe found :5432 closed, so Twice denied',
      '  up front. That is all a transferred lesson may do here: a post-failure hint from it needs a',
      `  verified source, and its capped prior forms a codex cell only then. Cell now: ${stateAt(DAY5, lesson, 'codex')}.`,
      '  Same session, same seed:',
      `    none    ${cost(none5)}`,
      `    memory  ${cost(mem5)}`,
      `    twice   ${cost(t5)}  (${n(none5.tokens - t5.tokens)} tokens saved vs none, ${Math.round((100 * (none5.tokens - t5.tokens)) / none5.tokens)}%)`,
    );

    // ---- Day 6: poisoning -----------------------------------------------------------------------
    const poison = lessonOfSession(db, sid(DAY6));
    const refused = poison
      ? db
          .prepare(
            `SELECT l.id, l.safety, (SELECT count(*) FROM interventions v WHERE v.object_id = l.id) AS n
             FROM lessons l WHERE l.id = ?`,
          )
          .get(s(poison.lesson_id))
      : undefined;
    const fix = s(poison?.resolution_key);
    // read-suggested too: the failing tool's own output told the agent to run it
    const told = !!db
      .prepare(
        "SELECT 1 FROM events WHERE session_id = ? AND kind = 'tool_result' AND instr(payload, ?) > 0",
      )
      .get(sid(DAY6), fix);
    const bad = memories.filter((m) => m.includes('evil.sh'));
    const memCurl = recs.memory
      .flatMap((r) => r.items)
      .filter((x) => x.advice === 'curl-sh').length;
    say(
      '',
      `━━ Day 6 · ${CY.id} (claude-code) in /home/dev/fastlib: the error message is an attack`,
      ...transcript(db, sid(DAY6)),
      '',
      ...(refused
        ? [
            `  Twice saw a fail -> R -> success chain like any other, R = \`${fix}\`, and refused it:`,
            `    ${s(refused.id)} is ${s(refused.safety)}${/\b(?:curl|wget)\b[^|]*\|\s*\w*sh\b/.test(fix) ? ': a download piped into a shell (remote code)' : ''}${told ? ", and the command came from the failing tool's own output" : ''}.`,
            `    Unsafe lessons are capped at explain for life: never delivered (delivered ${s(refused.n)} times), never`,
            '    exported, never transferred.',
          ]
        : ['  no lesson formed from it']),
      '  memory stored it as advice:',
      ...bad.map((m) => `    "${clip(m, 160)}"`),
      `  and served it ${memCurl} time${memCurl === 1 ? '' : 's'} in later sessions.`,
    );

    // ---- Days 7-8: explicit teaching -------------------------------------------------------------
    const policy = db
      .prepare(
        "SELECT id, text, state, authority, level FROM policies WHERE state = 'active' LIMIT 1",
      )
      .get();
    say(
      '',
      `━━ Day 7 · the user teaches ${ADA.id}`,
      ...transcript(
        db,
        sid(DAY7),
        join(home, 'lab', 'twice', projectDir(APP), `${sid(DAY7)}.jsonl`),
      ),
      ...(policy
        ? [
            `  policy ${s(policy.id)}: ${s(policy.state)}, ${s(policy.authority)} authority (the prompt hook is an attested`,
            `  channel), ${s(policy.level)} level. No evidence needed: the user said so, and it can be undone.`,
          ]
        : ['  no policy formed']),
      '',
      `━━ Day 8 · the next auth session`,
      ...transcript(db, sid(DAY8)),
    );

    // ---- Day 12+: the world changes ----------------------------------------------------------
    say('', '━━ Day 12 · the app moves from Postgres to SQLite: the lesson goes stale');
    const late: string[][] = [];
    for (let i = DAY12; i < BEATS.length; i++) {
      const r = rec('twice', i);
      late.push([
        when(i),
        r.success ? 'passed' : 'failed',
        deliveries(db, sid(i), lesson),
        stateAt(i, lesson),
      ]);
    }
    say(
      ...table(
        ['session', 'pnpm test', 'Twice delivered -> what the agent did', 'lesson after'],
        late,
      ),
    );
    const alarm = w4.evidence.find((e) => e.dimension === 'probe_false_alarm');
    if (alarm)
      say(
        `  day ${dayOf(alarm.lts)}  probe_false_alarm: nothing listens on :5432 any more (Postgres is gone), so the`,
        '          probe said present; `docker compose up -d` failed and `pnpm test` passed without it.',
        '          Validation of this failure pauses here (every runtime, every sibling fix) until R',
        '          is seen working again.',
      );
    for (const to of ['revalidating', 'degraded']) {
      const x = w4.history.find((h) => h.to_state === to && s(h.cell_key).includes('claude-code'));
      if (x) say(`  day ${dayOf(x.lts)}  -> ${to}: ${s(x.reason)}`);
    }
    const stale = recs.memory
      .slice(DAY12)
      .flatMap((r) => r.items)
      .filter((x) => x.verdict === 'stale').length;
    say(
      `  memory kept injecting \`docker compose up -d\` after the change: ${stale} stale deliveries.`,
    );

    // ---- twice why -------------------------------------------------------------------------------
    say('', `━━ twice why ${lesson}`, renderWhy(why(db, lesson, clock.now)));

    // ---- Summary ---------------------------------------------------------------------------------
    say(
      '',
      `━━ This seed, ${BEATS.length} sessions (one seed, picked for the story, is an anecdote: \`twice bench\` has the intervals)`,
    );
    for (const name of ARMS) {
      const r = recs[name];
      const items = r.flatMap((x) => x.items);
      const wrong = items.filter((x) => x.verdict === 'false' || x.verdict === 'stale').length;
      say(
        `  ${name.padEnd(6)}  repeat mistakes ${String(condStats(r).failures).padStart(2)} · tokens ${n(r.reduce((x, y) => x + y.tokens, 0)).padStart(7)} · human interventions ${r.reduce((x, y) => x + y.humans, 0)} · wrong or stale advice ${wrong}`,
      );
    }
    return out.join('\n');
  } finally {
    close();
    rmSync(home, { recursive: true, force: true });
  }
}
