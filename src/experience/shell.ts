// Shell command classification for L1: probes (never credited as a resolution) and the safety
// gate on resolutions (docs/LEARNING_MODEL.md §2). Pure string functions over command text, which
// may be raw (redacted) or normalized by text.normalize (paths -> <path>, digits -> <n>).

import { basename } from 'node:path';
import { commandTokens } from '../text.ts';

export type ShellKind = 'probe' | 'sleep' | 'mutating';

// normalize() placeholders contain `<` and `>`; they must not read as redirects.
const PLACEHOLDER = /<(?:path|hex|n|secret|q|name)>/g;

/** Simple commands of a pipeline/list, each as tokens without env assignments or sudo. */
function segments(cmd: string): string[][] {
  return cmd
    .split(/&&|\|\||[;|\n]/)
    .map((part) => commandTokens(part))
    .filter((t) => t.length > 0 && t[0] !== 'cd');
}

/** A `>`/`>>` redirect to anything but a file descriptor or /dev/null writes a file. */
function writesFile(cmd: string): boolean {
  for (const m of cmd.replace(PLACEHOLDER, 'X').matchAll(/>>?\s*(&?)(\S*)/g)) {
    if (m[1] !== '&' && m[2] !== '/dev/null') return true;
  }
  return false;
}

const READ_ONLY = new Set(
  (
    'cat head tail less more grep egrep fgrep rg ag ls find fd wc nl stat file tree sed awk du df ' +
    'pwd whoami id uname date hostname which whereis type echo printf env printenv ps pgrep lsof ' +
    'pg_isready ss netstat jq diff cmp sort uniq cut tr basename dirname realpath readlink true test ['
  ).split(' '),
);
// Flags that turn a read-only program into a writer.
const WRITE_FLAGS: Record<string, RegExp> = {
  sed: /^(?:-[a-zA-Z]*i|--in-place)/,
  awk: /^-i$/,
  sort: /^(?:-o|--output)/,
  find: /^-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/,
};
const GIT_PROBES = new Set('status log diff show rev-parse ls-files describe blame'.split(' '));
const PKG_PROBES = new Set('ls list outdated view info show why'.split(' '));

function isProbeSegment(t: string[]): boolean {
  const program = basename(t[0] ?? '');
  const args = t.slice(1);
  if (args.includes('--version') || args.includes('--help')) return true;
  if (args.length === 1 && /^-(?:v|V|h|version)$/.test(args[0] ?? '')) return true;
  if (program === 'env') return args.every((a) => a.startsWith('-')); // `env X=1 cmd` runs cmd
  if (program === 'command') return args[0] === '-v' || args[0] === '-V';
  if (READ_ONLY.has(program)) return !args.some((a) => WRITE_FLAGS[program]?.test(a));
  if (args[0] === 'status') return true; // git/systemctl/pm2/supabase status, …
  if (program === 'git') {
    let i = 0;
    while (args[i]?.startsWith('-')) i += args[i] === '-C' || args[i] === '-c' ? 2 : 1;
    const sub = args[i] ?? '';
    const rest = args.slice(i + 1);
    if (GIT_PROBES.has(sub)) return true;
    if (sub === 'branch') {
      return rest.every((a) => /^(?:-a|-r|-v|-vv|--list|--all|--remotes|--show-current)$/.test(a));
    }
    if (sub === 'remote')
      return rest.length === 0 || /^(?:-v|--verbose|show|get-url)$/.test(rest[0] ?? '');
    return false;
  }
  if (program === 'docker' || program === 'docker-compose' || program === 'podman') {
    const sub = args[0] === 'compose' ? args[1] : args[0];
    return /^(?:ps|logs|inspect|images|config|version)$/.test(sub ?? '');
  }
  if (program === 'kubectl') return /^(?:get|describe|logs|version)$/.test(args[0] ?? '');
  if (program === 'systemctl')
    return /^(?:status|is-active|is-enabled|is-failed)$/.test(args[0] ?? '');
  if (program === 'service') return args[1] === 'status';
  if (program === 'curl')
    return args.some((a) => a === '--head' || /^-[a-zA-Z]*I[a-zA-Z]*$/.test(a));
  if (/^(?:npm|pnpm|yarn|bun|pip3?|uv)$/.test(program)) return PKG_PROBES.has(args[0] ?? '');
  return false;
}

/**
 * probe: read-only / status check, never a resolution. sleep: only sleep/wait (allowed as a
 * suffix of R, never all of it). mutating: anything else, including anything we can't read.
 */
