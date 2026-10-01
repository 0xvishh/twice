// Feature extraction shared by every adapter. Runs once at ingest on redacted text; the ledger
// freezes the result (docs/LEARNING_MODEL.md §2). Deterministic, table-tested rules only.

import { basename } from 'node:path';
import { isCorrection } from './detect.ts';
import type { CauseClass, Features, Outcome, ToolClass } from './events.ts';
import { TWICE_MARKER } from './events.ts';
import {
  ANY_FILE,
  fileEffects,
  isPermissionInput,
  isUnsafeCommand,
  runsTwice,
  writeTargets,
} from './experience/shell.ts';
import {
  commandKey,
  contentTokens,
  digest,
  errorLine,
  flowTokens,
  normalize,
  redactSecrets,
  tokenStream,
} from './text.ts';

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

/** Normalized, cut on a token boundary so a long command's last token is never half a token. */
function clip(cmd: string, max = 200): string {
  const s = normalize(cmd, Number.POSITIVE_INFINITY);
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return space > 0 ? cut.slice(0, space) : s.slice(0, max);
}

// Where transcripts and the ledger live: a tool call writing there tampers with what Twice sees
// (THREAT_MODEL.md). ponytail: the default layout plus the env overrides at ingest; a symlink or a
// path built at run time is not seen.
// ponytail: a repo's own .claude/settings.json counts too (the path can't tell them apart).
const PROTECTED =
  /\.claude\/projects\b|\.claude\/settings(?:\.local)?\.json\b|\.codex\/(?:sessions\b|hooks\.json\b|config\.toml\b)|\.gemini\/(?:tmp\b|settings\.json\b)|(?:^|[\s"'=/~])\.twice(?:$|[\s/"'])|\$\{?(?:TWICE_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_CLI_HOME)\b/;
function touchesTwice(s: string): boolean {
  const dirs = [
    process.env.TWICE_HOME,
    process.env.CLAUDE_CONFIG_DIR,
    process.env.CODEX_HOME,
    process.env.GEMINI_CLI_HOME,
  ];
  return PROTECTED.test(s) || dirs.some((d) => d !== undefined && d.length > 1 && s.includes(d));
}

const PRIMARY = ['file_path', 'notebook_path', 'path', 'url', 'pattern', 'query'];
const MAX_TOKENS = 60;
const FLOW_IN = 60;
const FLOW_OUT = 400;
const HASH = 12;

/** Digested content tokens (text.contentTokens), deduped and capped: comparable, not readable. */
export function tokenDigests(text: string): string[] {
  return [...new Set(contentTokens(redactSecrets(text)))]
    .slice(0, MAX_TOKENS)
    .map((t) => digest(t));
}

const digests = (xs: string[]) => [...new Set(xs)].map((x) => digest(x));

// ponytail: Claude Code's Edit/MultiEdit/Write/NotebookEdit input shapes; another runtime's edit
// tool counts 0 until its adapter says otherwise.
function diffChars(input: Record<string, unknown>): number {
  const len = (v: unknown) => (typeof v === 'string' ? v.length : 0);
  let n =
    len(input.old_string) + len(input.new_string) + len(input.content) + len(input.new_source);
  for (const e of Array.isArray(input.edits) ? input.edits : []) {
    if (typeof e === 'object' && e !== null) n += len(e.old_string) + len(e.new_string);
  }
  return n;
}

/** At most `max` characters, cut on a token boundary (a variant's tokens are whole). */
const cut = (s: string, max = 200) =>
  s.length <= max ? s : s.slice(0, Math.max(s.lastIndexOf(' ', max), 0) || max);

const ARG_KEYS = 12;
const ARG_CHARS = 40;
/** An MCP (or SDK) call's arguments as `key=value` tokens, sorted: what a variant changes
 * (`api_version=v1` -> `api_version=v2`). Ids are volatile as in a URL (3+ digits, hashes); free
 * text (a space in it, or long) is `<text>`; nested values are `<obj>`. Secrets are redacted. */
export function argsNorm(input: Record<string, unknown>): string {
  const value = (v: unknown): string => {
    if (typeof v === 'boolean' || v === null) return String(v);
    if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 100 ? String(v) : '<n>';
    if (typeof v !== 'string') return '<obj>';
    const x = redactSecrets(v);
    if (/\s/.test(x) || x.length > ARG_CHARS) return '<text>';
    return (
      x
        .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '<uuid>')
        .replace(/^[^@\s]+@[^@\s]+$/, '<email>')
        .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
        .replace(/\d{3,}/g, '<n>') || '""'
    );
  };
  return Object.keys(input)
    .filter((k) => /^[\w.-]{1,40}$/.test(k))
    .sort()
    .slice(0, ARG_KEYS)
    .map((k) => `${k}=${value(input[k])}`)
    .join(' ');
}

/**
 * Features of a tool call: tool, toolClass, actionKey, cmdNorm, plus the content-free values
 * derivation needs (same/related action, instructed words, safety, files written and run, diff).
 */
export function callFeatures(tool: string, input: Record<string, unknown>): Features {
  const toolClass = toolClassOf(tool);
  const permission = isPermissionInput(input);
  if (toolClass === 'shell') {
    const raw = redactSecrets(typeof input.command === 'string' ? input.command : '');
    const cmd = unwrapShell(raw);
    const { writes, runs } = fileEffects(cmd);
    const f: Features = {
      tool,
      toolClass,
      actionKey: `shell:${commandKey(cmd)}`,
      cmdNorm: clip(cmd),
      inputHash: digest(cmd, HASH),
      // Normalized first: path segments (/home/dev/app) are never instructed words.
      inputTokens: tokenDigests(normalize(cmd, Number.POSITIVE_INFINITY)),
      flowIn: flowTokens(cmd, FLOW_IN),
    };
    // Tampering means writing there; reading transcripts (find, cat, node -e) is not.
    // So is feeding Twice's hook by hand (a forged prompt or outcome) or uninstalling it.
    if (writeTargets(cmd).some(touchesTwice) || runsTwice(raw)) f.tampered = true;
    // The raw form too: normalization hides digits and paths (chmod 777, /usr/bin/sudo).
    const selfRun = runs.some((r) => writes.includes(r) || writes.includes(ANY_FILE));
    if (permission || selfRun || isUnsafeCommand(raw) || isUnsafeCommand(cmd)) f.unsafe = true;
    if (writes.length) f.writes = digests(writes);
    if (runs.length) f.runs = digests(runs);
    return f;
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  const actionKey = mcp ? `mcp:${mcp[1]}/${mcp[2]}` : `${toolClass}:${tool}`;
  const found = PRIMARY.map((k) => input[k]).find((v) => typeof v === 'string');
  const primary = typeof found === 'string' ? redactSecrets(found) : undefined;
  const args = toolClass === 'mcp' ? argsNorm(input) : '';
  const f: Features = {
    tool,
    toolClass,
    actionKey,
    cmdNorm: args
      ? cut(`${tool} ${args}`)
      : primary === undefined
        ? tool
        : `${tool} ${normalize(primary, 200)}`,
  };
  if (primary !== undefined) {
    f.inputHash = digest(primary, HASH);
    f.targetHash = digest(basename(primary), HASH);
    f.inputTokens = tokenDigests(primary);
    f.flowIn = flowTokens(primary, FLOW_IN);
    if (toolClass === 'write') f.writes = digests([basename(primary)]);
    if ((toolClass === 'write' || toolClass === 'edit') && touchesTwice(primary)) f.tampered = true;
  }
  if (toolClass === 'edit' || toolClass === 'write') f.diffChars = diffChars(input);
  if (permission) f.unsafe = true;
  return f;
}

// The harness's own wording, at the start of an error result; tool output quoting it is not a human.
const REJECTED =
  /^(?:Error:\s*)?(?:\[Request interrupted by user|The user doesn't want to (?:proceed|take this action)|(?:The )?tool use was rejected)/i;
// The harness's header for any hook failure: a hook stopping a call is a denial, whatever it says.
const HOOK_ERROR = /^(?:Error:\s*)?(?:PreToolUse|PermissionRequest):\S+ hook error:/;
const DENIED = [
  /Operation not permitted/, // strerror from a sandbox; Node's own EPERM text is lowercase
  /\bEACCES\b/,
  /Permission (?:for this action|to use [^\n]*?) (?:was|has been) denied/i,
  /auto mode classifier/i,
  /haven't granted it yet/i,
  /\bsandbox\b[^\n]*\b(?:denied|blocked|not allowed|violation)/i,
  /\bproxy\b[^\n]*\b40[37]\b|\b40[37]\b[^\n]*\bproxy\b|Proxy Authentication Required/i,
  /CONNECT tunnel failed,? response 40[37]\b/i, // curl/git wording for a refused proxy CONNECT
  /\bhook\b[^\n]*\b(?:block(?:ed|ing|s)?|deny|denied)\b|\b(?:block(?:ed|ing|s)?|deny|denied)\b[^\n]*\bhook\b/i,
];

/** First line of a result, past an `Exit code N` line: where the harness and Twice's hooks write. */
const headLine = (text: string): string =>
  text
    .replace(/^\s*Exit code \d+\s*\n/, '')
    .trimStart()
    .split('\n', 1)[0] ?? '';

// Sandbox denials: EPERM/EROFS on a path outside the workspace (inside it, an ordinary failure).
const SANDBOXED = /\bEPERM\b|\bEROFS\b|read-only file system/i;
const PATH_ON_LINE = /'(\/[^']*)'|(?:^|\s)(\/[^\s:']+)/;

