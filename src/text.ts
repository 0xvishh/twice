// Text helpers: secret redaction, signature normalization, command and word similarity.

const SECRETS = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, // OpenAI/Anthropic/Stripe-style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /(?<=\b(?:bearer|token|password|passwd|secret|api[_-]?key)[=:\s]+)[^\s'"]{8,}/gi,
];

export function redactSecrets(s: string): string {
  return SECRETS.reduce((acc, re) => acc.replace(re, '<secret>'), s);
}

/** Collapse the volatile parts (paths, hashes, numbers) so the same mistake clusters together. */
export function normalize(s: string, max = 110): string {
  return redactSecrets(s)
    .replace(/(?<![\w<])(?:~|\.{1,2})?\/[^\s'"`:,;)\]]+/g, '<path>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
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

/** Shell-ish tokens of a command, without a leading `cd x &&`, env assignments or sudo. */
export function commandTokens(command: string): string[] {
  const last = command.split(/&&|;|\|\|/).find((part) => !/^\s*cd\s/.test(part)) ?? command;
  const tokens = last
    .trim()
    .replace(/^[({\s]+/, '')
    .split(/\s+/)
    .filter(Boolean);
  while (tokens[0] && (/^\w+=/.test(tokens[0]) || tokens[0] === 'sudo')) tokens.shift();
  return tokens;
}

/** Program plus subcommand, e.g. "git checkout", "pnpm test", "python3". */
export function commandKey(command: string): string {
  const [program = '', sub] = commandTokens(command);
  const name = program.split('/').pop() ?? program;
  return sub && /^[a-z][\w:-]*$/.test(sub) ? `${name} ${sub}` : name;
}

/** What changed between a failing and a succeeding command, e.g. "+--runInBand -<path>". */
export function tokenDiff(failed: string, succeeded: string): string {
  const a = commandTokens(normalize(failed, 500));
  const b = commandTokens(normalize(succeeded, 500));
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

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / (a.size + b.size - shared);
}
