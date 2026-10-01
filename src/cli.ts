#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  defaultRoot,
  findTranscripts,
  parseTranscript,
  workspaceOf,
} from './adapters/claude-code.ts';
import { defaultCodexRoot, findRollouts, parseRollout } from './adapters/codex.ts';
import { defaultGeminiRoot, findGeminiSessions, parseGeminiSession } from './adapters/gemini.ts';
import { defaultHermesDb, findHermesDbs, parseHermesDb } from './adapters/hermes.ts';
import { type HookRuntime, openclawState } from './adapters/hooks.ts';
import { defaultMuseRoot, findMuseSessions, parseMuseSession } from './adapters/muse.ts';
import { findOpenclawDbs, parseOpenclawDb } from './adapters/openclaw.ts';
import { type GovKind, govern, lessons, Refused, status, teach } from './commands/govern.ts';
import { writeSnapshot } from './hook.ts';
import { installCommand } from './install.ts';
import { deriveIncremental, rebuild, type Stats, stats } from './knowledge/index.ts';
import { type ArmFactory, BUILTIN_ARMS } from './lab/arms.ts';
import { renderBench, runBench } from './lab/bench.ts';
import { runDemo } from './lab/demo.ts';
import {
  API,
  apiKey,
  EXTERNAL_ARMS,
  EXTERNAL_FACTORIES,
  type ExternalArm,
  tapedClients,
} from './lab/external.ts';
import { claudeCli, tapedLlm } from './lab/llm-agent.ts';
import { renderSnapshots, renderV2, runSnapshots, V2_CAP, v2Report } from './lab/v2.ts';
import { COMPLIANCE } from './lab/world.ts';
import { WORLDS } from './lab/worlds/index.ts';
import { why } from './learn/index.ts';
import { defaultLedgerPath, type Ledger, openLedger } from './ledger/index.ts';
import { serve } from './mcp.ts';
import { clientSession, runProxy } from './proxy.ts';
import { renderJson, renderText, renderWhy } from './render.ts';
import { renderReport, report } from './report.ts';
import { scan } from './scan.ts';