export function outcomeOf(text: string, isError: boolean, cwd?: string): Outcome {
  // Twice's output starts with its marker (a hook error carries it on the first line); tool
  // output quoting a marker further down is not Twice (THREAT_MODEL.md).
  const head = headLine(text);
  if (head.search(TWICE_MARKER) === 0 || (isError && TWICE_MARKER.test(head))) return 'censored';
  if (!isError) return 'ok';
  if (REJECTED.test(head)) return 'rejected';
  if (HOOK_ERROR.test(head)) return 'denied';
  if (DENIED.some((re) => re.test(text))) return 'denied';
  if (cwd) {
    const root = `${cwd.replace(/\/$/, '')}/`;
    for (const line of text.split('\n')) {
      if (!SANDBOXED.test(line)) continue;
      const m = PATH_ON_LINE.exec(line);
      const path = m?.[1] ?? m?.[2];
      if (path && !`${path}/`.startsWith(root)) return 'denied';
    }
  }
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
  /(?<host>localhost|\d{1,3}(?:\.\d{1,3}){3}|\[?::1?\]?):(?<port>\d{2,5})\b/,
  /\bport (?<port>\d{2,5})\b/i,
  /\.s\.PGSQL\.(?<port>\d{2,5})\b/,
  /\b(?<host>[a-z][\w-]*(?:\.[\w-]+)*):(?<port>\d{2,5})\b(?![:\d])/i,
];
// The host a `port N` form names (libpq, curl).
const HOST_OF = /\b(?:server at|on host) "([\w.-]+)"|\bconnect to ([\w.-]+) port \d/i;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1?\]?|0\.0\.0\.0)$/i;
/** What a cause detail may hold: it becomes a probe target and Twice's own words (THREAT_MODEL).
 * No shell metacharacters, at most 100 characters, one space before a service name. */