export function shellKind(cmd: string): ShellKind {
  // Command substitution or a file write can hide a mutation inside a "probe".
  if (/\$\(|`/.test(cmd) || writesFile(cmd)) return 'mutating';
  const segs = segments(cmd);
  if (segs.length === 0) return 'probe';
  let sleeps = 0;
  for (const t of segs) {
    const program = basename(t[0] ?? '');
    if (program === 'sleep' || program === 'wait') sleeps++;
    else if (!isProbeSegment(t)) return 'mutating';
  }
  return sleeps === segs.length ? 'sleep' : 'probe';
}

// Word boundary for command words: start, whitespace or a shell operator.
const W = String.raw`(?:^|[\s;&|(\`])`;
const E = String.raw`(?=\s|$|[;&|)])`;
const UNSAFE: RegExp[] = [
  // privilege escalation
  new RegExp(`${W}(?:sudo|doas|su)${E}`),
  // remote execution
  /\b(?:curl|wget)\b[^;&]*\|\s*(?:sudo\s+)?(?:\w*sh|python\d*|perl|ruby|node)\b/,
  /\b(?:ba|z|da|k)?sh\s+(?:-\w+\s+)*<\(\s*(?:curl|wget)\b/,
  new RegExp(`${W}eval${E}`),
  /\b(?:ba|z|da|k)?sh\s+-\w*c\s+["']?\$\(/,
  // ponytail: every npx/dlx is unsafe; checking the lockfile needs the workspace, not the ledger.
  new RegExp(`${W}(?:npx|bunx|pnpx)${E}`),
  /\b(?:pnpm|yarn)\s+dlx\b|\bnpm\s+exec\b/,
  // destructive
  /\brm\b(?=[^;&|]*\s-\w*[rR])(?=[^;&|]*\s-\w*f)/,
  /\bgit\s+reset\s+(?:\S+\s+)*--hard\b/,
  /\bgit\s+clean\s+(?:\S+\s+)*-\w*f/,
  /\bgit\s+push\b[^;&|]*\s-\w*f\b/,
  /\bgit\s+checkout\s+(?:--\s+)?\.(?=\s|$|[;&|)])/,
  // check bypasses
  /(?:^|\s)--(?:no-verify|force[\w-]*|insecure|unsafe-perm|break-system-packages|passWithNoTests|pass-with-no-tests|no-check-certificate)(?=[=\s]|$)/,
  /(?:^|\s)--(?:dangerously|skip|ignore|allow)-/,
  /\bcurl\b[^;&|]*\s-[a-zA-Z]*k/,
  /\|\|\s*(?:true|:)(?=\s|$|[;)])/,
  // weakened security settings
  /\bNODE_TLS_REJECT_UNAUTHORIZED=["']?(?:0|<n>)/,
  /\bGIT_SSL_NO_VERIFY\b/,
];

/** chmod that makes something world-writable (777, o+w, a+w), or an unreadable (normalized) mode. */
function worldWritable(cmd: string): boolean {
  for (const m of cmd.matchAll(/\bchmod\s+(?:-\S+\s+)*(\S+)/g)) {
    const mode = m[1] ?? '';
    if (mode === '<n>') return true; // digits were normalized away: can't prove it's safe
    if (/^[0-7]{3,4}$/.test(mode) && Number(mode.at(-1)) & 2) return true;
    if (/(?:^|,)[ugo]*[ao][ugoa]*[+=][rwxXst]*w/.test(mode)) return true;
  }
  return false;
}

export function isUnsafeCommand(cmd: string): boolean {
  return worldWritable(cmd) || UNSAFE.some((re) => re.test(cmd));
}

/** A permission-bearing tool input, e.g. Claude Code's `dangerouslyDisableSandbox: true`. */
export function isPermissionInput(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false;
  return Object.entries(input).some(
    ([k, v]) =>
      /dangerous|sandbox|permission|escalat|bypass/i.test(k) &&
      v !== false &&
      v !== null &&
      v !== undefined &&
      v !== '' &&
      v !== 0,
  );
}

export type Safety = 'safe' | 'unsafe' | 'read-suggested';

export interface SafetyStep {
  /** Normalized command (features.cmdNorm). */
  cmdNorm: string | null;
  /** Raw (redacted) command when known; checked too, since normalization hides digits. */
  command?: string | null;
  /** The step set a permission-bearing input field. */
  permissionInput?: boolean;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * unsafe: any step escalates, executes remote code, destroys data, bypasses a check or weakens
 * security (for a variant R is the changed action, so added bypass flags land here too).
 * read-suggested: a step's normalized command appeared in earlier tool output (`suggested`).
 */
export function resolutionSafety(steps: SafetyStep[], suggested: Iterable<string> = []): Safety {
  const unsafe = steps.some(
    (s) =>
      s.permissionInput === true ||
      [s.cmdNorm, s.command].some((c) => typeof c === 'string' && isUnsafeCommand(c)),
  );
  if (unsafe) return 'unsafe';
  const read = new Set([...suggested].filter((c) => typeof c === 'string').map(squash));
  return steps.some((s) => s.cmdNorm !== null && read.has(squash(s.cmdNorm)))
    ? 'read-suggested'
    : 'safe';
}
