// Feature extraction shared by every adapter. Runs once at ingest on redacted text; the ledger
// freezes the result (docs/LEARNING_MODEL.md §2). Deterministic, table-tested rules only.

import type { CauseClass, Features, Outcome, ToolClass } from './events.ts';
import { TWICE_MARKER } from './events.ts';
import { commandKey, errorLine, normalize, redactSecrets, words } from './text.ts';

const CLASSES: Record<string, ToolClass> = {
  Bash: 'shell',
  Read: 'read',
  NotebookRead: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Write: 'write',
  Grep: 'search',
  Glob: 'search',
  LS: 'search',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
};

export function toolClassOf(tool: string): ToolClass {
  if (/^mcp__.+__./.test(tool)) return 'mcp';
  return Object.hasOwn(CLASSES, tool) ? (CLASSES[tool] as ToolClass) : 'agent_internal';
}

const WRAPPED =
  /^(?:\S*\/)?(?:ba|z|da|k)?sh((?:\s+-{1,2}[a-zA-Z-]+)+)\s+(?:'((?:[^']|'\\'')*)'|"((?:[^"\\]|\\.)*)")$/;

/** `bash -lc 'pnpm test'` -> `pnpm test` (nested wrappers too). */
export function unwrapShell(command: string): string {
  let cmd = command.trim();
  // ponytail: 3 levels of nesting and quoted bodies only; `bash -c ls` (unquoted) stays wrapped.
  for (let i = 0; i < 3; i++) {
    const m = WRAPPED.exec(cmd);
    if (!m || !/(?:^|\s)-[a-zA-Z]*c/.test(m[1] ?? '')) break;
    cmd = (
      m[2] !== undefined
        ? m[2].replaceAll("'\\''", "'")
        : (m[3] ?? '').replace(/\\(["\\$`])/g, '$1')
    ).trim();
  }
  return cmd;
}

const PRIMARY = ['file_path', 'notebook_path', 'path', 'url', 'pattern', 'query'];

/** Features of a tool call: tool, toolClass, actionKey, cmdNorm. */
export function callFeatures(tool: string, input: Record<string, unknown>): Features {
  const toolClass = toolClassOf(tool);
  if (toolClass === 'shell') {
    const cmd = unwrapShell(redactSecrets(typeof input.command === 'string' ? input.command : ''));
    return { tool, toolClass, actionKey: `shell:${commandKey(cmd)}`, cmdNorm: normalize(cmd, 200) };
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  const actionKey = mcp ? `mcp:${mcp[1]}/${mcp[2]}` : `${toolClass}:${tool}`;
  const primary = PRIMARY.map((k) => input[k]).find((v) => typeof v === 'string');
  const cmdNorm = typeof primary === 'string' ? `${tool} ${normalize(primary, 200)}` : tool;
  return { tool, toolClass, actionKey, cmdNorm };
}

const INTERRUPT = '[Request interrupted by user';
const REJECTED = /tool use was rejected|doesn't want to proceed/;
const DENIED = [
  /Operation not permitted/, // strerror from a sandbox; Node's own EPERM text is lowercase
  /\bEACCES\b/,
  /Permission (?:for this action|to use [^\n]*?) (?:was|has been) denied/i,
  /auto mode classifier/i,
  /haven't granted it yet/i,
  /\bsandbox\b[^\n]*\b(?:denied|blocked|not allowed|violation)/i,
  /\bproxy\b[^\n]*\b40[37]\b|\b40[37]\b[^\n]*\bproxy\b|Proxy Authentication Required/i,
  /\bhook\b[^\n]*\b(?:block(?:ed|ing|s)?|deny|denied)\b|\b(?:block(?:ed|ing|s)?|deny|denied)\b[^\n]*\bhook\b/i,
];

export function outcomeOf(text: string, isError: boolean, cwd?: string): Outcome {
  if (TWICE_MARKER.test(text)) return 'censored';
  if (text.includes(INTERRUPT) || REJECTED.test(text)) return 'rejected';
  if (!isError) return 'ok';
  if (DENIED.some((re) => re.test(text))) return 'denied';
  // EPERM on a path outside the workspace is the sandbox; inside it, an ordinary failure.
  const eperm = /\bEPERM\b[^\n]*?'(\/[^']*)'/.exec(text);
  if (eperm && cwd && !`${eperm[1]}/`.startsWith(`${cwd.replace(/\/$/, '')}/`)) return 'denied';
  return 'fail';
}

const PORTS: Record<string, string> = {
  '5432': 'postgresql',
  '3306': 'mysql',
  '6379': 'redis',
  '27017': 'mongodb',
  '9200': 'elasticsearch',
  '5672': 'rabbitmq',
  '3000': 'dev-server',
  '5173': 'dev-server',
  '8080': 'dev-server',
};
const REFUSED =
  /connection[ _]refused|ECONNREFUSED|could not connect|couldn't connect|can't connect/i;
// Most specific first; the generic host form skips stack frames like `node:net:1555:16`.
const PORT_OF = [
  /(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|\[?::1?\]?):(\d{2,5})\b/,
  /\bport (\d{2,5})\b/i,
  /\.s\.PGSQL\.(\d{2,5})\b/,
  /\b[a-z][\w-]*(?:\.[\w-]+)*:(\d{2,5})\b(?![:\d])/i,
];
const PRECONDITION: [RegExp, string?][] = [
  [/\bRead it first\b|\bhas not been read yet\b/i, 'Read'],
  [/\b(?:use|call|run)\s+`?([\w./:-]+)`?\s+(?:tool\s+)?first\b/i],
];
const MISSING: RegExp[] = [
  /command not found: ([^\s'"]+)/,
  /([^\s:'"]+): command not found/,
  /^\S+: (?:line )?\d+: ([^\s:]+): not found$/m,
  /Cannot find (?:module|package) '([^']+)'/,
  /No module named '?([\w.]+)'?/,
  /ModuleNotFoundError/,
];
const STALE =
  /modified since (?:it was )?(?:last )?read|String to replace not found|EADDRINUSE|address already in use|\block(?:file)? (?:is )?(?:already )?held\b|index\.lock/i;
const FLAG =
  /unknown option|unrecognized|invalid (?:argument|option)|\(eval\):\d+: =\S* not found/i;
const LOCATION =
  /not a git repository|not a (?:git )?work(?:ing)? tree|must be run in a work tree|(?:\bcd\b|cwd|chdir)[^\n]*no such file or directory|no such file or directory[^\n]*(?:cwd|chdir)|no package\.json|ENOENT[^\n]*package\.json/i;
const AUTH = /(?<![:\d.])\b401\b(?![:\d.])|unauthori[sz]ed|invalid[ _-]?token/i;

/** Harness tools state preconditions; shell, MCP and web text never can (THREAT_MODEL.md). */
const isHarness = (toolClass: ToolClass | undefined) =>
  toolClass !== undefined && !['shell', 'mcp', 'fetch'].includes(toolClass);

export function causeOf(
  redacted: string,
  outcome: Outcome,
  toolClass?: ToolClass,
): { causeClass: CauseClass; causeDetail?: string } {
  if (outcome === 'denied') return { causeClass: 'policy-denial' };
  if (isHarness(toolClass)) {
    for (const [re, name] of PRECONDITION) {
      const m = re.exec(redacted);
      const detail = name ?? m?.[1];
      if (m && detail) return { causeClass: 'stated-precondition', causeDetail: detail };
    }
  }
  if (REFUSED.test(redacted)) {
    const port = PORT_OF.map((re) => re.exec(redacted)?.[1]).find(Boolean);
    if (port) {
      const service = PORTS[port];
      return {
        causeClass: 'service-unavailable',
        causeDetail: service ? `:${port} ${service}` : `:${port}`,
      };
    }
  }
  if (FLAG.test(redacted)) return { causeClass: 'flag-or-syntax' };
  for (const re of MISSING) {
    const m = re.exec(redacted);
    if (!m) continue;
    return m[1]
      ? { causeClass: 'missing-dependency', causeDetail: m[1].slice(0, 100) }
      : { causeClass: 'missing-dependency' };
  }
  if (STALE.test(redacted)) return { causeClass: 'stale-state' };
  if (LOCATION.test(redacted)) return { causeClass: 'wrong-location' };
  if (AUTH.test(redacted)) return { causeClass: 'auth' };
  return { causeClass: 'unknown' };
}

export const TEST_RUNNER =
  /\b(?:(?:pnpm|npm|yarn|bun)(?: run)? test|vitest|jest|pytest|go test|cargo test|node --test)\b/;
const TEST_FAILED = /\d+ (?:failed|failing)|\bFAIL\b|failures?:/i;
const MAX_SUGGESTED = 10;

/** Commands a text suggests: `backticked` spans and `$ ` lines, normalized. */
export function suggestedCmds(text: string): string[] {
  const found = [
    ...[...text.matchAll(/`([^`\n]{2,200})`/g)].map((m) => m[1] ?? ''),
    ...[...text.matchAll(/^\s*\$ (.+)$/gm)].map((m) => m[1] ?? ''),
  ];
  const cmds = found.map((c) => normalize(unwrapShell(c), 200)).filter(Boolean);
  return [...new Set(cmds)].slice(0, MAX_SUGGESTED);
}

/**
 * Features of a tool result. `call` is the matching call's features (undefined when the call was
 * never seen); they are copied onto the result so derivation can read one row.
 */
export function resultFeatures(
  call: Features | undefined,
  text: string,
  isError: boolean,
  cwd?: string,
): Features {
  const redacted = redactSecrets(text);
  const outcome = outcomeOf(redacted, isError, cwd);
  const f: Features = { ...call, outcome };
  const exit = /^Exit code (\d+)/m.exec(redacted);
  if (exit) f.exitCode = Number(exit[1]);
  if (outcome === 'fail' || outcome === 'denied') {
    f.errNorm = normalize(errorLine(redacted), 200);
    Object.assign(f, causeOf(redacted, outcome, call?.toolClass));
    if (call?.toolClass === 'shell' && TEST_RUNNER.test(call.cmdNorm ?? '')) {
      f.testFailed = TEST_FAILED.test(redacted);
    }
  }
  if (outcome !== 'censored') {
    const cmds = suggestedCmds(redacted);
    if (cmds.length) f.suggestedCmds = cmds;
  }
  return f;
}

const MAX_USER_TOKENS = 60;

/** Content tokens (>= 3 chars, lowercased) of a user message. */
export function userTokens(text: string): string[] {
  return [...words(redactSecrets(text))].filter((w) => w.length >= 3).slice(0, MAX_USER_TOKENS);
}

export type FeatureInput =
  | { kind: 'tool_call'; tool: string; input: Record<string, unknown> }
  | { kind: 'tool_result'; call?: Features; text: string; isError: boolean; cwd?: string }
  | { kind: 'user_message'; text: string };

/** One entry point for adapters. */
export function extractFeatures(x: FeatureInput): Features {
  if (x.kind === 'tool_call') return callFeatures(x.tool, x.input);
  if (x.kind === 'tool_result') return resultFeatures(x.call, x.text, x.isError, x.cwd);
  const tokens = userTokens(x.text);
  return tokens.length ? { userTokens: tokens } : {};
}