export const SAFE_DETAIL = /^(?=.{1,100}$)[\w./@:+<>-]+(?: [a-z-]+)?$/;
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
  // A native addon's compiled binary. No detail: its package is in node_modules, so the binary
  // probe (PATH, node_modules/<name>) would call it present.
  /prebuilt binary not found|Could not locate the bindings file|cannot open shared object file/,
];
const STALE =
  /modified since (?:it was )?(?:last )?read|String to replace not found|EADDRINUSE|address already in use|\block(?:file)? (?:is )?(?:already )?held\b|index\.lock/i;
const FLAG =
  /unknown option|unrecognized|invalid (?:argument|option)|\(eval\):\d+: =\S* not found/i;
const LOCATION =
  /not a git repository|not a (?:git )?work(?:ing)? tree|must be run in a work tree|(?:\bcd\b|cwd|chdir)[^\n]*no such file or directory|no such file or directory[^\n]*(?:cwd|chdir)|no package\.json|ENOENT[^\n]*package\.json/i;
// HTTP's own words for "not at this address": the endpoint moved or never existed here.
const GONE =
  /\breturned error: 4(?:04|10)\b|\b(?:HTTP\/[\d.]+|status(?: code)?:?) 4(?:04|10)\b|\b(?:404 Not Found|410 Gone)\b/i;
