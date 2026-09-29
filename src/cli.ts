#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { defaultRoot } from './adapters/claude-code.ts';
import { renderJson, renderText } from './render.ts';
import { scan } from './scan.ts';

const HELP = `twice: find the mistakes your AI agents keep repeating

Usage: twice scan [options]

Reads your Claude Code transcripts locally (read-only, nothing leaves your machine).

Options:
  --path <dir>         transcripts root (default: ~/.claude/projects)
  --min-sessions <n>   sessions a pattern must appear in (default: 3)
  --top <n>            rows per section (default: 10)
  --share              mask quotes and names so the output can be posted
  --json               machine-readable output, including candidate lessons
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
    version: { type: 'boolean', short: 'v' },
    help: { type: 'boolean', short: 'h' },
  },
});

const fail = (msg: string): never => {
  console.error(`twice: ${msg}`);
  process.exit(1);
};
const int = (s: string, name: string) => {
  const x = Number(s);
  return Number.isInteger(x) && x > 0 ? x : fail(`--${name} must be a positive integer`);
};

if (values.version) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(pkg.version);
} else if (values.help || positionals[0] !== 'scan') {
  console.log(HELP);
  if (!values.help && positionals.length) process.exitCode = 1;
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
