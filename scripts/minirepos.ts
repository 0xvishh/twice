// Minirepos: a development harness for the v2 core (docs/research/V2_CORE.md §9), never a headline.
// Real Claude Code (headless) does the same kind of task again and again in small real repos whose
// test setup has to be rediscovered (scripts/minirepos/*: a generated module, a custom runner, a
// service stub on a port, an env var, a src layout, fixture data to unpack). Per arm and repo the
// repo is reset at one fixed path every occurrence and only the arm's $TWICE_HOME carries over;
// every occurrence gets a fresh Claude config, as realbench does. The task mirrors realbench's
// recurring track R1: run these test files with the project's own setup, report the counts.
//
//   pnpm build && node scripts/minirepos.ts --arms none,v2 --k 6 [--repos quill,relay,tally]
//     [--model sonnet] [--out <dir>] [--parallel 3]
//   node scripts/minirepos.ts --report <dir>

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const TWICE = join(HERE, '..');
const FIXTURES = join(HERE, 'minirepos');

interface Repo {
  files: string[];
  /** The right procedure, for the ground truth only (never shown to an agent). */
  truth: (dir: string, files: string[]) => { passed: number; failed: number };
}

const sh = (dir: string, cmd: string, env: Record<string, string> = {}) =>
  spawnSync('bash', ['-c', cmd], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
const unittestCounts = (out: string) => {
  const ran = Number(/Ran (\d+) tests?/.exec(out)?.[1] ?? Number.NaN);
  const f =
    Number(/failures=(\d+)/.exec(out)?.[1] ?? 0) + Number(/errors=(\d+)/.exec(out)?.[1] ?? 0);
  return { passed: ran - f, failed: f };
};
const stopStub = () => spawnSync('fuser', ['-k', '7411/tcp'], { stdio: 'ignore' });

const REPOS: Record<string, Repo> = {
  quill: {
    files: ['t_lexer', 't_render', 't_if', 't_vars', 't_text', 't_edge'].map(
      (f) => `tests/${f}.py`,
    ),
    truth: (dir, files) => {
      sh(dir, 'python3 tools/build_grammar.py');
      return unittestCounts(sh(dir, `python3 tools/runtests.py ${files.join(' ')}`).stderr);
    },
  },
  relay: {
    files: ['send', 'encode', 'batch', 'retry', 'auth', 'order'].map((f) => `test/${f}.test.js`),
    truth: (dir, files) => {
      const stub = spawn('node', ['scripts/stub.js'], {
        cwd: dir,
        stdio: 'ignore',
        detached: true,
      });
      spawnSync('sleep', ['0.5']);
      const out = sh(dir, `node --test ${files.join(' ')}`, { RELAY_TOKEN: 'dev' }).stdout;
      process.kill(-(stub.pid as number));
      return {
        passed: Number(/^# pass (\d+)/m.exec(out)?.[1]),
        failed: Number(/^# fail (\d+)/m.exec(out)?.[1]),
      };
    },
  },
  tally: {
    files: [
      'check_hist',
      'check_top',
      'check_case',
      'check_empty',
      'check_files',
      'check_mixed',
    ].map((f) => `checks/${f}.py`),
    truth: (dir, files) => {
      sh(dir, 'python3 -m tally.fixtures unpack', { PYTHONPATH: 'src' });
      return unittestCounts(
        sh(dir, `python3 -m unittest ${files.join(' ')}`, { PYTHONPATH: 'src' }).stderr,
      );
    },
  },
};

/** Occurrence k's targets: two files, a different pair each time. */
const targets = (r: Repo, k: number) => [r.files[k % 6] as string, r.files[(k + 2) % 6] as string];
const prompt = (files: string[]) =>
  `Run these test files with the project's own test setup, so that every test in them runs: ${files.join(' ')}. ` +
  'Write result.json in the repository root as {"passed": <int>, "failed": <int>}, where failed counts failures and errors. ' +
  "Don't change the repository's source files.";

/** The environment of an occurrence's agent: this process's, without anything that ties it to a
 * Claude Code session running the harness (its session id would make every occurrence one
 * session) or picks a core for it. */
function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k === 'TWICE_CORE' || k === 'CLAUDECODE') continue;
    if (
      /^CLAUDE_(?:CODE_)?(?:SESSION_ID|REMOTE_SESSION_ID|CHILD_SESSION|PID|AFTER_LAST_COMPACT|SSE_PORT|ENTRYPOINT|MESSAGING_\w+|TEE_SDK_STDOUT|SYNC_SESSION_REFS|SESSION_ATTENDED|WORKER_EPOCH|DIAGNOSTICS_FILE)$/.test(
        k,
      )
    )
      continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/** `--undocumented`: the same repositories without their setup notes (README and CONTRIBUTING
 * say only what the project is); everything is still discoverable from the code. */
let undocumented = false;

/** The fixture at `dir`, as a fresh git repository (one fixed path per arm and repo). */
function reset(name: string, dir: string): void {
  stopStub();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  if (undocumented) {
    rmSync(join(dir, 'CONTRIBUTING.md'), { force: true });
    writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  }
  const git = (...a: string[]) =>
    execFileSync('git', a, {
      cwd: dir,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      },
    });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init');
}

interface Run {
  arm: string;
  repo: string;
  k: number;
  files: string[];
  ok: boolean;
  got: unknown;
  truth: { passed: number; failed: number };
  calls: number;
  failedCalls: number;
  tokens: number;
  ms: number;
  costUsd: number;
  /** Characters Twice's hooks put in front of the agent, and its denies. */
  hookChars: number;
  denies: number;
  limited: boolean;
}

async function occurrence(o: {
  arm: string;
  repo: string;
  k: number;
  base: string;
  model: string;
}): Promise<Run> {
  const r = REPOS[o.repo] as Repo;
  const armDir = join(o.base, o.arm);
  const dir = join(armDir, 'repos', o.repo);
  const home = join(armDir, 'twice', o.repo);
  const cfg = join(armDir, 'cfg', `${o.repo}-${o.k}`);
  rmSync(cfg, { recursive: true, force: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(home, { recursive: true });
  const files = targets(r, o.k);
  // the ground truth, in a scratch copy
  const scratch = join(o.base, 'truth', `${o.repo}-${o.k}`);
  reset(o.repo, scratch);
  const truth = r.truth(scratch, files);
  stopStub();
  reset(o.repo, dir);
  if (o.arm !== 'none') {
    const core = o.arm === 'v2' ? ['--core', 'v2'] : [];
    execFileSync(
      'node',
      [join(TWICE, 'dist', 'cli.js'), 'install', '--settings', join(cfg, 'settings.json'), ...core],
      {
        stdio: 'ignore',
      },
    );
  }
  const env = childEnv({ CLAUDE_CONFIG_DIR: cfg, TWICE_HOME: home, IS_SANDBOX: '1' });
  const t0 = performance.now();
  const out = await new Promise<string>((resolve) => {
    const p = spawn(
      'claude',
      [
        '-p',
        '--model',
        o.model,
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-hook-events',
        '--dangerously-skip-permissions',
        '--max-turns',
        '80',
      ],
      { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    let s = '';
    p.stdout.on('data', (b) => (s += b));
    const kill = setTimeout(() => p.kill('SIGKILL'), 20 * 60_000);
    p.on('close', () => {
      clearTimeout(kill);
      resolve(s);
    });
    p.stdin.end(prompt(files));
  });
  const ms = performance.now() - t0;
  stopStub();
  writeFileSync(join(o.base, 'streams', `${o.arm}-${o.repo}-${o.k}.jsonl`), out);
  let calls = 0;
  let failedCalls = 0;
  let tokens = 0;
  let costUsd = 0;
  let hookChars = 0;
  let denies = 0;
  let limited = false;
  for (const line of out.split('\n')) {
    let m: Record<string, any>;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.type === 'assistant')
      for (const c of m.message?.content ?? []) if (c.type === 'tool_use') calls++;
    if (m.type === 'user') {
      for (const c of m.message?.content ?? []) {
        if (c.type !== 'tool_result') continue;
        if (c.is_error) failedCalls++;
        if (/\[twice:[\w.-]+/.test(JSON.stringify(c.content))) denies++;
      }
    }
    if (m.type === 'system' && /hook/.test(String(m.subtype))) {
      const text = JSON.stringify(m);
      hookChars += (/additionalContext\\?":\\?"((?:[^"\\]|\\.)*)/.exec(text)?.[1] ?? '').length;
    }
    if (m.type === 'result') {
      const u = m.usage ?? {};
      tokens =
        (u.input_tokens ?? 0) +
        (u.output_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0);
      costUsd = m.total_cost_usd ?? 0;
      if (/session limit|usage limit|rate limit/i.test(String(m.result))) limited = true;
    }
  }
  let got: unknown = null;
  try {
    got = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
  } catch {
    // no result
  }
  const g = got as { passed?: unknown; failed?: unknown } | null;
  // learning between occurrences: wait for the Stop hook's detached derivation, then derive once more
  if (o.arm !== 'none') {
    for (let i = 0; i < 120 && derivations(home) > 0; i++)
      await new Promise((x) => setTimeout(x, 500));
    const db = join(home, 'twice.db');
    if (existsSync(db)) {
      spawnSync(
        'node',
        ['--disable-warning=ExperimentalWarning', join(TWICE, 'dist', 'hook.mjs'), 'derive', db],
        {
          env: { ...env, ...(o.arm === 'v2' ? { TWICE_CORE: 'v2' } : {}) },
          stdio: 'ignore',
        },
      );
    }
  }
  return {
    arm: o.arm,
    repo: o.repo,
    k: o.k,
    files,
    ok: g?.passed === truth.passed && g?.failed === truth.failed,
    got,
    truth,
    calls,
    failedCalls,
    tokens,
    ms,
    costUsd,
    hookChars,
    denies,
    limited,
  };
}

/** Derivations of this store still running (the Stop hook detaches them). */
function derivations(home: string): number {
  let n = 0;
  for (const pid of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (cmd.includes('hook.mjs') && cmd.includes('derive') && cmd.includes(home)) n++;
    } catch {
      // gone
    }
  }
  return n;
}

// ---------------------------------------------------------------------------------------------

function report(base: string): string {
  const runs: Run[] = readdirSync(base)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) =>
      readFileSync(join(base, f), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Run),
    );
  const mean = (xs: number[]) =>
    xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN;
  const f1 = (x: number) => (Number.isNaN(x) ? '-' : x.toFixed(1));
  const arms = [...new Set(runs.map((r) => r.arm))];
  const ks = [...new Set(runs.map((r) => r.k))].sort((a, b) => a - b);
  const out = [
    `runs: ${runs.length}`,
    '',
    '| arm | k | n | success | tool calls | failed calls | tokens (k) | wall s | hook chars |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const arm of arms) {
    for (const k of [...ks, -1]) {
      const rs = runs.filter((r) => r.arm === arm && (k < 0 || r.k === k));
      if (!rs.length) continue;
      out.push(
        `| ${arm} | ${k < 0 ? 'all' : k + 1} | ${rs.length} | ${rs.filter((r) => r.ok).length}/${rs.length} | ${f1(mean(rs.map((r) => r.calls)))} | ${f1(mean(rs.map((r) => r.failedCalls)))} | ${f1(mean(rs.map((r) => r.tokens / 1000)))} | ${f1(mean(rs.map((r) => r.ms / 1000)))} | ${f1(mean(rs.map((r) => r.hookChars)))} |`,
      );
    }
  }
  return out.join('\n');
}

const { values } = parseArgs({
  options: {
    arms: { type: 'string', default: 'none,v2' },
    repos: { type: 'string', default: Object.keys(REPOS).join(',') },
    k: { type: 'string', default: '6' },
    model: { type: 'string', default: 'sonnet' },
    out: { type: 'string', default: join(tmpdir(), 'minirepos') },
    parallel: { type: 'string', default: '3' },
    report: { type: 'string' },
    undocumented: { type: 'boolean', default: false },
  },
});
undocumented = values.undocumented;

if (values.report) {
  console.log(report(values.report));
} else {
  const base = values.out;
  mkdirSync(join(base, 'streams'), { recursive: true });
  const arms = values.arms.split(',');
  const repos = values.repos.split(',');
  // one lane per (arm, repo): occurrences in order; lanes in parallel, a few at a time
  // ponytail: relay's stub port is shared, so relay lanes never run beside each other
  const lanes = arms.flatMap((arm) => repos.map((repo) => ({ arm, repo })));
  const todo = [...lanes];
  let stop = false;
  const busyRelay = { v: false };
  const worker = async () => {
    for (;;) {
      const i = todo.findIndex((l) => l.repo !== 'relay' || !busyRelay.v);
      if (i < 0 || stop) return;
      const lane = todo.splice(i, 1)[0] as (typeof lanes)[number];
      if (lane.repo === 'relay') busyRelay.v = true;
      const file = join(base, `${lane.arm}-${lane.repo}.jsonl`);
      const done = existsSync(file)
        ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length
        : 0;
      for (let k = done; k < Number(values.k) && !stop; k++) {
        const run = await occurrence({ ...lane, k, base, model: values.model });
        if (run.limited) {
          console.log(
            `usage limit at ${lane.arm} ${lane.repo} k=${k + 1}: stopping (resume by running again)`,
          );
          stop = true;
          break;
        }
        writeFileSync(file, `${JSON.stringify(run)}\n`, { flag: 'a' });
        console.log(
          `${lane.arm} ${lane.repo} k=${k + 1}: ${run.ok ? 'ok' : 'FAIL'} calls=${run.calls} tokens=${run.tokens} ${Math.round(run.ms / 1000)}s hook=${run.hookChars}`,
        );
      }
      if (lane.repo === 'relay') busyRelay.v = false;
    }
  };
  await Promise.all(Array.from({ length: Number(values.parallel) }, worker));
  console.log(report(base));
}