const HELP = `twice: find the mistakes your AI agents keep repeating

Usage: twice <command> [options]

Commands:
  scan                 report repeated failures and fixes (read-only, nothing is stored)
  ingest               backfill Claude Code, Codex, Gemini CLI, Muse Code, Hermes and OpenClaw logs into the ledger ($TWICE_HOME/twice.db)
  rebuild              drop everything derived and derive it again from the ledger
  stats                counts of events, sessions, episodes and incidents
  status               the db, counts by state, hooks, last ingest, real compliance
  lessons              this workspace's lessons, policies and facts (--state s, --all)
  why <id>             the evidence behind a lesson, policy or fact: every number, its events
  inspect <id>         alias of why
  teach "<text>"       tell Twice an instruction or fact (--global: every workspace)
  approve <id>         confirm a lesson or policy (unlocks rewrite, block, proactive steer)
  off <id>             turn a lesson, policy or fact off
  forget <id>          ignore its evidence up to now; it re-forms only from later evidence
  correct <id> "<text>"  replace it with your own instruction
  mcp                  MCP server on stdio: recall, teach, why, report_outcome for agents
  proxy -- <cmd…>      run an MCP server behind Twice: its tool calls are gated and observed
  bench                Learning Lab: no memory vs conventional memory vs Twice, same seeds
  demo                 a narrated, seeded Learning Lab run through the real pipeline (~1 s)
  install              add Twice's hooks to Claude Code (--agent codex|gemini|muse|hermes|openclaw|cursor); needs pnpm build
  uninstall            remove Twice's hooks from the agent's hook config
  report               real compliance: what agents did with what Twice told them

Everything runs locally; nothing leaves your machine, except \`bench --live\`, which sends the
lab's simulated sessions (no real data) to mem0 and Supermemory to record their answers.

Options:
  --path <dir>         Claude transcripts root for scan/ingest; explicit ingest reads only this root
  --min-sessions <n>   sessions a pattern must appear in (default: 3)
  --top <n>            rows per section (default: 10)
  --share              mask quotes and names so the output can be posted
  --json               machine-readable output (scan: including candidate lessons)
  --seeds <n|a,b,..>   bench: number of seeds, or a list ("7," is seed 7 alone; default: 20)
  --days <n>           bench: simulated days (default: 30)
  --world <w>          bench: coding | support | ops (default: coding)
  --via <v>            bench: how Twice reaches the world's agents: hook | proxy | sdk
                       (default: the world's own: coding hook, support proxy, ops sdk)
  --without-declared   bench: the world without the checks its operator declares (ablation)
  --compliance <c>     bench: equal | realistic (default: equal)
  --steer <p>          bench: override how often agents follow a deny (preset: 0.95)
  --agent <a>          install/uninstall: claude-code (default), codex, gemini, muse, hermes, openclaw or cursor
  --settings <file>    install/uninstall: the hook config file to change (default: the agent's own)
  --dry-run            install/uninstall: print what would change, write nothing
  --yes                teach without a terminal (recorded as a candidate, not as you)
  --arms <a,b,..>      bench: none, memory, memory-situ, mem0, mem0-local(-situ),
                       supermemory(-situ), oracle, twice
                       (mem0-local: open-source mem0 behind scripts/mem0-local.py)
                       (default: none,memory,twice)
  --tapes <dir>        bench: recorded mem0/Supermemory answers (needed for those arms)
  --live               bench: record new tapes from the real APIs (MEM0_API_KEY,
                       SUPERMEMORY_API_KEY); without it, the tapes are replayed
  --workspace <ns>     proxy: the workspace (namespace) lessons belong to (default: cwd's repo)
  --name <server>      proxy: the server's name in tool keys (default: its serverInfo.name)
  --probes <file>      proxy: checks you declare per server (default: $TWICE_HOME/probes.json)
  --learn-checks       proxy: also run the checks Twice learned here (read-only calls of the
                       server's own, by name); bench: the Twice arm via the proxy does
  --tag <name>         bench --live: remote namespace tag (default: lab)
  --tier <t>           bench: rule (the simulated agent) | llm (Claude Haiku picks each action)
  --llm-tapes <dir>    bench --tier llm: recorded model replies (--live records what's missing)
  --cap                bench: benchmark v2's injected-context cap, equal for every arm
  --v2                 bench: also the v2 report (per-property metrics, learning curves, paired)
  --snapshots <n,..>   bench: frozen-snapshot evaluation after n sessions (e.g. 0,10,50,100)
  --resume             bench --live: continue an interrupted recording (same settings)
  -v, --version
  -h, --help`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    path: { type: 'string' },
    'min-sessions': { type: 'string', default: '3' },
    top: { type: 'string', default: '10' },
    share: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    seeds: { type: 'string', default: '20' },
    days: { type: 'string', default: '30' },
    compliance: { type: 'string', default: 'equal' },
    steer: { type: 'string' },
    settings: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    global: { type: 'boolean', default: false },
    state: { type: 'string' },
    all: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    workspace: { type: 'string' },
    world: { type: 'string', default: 'coding' },
    'without-declared': { type: 'boolean', default: false },
    via: { type: 'string' },
    agent: { type: 'string', default: 'claude-code' },
    name: { type: 'string' },
    probes: { type: 'string' },
    'learn-checks': { type: 'boolean', default: false },
    arms: { type: 'string', default: 'none,memory,twice' },
    tapes: { type: 'string' },
    live: { type: 'boolean', default: false },
    resume: { type: 'boolean', default: false },
    tag: { type: 'string', default: 'lab' },
    tier: { type: 'string', default: 'rule' },
    'llm-tapes': { type: 'string' },
    cap: { type: 'boolean', default: false },
    v2: { type: 'boolean', default: false },
    snapshots: { type: 'string' },
    version: { type: 'boolean', short: 'v' },
    help: { type: 'boolean', short: 'h' },
  },
});

const fail = (msg: string): never => {
  console.error(`twice: ${msg}`);
  process.exit(1);
};
const COMMANDS = [
  ...['scan', 'ingest', 'rebuild', 'stats', 'why', 'bench', 'demo', 'mcp', 'proxy'],
  ...['install', 'uninstall', 'report'],
];
const GOVERN = ['status', 'lessons', 'inspect', 'teach', 'approve', 'off', 'forget', 'correct'];
const version = () =>
  String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
const int = (s: string, name: string) => {
  const x = Number(s);
  return Number.isInteger(x) && x > 0 ? x : fail(`--${name} must be a positive integer`);
};