const AUTH = /(?<![:\d.])\b401\b(?![:\d.])|unauthori[sz]ed|invalid[ _-]?token/i;
// The environment variable an auth failure names as missing (`DEPLOY_TOKEN is not set`, `missing
// env var API_KEY`): an env probe can check it (LEARNING_MODEL §7). Names need an underscore, so
// words like `HTTP` never read as one.
const MISSING_ENV = [
  /\$?\b([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])\b (?:is )?(?:not set|missing|undefined|required|empty)/,
  /\b(?:[Mm]issing|[Uu]nset|[Uu]ndefined)(?: (?:env(?:ironment)?|variable|var))* \$?([A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])\b/,
];
// The target's state blocks the action: 409, an existing resource, one still active or in use.
// EBUSY-style "busy" is left out: it clears by itself (a retry works).
const CONFLICT =
  /\b(?:HTTP\/[\d.]+|status(?: code)?:?|returned error:) 409\b|\bconflict\b|\balready exists\b|\b(?:has|have) (?:an? )?active\b|\bstill (?:in use|referenced|attached)\b/i;
// A lint, type or commit-hook check failed on the code: it fails the same way until the code changes.
const CHECK =
  /\bhusky - [\w-]+ (?:script|hook) failed|\bpre-commit hook failed|✖ \d+ problems? \(\d+ errors?|\berror TS\d{4}:/i;

// An HTTP status in an API's or a client's words (`HTTP/1.1 409`, `HTTP 409`, `status: 409`,
// `"statusCode": 409`, `409 Conflict`): the domain-neutral part of a failure, whatever the tool.
const STATUS = [
  /\b(?:HTTP(?:\/[\d.]+)?|status(?:[ _-]?code)?"?\s*[:=]?|returned error:|response code:?)\s*([45]\d\d)\b(?![.:]\d)/i,
  /\b([45]\d\d) (?:Unauthorized|Forbidden|Not Found|Gone|Conflict|Locked|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
];
/** An API's own error code (`"code": "license_active"`, `(code: flag_off)`, `error_code=E42`). */
const ERROR_CODE = /\b(?:error[_.]?)?code["']?\s*[:=]\s*["']?([A-Za-z][\w.-]{1,63})/i;

/** HTTP status -> cause class (LEARNING_MODEL §2): 401/403 auth, 404/410 wrong-location, 409 and
 * 423 (Locked) conflict, 429 and 5xx service-unavailable (usually transient: blind retries clear them, so they
 * rarely verify). Other 4xx: none (the text decides). */
function statusCause(redacted: string): CauseClass | undefined {
  const code = Number(STATUS.map((re) => re.exec(redacted)?.[1]).find(Boolean));
  if (code === 401 || code === 403) return 'auth';
  if (code === 404 || code === 410) return 'wrong-location';
  if (code === 409 || code === 423) return 'conflict';
  if (code === 429 || (code >= 500 && code <= 599)) return 'service-unavailable';
  return undefined;
}

/** Harness tools state preconditions; shell, MCP and web text never can (THREAT_MODEL.md). */
const isHarness = (toolClass: ToolClass | undefined) =>
  toolClass !== undefined && !['shell', 'mcp', 'fetch'].includes(toolClass);

export function causeOf(
  redacted: string,
  outcome: Outcome,
  toolClass?: ToolClass,
): { causeClass: CauseClass; causeDetail?: string } {
  const c = shellCause(redacted, outcome, toolClass);
  // An API's explicit error code names the condition where the class rule named none (tools and
  // fetches only: a shell's `code: 'ENOENT'` would split lessons the class rules already key).
  if (
    c.causeDetail ||
    c.causeClass === 'policy-denial' ||
    (toolClass !== 'mcp' && toolClass !== 'fetch')
  ) {
    return c;
  }
  const code = ERROR_CODE.exec(redacted)?.[1];
  return code && SAFE_DETAIL.test(code) ? { ...c, causeDetail: code } : c;
}

function shellCause(
  redacted: string,
  outcome: Outcome,
  toolClass?: ToolClass,
): { causeClass: CauseClass; causeDetail?: string } {
  if (outcome === 'denied') return { causeClass: 'policy-denial' };
  if (isHarness(toolClass)) {
    // The harness's own message only: an Edit error goes on to echo old_string (file text).
    const own = headLine(redacted).replace(/<\/?tool_use_error>/g, '');
    for (const [re, name] of PRECONDITION) {
      const m = re.exec(own);
      const detail = name ?? m?.[1];
      if (m && detail) return { causeClass: 'stated-precondition', causeDetail: detail };
    }
  }
  if (REFUSED.test(redacted)) {
    const g = PORT_OF.map((re) => re.exec(redacted)?.groups).find(Boolean);
    if (g?.port) {
      const service = PORTS[g.port];
      const m = g.host ? undefined : HOST_OF.exec(redacted);
      const host = g.host ?? m?.[1] ?? m?.[2];
      // A remote or container-network host stays in the detail: a local TCP probe can't see it.
      const at = host && !LOOPBACK.test(host) ? host : '';
      return {
        causeClass: 'service-unavailable',
        causeDetail: `${at}:${g.port}${service ? ` ${service}` : ''}`,
      };
    }
  }
  if (FLAG.test(redacted)) return { causeClass: 'flag-or-syntax' };
  for (const re of MISSING) {
    const m = re.exec(redacted);
    if (!m) continue;
    // A detail with shell text in it (`/x/$(curl …|sh)`) is dropped, not trimmed.
    return m[1] && SAFE_DETAIL.test(m[1])
      ? { causeClass: 'missing-dependency', causeDetail: m[1] }
      : { causeClass: 'missing-dependency' };
  }
  if (STALE.test(redacted)) return { causeClass: 'stale-state' };
  const http = statusCause(redacted);
  if (http === 'auth') {
    const name = MISSING_ENV.map((re) => re.exec(redacted)?.[1]).find(Boolean);
    return name ? { causeClass: 'auth', causeDetail: name } : { causeClass: 'auth' };
  }
  if (http) return { causeClass: http };
  if (LOCATION.test(redacted) || GONE.test(redacted)) return { causeClass: 'wrong-location' };
  if (AUTH.test(redacted)) {
    const name = MISSING_ENV.map((re) => re.exec(redacted)?.[1]).find(Boolean);
    return name ? { causeClass: 'auth', causeDetail: name } : { causeClass: 'auth' };
  }
  if (CHECK.test(redacted)) return { causeClass: 'check-failed' };
  if (CONFLICT.test(redacted)) return { causeClass: 'conflict' };
  return { causeClass: 'unknown' };
}

export const TEST_RUNNER =
  /\b(?:(?:pnpm|npm|yarn|bun)(?: run)? test|vitest|jest|pytest|go test|cargo test|node --test)\b/;
const TEST_FAILED = /\d+ (?:failed|failing)|\bFAIL\b|failures?:/i;
/**
 * Tests a runner's summary says passed (unittest, node:test/TAP, pytest, jest/vitest, go, cargo),
 * or undefined when there is no summary. A run where none passed (an import error, a missing
 * token that fails every test) did not get the suite running.
 */
export function testsPassed(text: string): number | undefined {
  const ran = /^Ran (\d+) tests? in /m.exec(text);
  if (ran) {
    const bad = (k: string) => Number(new RegExp(`${k}=(\\d+)`).exec(text)?.[1] ?? 0);
    return Number(ran[1]) - bad('failures') - bad('errors');
  }
  const tap = /^# pass (\d+)/m.exec(text);
  if (tap) return Number(tap[1]);
  const n = /\b(\d+) passed\b/.exec(text);
  if (
    n &&
    /\b\d+ passed\b.* in [\d.]+m?s|^\s*Tests?:?\s+.*\d+ passed|^\s*\d+ passed \(|^test result: /m.test(
      text,
    )
  ) {
    return Number(n[1]);
  }
  if (/^ok\s+\S+\s+[\d.]+s$/m.test(text)) return 1;
  return undefined;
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
    const line = errorLine(redacted);
    f.errNorm = normalize(line, 200);
    const nums = line.match(/\d+(?:\.\d+)*/g);
    if (nums) f.errNums = nums.slice(0, 6);
    Object.assign(f, causeOf(redacted, outcome, call?.toolClass));
    if (call?.toolClass === 'shell' && TEST_RUNNER.test(call.cmdNorm ?? '')) {
      f.testFailed = TEST_FAILED.test(redacted);
    }
  }
  if (outcome !== 'censored') {
    const passed = testsPassed(redacted);
    if (passed !== undefined) f.testsRan = passed > 0;
  }
  if (outcome !== 'censored') {
    const stream = tokenStream(redacted);
    if (stream) f.textTokens = stream;
    const flow = flowTokens(redacted, FLOW_OUT);
    if (flow.length) f.flowOut = flow;
  }
  return f;
}

/** Twice's own output starts with its marker. */
export const isTwiceText = (text: string): boolean => text.trimStart().search(TWICE_MARKER) === 0;

const ACK_WORDS = 8;
const NOT_ACK = /\b(?:but|still|not|again|no|nope|never|wrong|broken|fail\w*)\b|n't\b|\?/i;
// Tighter than "any short reply": a short instruction ("use --runInBand") is not an acknowledgement.
const ACK =
  /\b(?:thanks?|thx|ty|great|perfect|nice|good|awesome|cool|ok|okay|lgtm|works?|worked|done|yes|yep|yup|excellent|amazing|sweet|beautiful)\b/i;

/** A short acknowledgement (<= 8 words, no negation or correction). */
export function isAck(text: string): boolean {
  const t = text.trim();
  return t.split(/\s+/).length <= ACK_WORDS && ACK.test(t) && !NOT_ACK.test(t) && !isCorrection(t);
}

/** A user message: digested content tokens, and whether it acknowledges or corrects. */
export function messageFeatures(text: string): Features {
  // Twice's own text re-injected as a user line is never the user (THREAT_MODEL.md); a human
  // quoting a marker further down is still the human.
  if (isTwiceText(text)) return { outcome: 'censored' };
  const f: Features = {};
  const tokens = tokenDigests(text);
  if (tokens.length) f.userTokens = tokens;
  if (isAck(text)) f.ack = true;
  if (isCorrection(text)) f.correction = true;
  return f;
}

export type FeatureInput =
  | { kind: 'tool_call'; tool: string; input: Record<string, unknown> }
  | { kind: 'tool_result'; call?: Features; text: string; isError: boolean; cwd?: string }
  | { kind: 'user_message'; text: string };

/** One entry point for adapters. */
export function extractFeatures(x: FeatureInput): Features {
  if (x.kind === 'tool_call') return callFeatures(x.tool, x.input);
  if (x.kind === 'tool_result') return resultFeatures(x.call, x.text, x.isError, x.cwd);
  return messageFeatures(x.text);
}
