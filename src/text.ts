// Text helpers: secret redaction, signature normalization, command and word similarity.

import { createHash } from 'node:crypto';

const SECRET_NAME =
  '[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_KEY|PRIVATE_KEY)[A-Za-z0-9_]*';
// A quote may be shell-escaped (`bash -c "PASSWORD=\"x\""`); the value stops before `\"`.
const Q = String.raw`\\?["']?`;
const V = String.raw`(?:[^\s'"\\]|\\(?![\s'"]))`;
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // PEM blocks
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, // OpenAI/Anthropic/Stripe-style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  /(?<=:\/\/[^/\s:@]+:)[^@\s/]+(?=@)/g, // URL userinfo: scheme://user:<secret>@host
  new RegExp(`(?<=${SECRET_NAME}=${Q})${V}{3,}`, 'gi'), // DB_PASSWORD=…, NPM_TOKEN=…
  new RegExp(`(?<=\\\\?"${SECRET_NAME}\\\\?"\\s*:\\s*\\\\?")(?:[^"\\\\]|\\\\(?!"))+`, 'gi'), // JSON {"password": "…"}
  new RegExp(
    `(?<=\\b(?:bearer|token|password|passwd|secret|api[_-]?key)[=:\\s]+${Q})${V}{8,}`,
    'gi',
  ),
];

export function redactSecrets(s: string): string {
  return SECRETS.reduce((acc, re) => acc.replace(re, '<secret>'), s);
}