const cmd = positionals[0] === 'inspect' ? 'why' : (positionals[0] ?? '');
if (values.version) {
  console.log(version());
} else if (values.help || ![...COMMANDS, ...GOVERN].includes(positionals[0] ?? '')) {
  console.log(HELP);
  if (!values.help && positionals.length) process.exitCode = 1;
} else if (cmd === 'mcp') {
  await serve(process.stdin, process.stdout, { cwd: process.cwd(), version: version() });
} else if (cmd === 'proxy') {
  const probesFile = values.probes ?? join(dirname(defaultLedgerPath()), 'probes.json');
  const code = await runProxy(positionals.slice(1), {
    workspace: values.workspace ?? workspaceOf(process.cwd()),
    sessionId: clientSession(),
    probesFile,
    ...(values['learn-checks'] ? { learnChecks: true } : {}),
    ...(values.name ? { name: values.name } : {}),
  }).catch((e: Error) => fail(e.message));
  process.exit(code);
} else if (GOVERN.includes(cmd)) {
  const ledger = openLedger();
  const io = {
    tty: process.stdin.isTTY === true,
    yes: values.yes,
    cwd: process.cwd(),
    now: new Date().toISOString(),
  };
  const arg = (i: number, usage: string) => positionals[i] ?? fail(`usage: twice ${usage}`);
  try {
    if (cmd === 'status') console.log(status(ledger, defaultLedgerPath(), io));
    else if (cmd === 'lessons') {
      const o = values.state === undefined ? {} : { state: values.state };
      console.log(lessons(ledger, { ...o, all: values.all }, io));
    } else if (cmd === 'teach') {
      console.log(teach(ledger, arg(1, 'teach "<text>" [--global]'), values.global, io));
    } else {
      const id = arg(1, `${cmd} <id>${cmd === 'correct' ? ' "<text>"' : ''}`);
      const text = cmd === 'correct' ? arg(2, 'correct <id> "<text>"') : '';
      console.log(govern(ledger, cmd as GovKind, id, io, text));
    }
  } catch (e) {
    if (e instanceof Refused) fail(e.message);
    throw e;
  } finally {
    ledger.close();
  }
} else if (cmd === 'install' || cmd === 'uninstall') {
  // Uninstalling turns off every approved block and steer at once: governance, so a person's
  // terminal only, never an agent's tool call (THREAT_MODEL.md).
  if (cmd === 'uninstall' && !values['dry-run'] && process.stdin.isTTY !== true) {
    fail('uninstall is accepted only from a TTY; run `twice uninstall` in your terminal');
  }
  try {
    console.log(
      installCommand(cmd, {
        dryRun: values['dry-run'],
        agent: ['claude-code', 'codex', 'gemini', 'muse', 'hermes', 'openclaw', 'cursor'].includes(
          values.agent,
        )
          ? (values.agent as HookRuntime)
          : fail('--agent must be claude-code, codex, gemini, muse, hermes, openclaw or cursor'),
        ...(values.settings ? { settings: values.settings } : {}),
      }),
    );
  } catch (e) {
    fail((e as Error).message);
  }
} else if (cmd === 'report') {
  const ledger = openLedger();
  try {
    deriveIncremental(ledger);
    const r = report(ledger.db);
    console.log(values.json ? JSON.stringify(r, null, 2) : renderReport(r));
  } finally {
    ledger.close();
  }
} else if (cmd === 'demo') {
  console.log(await runDemo());
} else if (cmd === 'bench') {
  const seeds = values.seeds.includes(',')
    ? values.seeds
        .split(',')
        .filter((x) => x.trim())
        .map((x) => int(x.trim(), 'seeds'))
    : int(values.seeds, 'seeds');
  const compliance = values.compliance;
  if (compliance !== 'equal' && compliance !== 'realistic') {
    fail('--compliance must be equal or realistic');
  }
  const preset = compliance as 'equal' | 'realistic';
  const steer = values.steer === undefined ? undefined : Number(values.steer);
  if (steer !== undefined && !(steer >= 0 && steer <= 1)) fail('--steer must be in [0, 1]');
  const days = int(values.days, 'days');
  const world =
    WORLDS[values.world] ?? fail(`--world must be one of ${Object.keys(WORLDS).join(', ')}`);
  const via = values.via;
  if (via !== undefined && via !== 'hook' && via !== 'proxy' && via !== 'sdk') {
    fail('--via must be hook, proxy or sdk');
  }
  if (via === 'hook' && world.name !== 'coding') fail('--via hook needs the coding world');
  const names = values.arms.split(',').map((x) => x.trim());
  const external = names.filter((a): a is ExternalArm =>
    (EXTERNAL_ARMS as readonly string[]).includes(a),
  );
  for (const a of names) {
    if (!BUILTIN_ARMS[a] && !external.includes(a as ExternalArm)) fail(`unknown arm ${a}`);
  }
  // A replay must use its recording's days and compliance preset, and seeds it recorded.
  const run = {
    ...(world.name === 'coding' ? {} : { world: world.name }),
    seeds,
    days,
    compliance,
    ...(steer === undefined ? {} : { steer }),
    ...(values.cap ? { cap: true } : {}),
    tag: values.tag,
  };
  let tag = values.tag;
  if (external.length) {
    const dir = values.tapes ?? fail(`--tapes <dir> is needed for ${external.join(', ')}`);
    const meta = join(dir, 'run.json');
    if (values.live) {
      for (const a of external) {
        if (!apiKey(a)) fail(`recording ${a} needs ${API[a].env} in the environment`);
        if (existsSync(join(dir, a)) && !values.resume)
          fail(`${join(dir, a)} exists: record to a new --tapes directory (or --resume it)`);
      }
    }
    if (values.live && !(values.resume && existsSync(meta))) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(meta, `${JSON.stringify(run, null, 2)}\n`);
    } else {
      // A replay or a resume: the recording's days, compliance and tag, any of its seeds.
      const rec = existsSync(meta) ? JSON.parse(readFileSync(meta, 'utf8')) : undefined;
      if (!rec) fail(`no recording in ${dir}: record one with --live`);
      // --steer is free: it is the compliance with a deny, and mem0 and Supermemory never deny,
      // so their sessions are the same at any value
      const { tag: t, seeds: had, steer: _s, ...want } = rec;
      const { tag: _, seeds: asked, steer: _g, ...got } = run;
      const list = (x: number | number[]) =>
        typeof x === 'number' ? Array.from({ length: x }, (_, i) => i + 1) : x;
      if (
        JSON.stringify(want) !== JSON.stringify(got) ||
        !list(asked).every((x) => list(had).includes(x))
      ) {
        fail(`${dir} was recorded with ${JSON.stringify(rec)}; this run is ${JSON.stringify(run)}`);
      }
      tag = t;
    }
  }
  const http = values.tapes
    ? tapedClients(values.tapes, values.live ? (values.resume ? 'resume' : 'record') : 'replay')
    : undefined;
  const arms = names.map((a): string | ArmFactory =>
    http && external.includes(a as ExternalArm)
      ? EXTERNAL_FACTORIES[a as ExternalArm]({ tag, http })
      : a,
  );
  if (values.tier !== 'rule' && values.tier !== 'llm') fail('--tier must be rule or llm');
  const llmTapes = values['llm-tapes'];
  if (values.tier === 'llm' && !llmTapes) fail('--tier llm needs --llm-tapes <dir>');
  const llm =
    values.tier === 'llm' && llmTapes
      ? (arm: string, seed: number) =>
          tapedLlm(
            join(llmTapes, world.name, arm, `seed-${seed}.jsonl`),
            values.live ? 'record' : 'replay',
            values.live ? claudeCli() : undefined,
          )
      : undefined;
  const result = await runBench({
    ...(llm ? { llm } : {}),
    ...(values.cap ? { cap: V2_CAP } : {}),
    arms,
    seeds,
    days,
    compliance: steer === undefined ? preset : { ...COMPLIANCE[preset], steer },
    world,
    ...(via ? { via: via as 'hook' | 'proxy' | 'sdk' } : {}),
    ...(values['without-declared'] ? { declared: false } : {}),
    ...(values['learn-checks'] ? { learnChecks: true } : {}),
  });
  if (values.tapes && external.length) {
    // lines no fix or instruction in the world matches: review them by hand for paraphrases
    for (const a of external) {
      const counts = new Map<string, number>();
      for (const r of (result.records[a] ?? []).flat())
        for (const x of r.items) if (x.text) counts.set(x.text, (counts.get(x.text) ?? 0) + 1);
      const lines = [...counts].sort((x, y) => y[1] - x[1]).map(([t, n]) => `${n}\t${t}`);
      writeFileSync(join(values.tapes, `unrecognized-${a}.txt`), `${lines.join('\n')}\n`);
    }
  }
  const { records: _, ...summary } = result;
  const v2 = values.v2 ? v2Report(result) : undefined;
  console.log(
    values.json
      ? JSON.stringify({ ...summary, ...(v2 ? { v2 } : {}) }, null, 2)
      : renderBench(result) + (v2 ? `\n${renderV2(v2)}` : ''),
  );
  if (values.snapshots) {
    const at = values.snapshots.split(',').map((x) => Number(x.trim()));
    if (at.some((x) => !Number.isInteger(x) || x < 0)) fail('--snapshots takes session counts');
    const snaps = await runSnapshots(
      {
        arms: arms.filter((a) => typeof a === 'string' || !external.length),
        seeds,
        days,
        compliance: preset,
        world,
        ...(values.cap ? { cap: V2_CAP } : {}),
      },
      at,
    );
    console.log(renderSnapshots(snaps));
  }
} else if (cmd === 'why') {
  const id = positionals[1] ?? fail('usage: twice why <id>');
  const ledger = openLedger();
  try {
    const w = why(ledger.db, id, new Date().toISOString());
    if (w.kind === 'unknown') fail(`no lesson, policy or fact with id ${id}`);
    console.log(values.json ? JSON.stringify(w, null, 2) : renderWhy(w));
  } finally {
    ledger.close();
  }
} else if (cmd !== 'scan') {
  const ledger = openLedger();
  try {
    if (cmd === 'ingest') {
      const root = values.path ?? defaultRoot();
      const { files, added } = await ingest(ledger, root, values.path === undefined);
      const derived = deriveIncremental(ledger);
      console.log(
        `ingested ${added} new events from ${files} transcripts; re-derived ${derived} sessions`,
      );
    } else if (cmd === 'rebuild') {
      console.log(`rebuilt ${rebuild(ledger)} sessions`);
    }
    // New lessons must reach the PreToolUse fast path now, not at the next Stop.
    if (cmd !== 'stats') writeSnapshot(ledger.db, dirname(defaultLedgerPath()));
    console.log(renderStats(stats(ledger)));
  } finally {
    ledger.close();
  }
} else {
  const root = values.path ?? defaultRoot();
  try {
    const result = await scan({ root, minSessions: int(values['min-sessions'], 'min-sessions') });
    console.log(
      values.json
        ? renderJson(result)
        : renderText(result, { share: values.share, top: int(values.top, 'top') }),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') fail(`no transcripts found at ${root}`);
    throw e;
  }
}

/** Backfill Claude Code, Codex, Gemini CLI, Muse Code, Hermes Agent and OpenClaw logs: one transaction per file; the ledger dedupes by
 * canonical id. A missing root is skipped; all missing is an error. */
async function ingest(
  ledger: Ledger,
  root: string,
  discoverDefaults: boolean,
): Promise<{ files: number; added: number }> {
  const seen = new Set<string>();
  const now = new Date().toISOString();
  const missing = (e: unknown) =>
    (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : Promise.reject(e);
  const cc = await findTranscripts(root).catch(missing);
  const codex = discoverDefaults ? await findRollouts(defaultCodexRoot()).catch(missing) : [];
  const gemini = discoverDefaults
    ? await findGeminiSessions(defaultGeminiRoot()).catch(missing)
    : [];
  const muse = discoverDefaults ? await findMuseSessions(defaultMuseRoot()).catch(missing) : [];
  const hermes = discoverDefaults ? await findHermesDbs() : [];
  const openclaw = discoverDefaults ? await findOpenclawDbs() : [];
  const dbs = hermes.length + openclaw.length;
  if (!cc.length && !codex.length && !gemini.length && !muse.length && !dbs) {
    fail(
      discoverDefaults
        ? `no transcripts found at ${root}, ${defaultCodexRoot()}, ${defaultGeminiRoot()}, ${defaultMuseRoot()}, ${defaultHermesDb()} or ${openclawState()}`
        : `no transcripts found at ${root}`,
    );
  }
  let added = 0;
  // ponytail: re-reads every log on each run; skip unchanged files by size/mtime once slow.
  for (const [files, parse] of [
    [cc, parseTranscript],
    [codex, parseRollout],
    [gemini, parseGeminiSession],
    [muse, parseMuseSession],
  ] as const) {
    for (const file of files) {
      added += ledger.append(parse(file, await readFile(file, 'utf8'), seen).events, { now });
    }
  }
  for (const file of hermes) {
    added += ledger.append(parseHermesDb(file, undefined, seen).events, { now });
  }
  for (const file of openclaw) {
    added += ledger.append(parseOpenclawDb(file, undefined, seen).events, { now });
  }
  return { files: cc.length + codex.length + gemini.length + muse.length + dbs, added };
}

function renderStats(s: Stats): string {
  const list = (r: Record<string, number>) =>
    Object.entries(r)
      .map(([k, n]) => `${k} ${n}`)
      .join(', ') || 'none';
  return [
    `events ${s.events}, sessions ${s.sessions}, episodes ${s.episodes}, incidents ${s.incidents}`,
    `incidents by resolution: ${list(s.byResolution)}`,
    `incidents by safety: ${list(s.bySafety)}`,
  ].join('\n');
}