const URL_RE = /\b[a-z][a-z\d+.-]*:\/\/[^\s'"`<>()[\]{},;]+/gi;

/** Collapse the volatile parts (paths, hashes, numbers) so the same mistake clusters together. */
export function normalize(s: string, max = 110): string {
  // A URL is an endpoint, not a file path: `/v1/orders` -> `/v2/orders` is a change worth seeing.
  // Only its ids (3+ digits, hashes) are volatile; set aside so the path and digit rules skip it.
  const urls: string[] = [];
  return redactSecrets(s)
    .replace(/\uE000/g, '')
    .replace(URL_RE, (u) => {
      urls.push(u.replace(/\b[0-9a-f]{7,}\b/gi, '<hex>').replace(/\d{3,}/g, '<n>'));
      return '\uE000';
    })
    .replace(/(?<![\w<])(?:~|\.{1,2})?\/[^\s'"`:,;)\]]+/g, '<path>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .replace(/\uE000/g, () => urls.shift() ?? '')
    .trim()
    .slice(0, max);
}

const ERRORISH =
  /error|fatal|fail|not found|no such|denied|cannot|can't|unable|invalid|refused|exception|timed? ?out|missing|unknown|not installed|does not|doesn't|must|required/i;

/** The most informative line of a failed tool's output. */
export function errorLine(output: string): string {
  const lines = output
    .split('\n')
    .map((l) => l.trim())
    .map((l) => l.replace(/<\/?tool_use_error>/g, '').trim())
    .filter((l) => l && !/^Exit code \d+$/.test(l));
  return lines.find((l) => ERRORISH.test(l)) ?? lines[0] ?? '';
}

/** For `--share`: mask quotes and anything name-like (paths, files, snake_case, kebab-case, a@b). */
export function maskNames(s: string): string {
  return s
    .replace(/(['"`]).*?\1/g, '<q>')
    .replace(/(?<![<\w./@-])[\w@-]*[./_@-][\w./@-]*[\w]/g, (m) =>
      /^-{1,2}[a-zA-Z]+$/.test(m) ? m : '<name>',
    );
}

/** For `--share`: keep the tool name, mask the command and message. */
export function maskSignature(sig: string): string {
  const m = /^([\w]+)(?:\(([^)]*)\))?: ([\s\S]*)$/.exec(sig);
  if (!m) return maskNames(sig);
  const [, tool, key, message = ''] = m;
  return `${tool}${key === undefined ? '' : `(${maskNames(key)})`}: ${maskNames(message)}`;
}

/** For `--share`: a fix shown only by its structure (flags, placeholders, program, tool names). */
export function maskFix(kind: string, fix: string): string {
  if (kind === 'variant') {
    const tokens = fix.split(' ');
    const kept = tokens.filter((t) => /^[+-](?:-{1,2}[a-zA-Z][\w-]*|<\w+>)$/.test(t));
    const hidden = tokens.length - kept.length;
    return [...kept, hidden ? `(+${hidden} masked)` : ''].filter(Boolean).join(' ');
  }
  if (kind === 'prerequisite') return `run first: ${maskNames(commandKey(fix.slice(11)))} …`;
  return fix.replace(/\(([^)]*)\)/g, (_, key: string) => `(${maskNames(key)})`); // tool names stay
}

/** Shell-ish tokens of a command, without a leading `cd x &&`, and (unless `keepPrefix`) without
 * leading env assignments or sudo. */
export function commandTokens(command: string, keepPrefix = false): string[] {
  const last = command.split(/&&|;|\|\|/).find((part) => !/^\s*cd\s/.test(part)) ?? command;
  const tokens = last
    .trim()
    .replace(/^[({\s]+/, '')
    .split(/\s+/)
    .filter(Boolean);
  while (!keepPrefix && tokens[0] && (/^\w+=/.test(tokens[0]) || tokens[0] === 'sudo')) {
    tokens.shift();
  }
  return tokens;
}

/** Program plus subcommand, e.g. "git checkout", "pnpm test", "python3". */
export function commandKey(command: string): string {
  const [program = '', sub] = commandTokens(command);
  const name = program.split('/').pop() ?? program;
  return sub && /^[a-z][\w:-]*$/.test(sub) ? `${name} ${sub}` : name;
}

/** What changed between a failing and a succeeding command, e.g. "+--runInBand -<path>".
 * `keepPrefix` counts an added env assignment or sudo as a change. */
export function tokenDiff(failed: string, succeeded: string, keepPrefix = false): string {
  const a = commandTokens(normalize(failed, 500), keepPrefix);
  const b = commandTokens(normalize(succeeded, 500), keepPrefix);
  const added = b.filter((t) => !a.includes(t)).map((t) => `+${t}`);
  const removed = a.filter((t) => !b.includes(t)).map((t) => `-${t}`);
  return [...added, ...removed].join(' ');
}

const STOP = new Set(
  'a an and are as at be but by do for from i if in is it me my of on or so that the this to u we with you your'.split(
    ' ',
  ),
);

export function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9']+/)
      .map((w) => w.replace(/'/g, ''))
      .filter((w) => w.length > 1 && !STOP.has(w)),
  );
}

/** Crude suffix stemming so "tests" meets "test", on both sides alike (recall, and the lab's
 * memory baseline: the same matching for both arms). */
export const stem = (w: string): string => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, '') : w);

const PLACEHOLDER_WORDS = new Set(['path', 'hex', 'secret']);
// Words any request or command may carry ("can you run it again?", `docker run`): never an
// instruction. ponytail: a fixed list; a word that is both a verb and a real instruction is lost.
const GENERIC_WORDS = new Set(['run', 'can', 'again', 'please', 'try', 'just', 'now', 'then']);

/** Content words (>= 3 chars, lowercased, split on anything but [a-z0-9]) of a message or a command;
 * one tokenizer for both sides of the human-instructed check. */
export function contentTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(
      (w) => w.length >= 3 && !STOP.has(w) && !PLACEHOLDER_WORDS.has(w) && !GENERIC_WORDS.has(w),
    );
}

/** Short content-free digest: lets frozen features be compared without keeping the text, so a
 * purge can't change what derivation sees (GRAPH_SCHEMA rule 6). */
export function digest(s: string, chars = 8): string {
  return createHash('sha256').update(s).digest('base64url').slice(0, chars);
}

const EDGE = /^[`'"()[\]{},;:.!?]+|[`'"()[\]{},;:.!?]+$/g;

/** Whitespace tokens with edge punctuation stripped, so `docker compose up -d`. and the command
 * itself tokenize alike. */
export function cleanTokens(s: string): string[] {
  return s
    .split(/\s+/)
    .map((t) => t.replace(EDGE, ''))
    .filter(Boolean);
}

const FLOW_SPLIT = /[\s=:,;'"`()[\]{}<>|&]+/;
/** Raw tokens of a command or an output for dataflow (V2_CORE §4.2): split on shell and
 * assignment punctuation, `./` and edge dots stripped, a path's basename added, digested. Not
 * normalized: the path or flag one call printed is what a later call types. */
export function flowTokens(text: string, max: number): string[] {
  const out = new Set<string>();
  for (const raw of redactSecrets(text).split(FLOW_SPLIT)) {
    const t = raw.replace(/^\.\//, '').replace(/^[.]+|[.]+$/g, '');
    if (t.length < 3 || t.length > 200) continue;
    out.add(digest(t));
    const base = t.includes('/') ? (t.split('/').pop() ?? '') : '';
    if (base.length >= 3) out.add(digest(base));
    if (out.size >= max) break;
  }
  return [...out];
}

export const STREAM_DIGEST = 6;
const MAX_STREAM_CHARS = 256 * 1024;

/**
 * Digest stream of a text for verbatim-command checks: each line and backtick span normalized,
 * its tokens digested, `|` between spans. Content-free, so it is frozen and survives a purge.
 */
export function tokenStream(text: string): string {
  const half = MAX_STREAM_CHARS / 2;
  // ponytail: head + tail 256 KB, beyond what a harness shows the model from one tool result.
  const t = text.length > MAX_STREAM_CHARS ? `${text.slice(0, half)}\n${text.slice(-half)}` : text;
  const out: string[] = [];
  for (const span of t.split(/[\n`]/)) {
    const toks = cleanTokens(normalize(span, Number.POSITIVE_INFINITY));
    if (toks.length) out.push('|', ...toks.map((x) => digest(x, STREAM_DIGEST)));
  }
  return out.length ? `${out.join(' ')} |` : '';
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / (a.size + b.size - shared);
}
