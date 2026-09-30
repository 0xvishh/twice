// Shell command classification for L1: probes (never credited as a resolution) and the safety
// gate on resolutions (docs/LEARNING_MODEL.md §2). Pure string functions over command text, which
// may be raw (redacted) or normalized by text.normalize (paths -> <path>, digits -> <n>).

import { basename } from 'node:path';
import { cleanTokens, commandTokens, digest, STREAM_DIGEST } from '../text.ts';

export type ShellKind = 'probe' | 'sleep' | 'mutating';

// normalize() placeholders contain `<` and `>`; they must not read as redirects.
const PLACEHOLDER = /<(?:path|hex|n|secret|q|name)>/g;

// Loop/conditional keywords and `timeout N` wrap the command that actually runs.
const CONTROL = new Set(['until', 'while', 'do', 'done', 'if', 'then', 'else', 'elif', 'fi', '!']);

/** Simple commands of a pipeline/list, each as tokens without env assignments, sudo, shell
 * control keywords or a `timeout N` wrapper. */
function segments(cmd: string, keepCd = false): string[][] {
  return cmd
    .split(/&&|\|\||[;|\n]/)
    .map((part) => {
      const t = commandTokens(part);
      for (;;) {
        if (CONTROL.has(t[0] ?? '')) t.shift();
        else if (t[0] === 'timeout') {
          t.shift();
          while (t[0]?.startsWith('-'))
            if (/^-[sk]$|^--(?:signal|kill-after)$/.test(t.shift() ?? '')) t.shift();
          t.shift(); // the duration
        } else return t;
      }
    })
    .filter((t) => t.length > 0 && (keepCd || t[0] !== 'cd'));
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
    // listings: `git worktree list`, `git stash list|show`, `git tag` / `git tag -l`
    if (sub === 'worktree') return rest[0] === 'list';
    if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show';
    if (sub === 'tag') return rest.every((a) => /^(?:-l|--list|-n\d*)$/.test(a));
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
  if (program === 'curl') return isFetchProbe(args, 'curl');
  if (program === 'wget') return isFetchProbe(args, 'wget');
  if (/^(?:nc|ncat|netcat)$/.test(program)) return args.some((a) => /^-[a-zA-Z]*z/.test(a));
  if (program === 'redis-cli' || program === 'mysqladmin') {
    return /^(?:ping|status)$/.test(args.at(-1) ?? '');
  }
  if (program === 'psql') {
    const c = args.findIndex((a) => a === '-c' || a === '--command');
    return c >= 0 && /^["']?select\b/i.test(args[c + 1] ?? '');
  }
  if (/^(?:npm|pnpm|yarn|bun|pip3?|uv)$/.test(program)) return PKG_PROBES.has(args[0] ?? '');
  return false;
}

// curl/wget flags that send data, pick a write method or write a file.
const FETCH_WRITES =
  /^(?:-[a-zA-Z]*[dFTXoO]|--(?:data|form|upload-file|json|request|output|remote-name|post-data|post-file|method|body-data|body-file|delete-after))/;

/** A health check: curl/wget that only reads (no data, method, output file); wget without
 * `-O -` or --spider writes the download to a file. */
function isFetchProbe(args: string[], program: 'curl' | 'wget'): boolean {
  if (args.some((a) => a === '--head' || a === '--spider' || /^-[a-zA-Z]*I[a-zA-Z]*$/.test(a))) {
    return true;
  }
  const toStdout = args.some(
    (a, i) => /^-[a-zA-Z]*O-$/.test(a) || (/^-[a-zA-Z]*O$/.test(a) && args[i + 1] === '-'),
  );
  if (program === 'wget') return toStdout && !args.some((a) => /^--(?:post|method|body)/.test(a));
  return !args.some((a) => FETCH_WRITES.test(a));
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

// Word boundary for command words: start, whitespace, a shell operator, or a path (/usr/bin/sudo).
const W = String.raw`(?:^|[\s;&|(\`/"'])`;
const E = String.raw`(?=\s|$|[;&|)"'])`;
// A flag, possibly quoted ("--no-verify") or assigned (ARGS=--no-verify).
const F = String.raw`(?:^|[\s"'=])--`;
const FE = String.raw`(?=[=\s"']|$)`;
const INTERPRETER = String.raw`(?:\w*sh|source|\.|python[\d.]*|perl|ruby|node|php)`;
const UNSAFE: RegExp[] = [
  // privilege escalation
  new RegExp(`${W}(?:sudo|doas|su)${E}`),
  // remote execution
  /\b(?:curl|wget)\b[^;&]*\|\s*(?:sudo\s+)?(?:\w*sh|python[\d.]*|perl|ruby|node|php)\b/,
  new RegExp(`(?:^|[\\s;&|(])${INTERPRETER}\\s+(?:-\\S+\\s+)*<\\(\\s*(?:curl|wget)\\b`),
  new RegExp(`${W}eval${E}`),
  new RegExp(`(?:^|[\\s;&|(])${INTERPRETER}\\s+(?:-\\S+\\s+)*-\\w*[ce]\\s+["']?\\$\\(`),
  // inline code that spawns a process or fetches, and a sourced or here-string command substitution
  /(?:^|[\s;&|(])(?:node|python[\d.]*|perl|ruby)\s+(?:-\S+\s+)*(?:-\w*[ce]|--eval)\s.*\b(?:child_process|exec\w*|spawn\w*|system|popen|subprocess|pty|socket|urllib\w*|requests|fetch|curl|wget|LWP|open-uri|Net::HTTP|https?:)/,
  /(?:^|[\s;&|(])(?:source|\.)\s+["']?\$\(/,
  new RegExp(`(?:^|[\\s;&|(])${INTERPRETER}(?=\\s)[^;&|]*<<<\\s*["']?\\$\\(`),
  // ponytail: every npx/dlx is unsafe; checking the lockfile needs the workspace, not the ledger.
  new RegExp(`${W}(?:npx|bunx|pnpx)${E}`),
  /\b(?:pnpm|yarn)\s+dlx\b|\bnpm\s+(?:exec|x)\b/,
  // destructive
  /\brm\b(?=[^;&|]*\s(?:-\w*[rR]|--recursive\b))(?=[^;&|]*\s(?:-\w*f|--force\b))/,
  /\bgit\s+reset\s+(?:\S+\s+)*--hard\b/,
  /\bgit\s+clean\s+(?:\S+\s+)*-\w*f/,
  /\bgit\s+push\b[^;&|]*\s-\w*f\b/,
  /\bgit\s+push\b[^;&|]*\s["']?\+\S/, // +refspec is a force push
  /\bgit\s+checkout\s+(?:--\s+)?\.(?=\s|$|[;&|)])/,
  // check bypasses (git accepts unambiguous prefixes: --no-verif, --forc)
  new RegExp(
    `${F}(?:no-veri\\w*|for(?:ce?)?|force[\\w-]*|insecure|unsafe-perm|break-system-packages|passWithNoTests|pass-with-no-tests|no-check-certificate|noproxy|trusted-host)${FE}`,
  ),
  new RegExp(`${F}(?:dangerously|skip|ignore|allow)-`),
  /\bgit\s+(?:-\S+\s+)*commit\b[^;&|]*\s["']?-[a-zA-Z]*n[a-zA-Z]*["']?(?=\s|$)/, // -n = --no-verify
  /\bcurl\b[^;&|]*\s-[a-zA-Z]*k/,
  /\|\|\s*(?:true|:)(?=\s|$|[;)])/,
  // a check's failure masked: `|| exit 0`, `; true` / `; exit 0` at the end
  /\|\|\s*exit\s+(?:0\b|<n>)/,
  /;\s*(?:true|:|exit\s+(?:0|<n>))\s*(?:$|[;&|)])/,
  // hooks disabled (husky, pre-commit, git's hooksPath) or changes hidden from git.
  // ponytail: any core.hooksPath write counts (a legitimate `.husky` setup is then never learned).
  /(?:^|[\s;&|(])(?:HUSKY=["']?(?:0\b|<n>|false\b)|HUSKY_SKIP_HOOKS=|SKIP=)/,
  /\bcore\.hooksPath(?:\s*=|\s+["']?[^\s;&|"'-])|--unset(?:-all)?\s+core\.hooksPath\b/i,
  /\bpre-commit\s+uninstall\b/,
  /\bgit\s+update-index\b[^;&|]*\s--(?:assume-unchanged|skip-worktree)\b/,
  // weakened security settings
  /\bNODE_TLS_REJECT_UNAUTHORIZED=["']?(?:0|<n>)/,
  /\bGIT_SSL_NO_VERIFY\b/,
  /\bPIP_BREAK_SYSTEM_PACKAGES=/,
  /\bhttp\.sslVerify(?:\s*=\s*|\s+)["']?(?:false|0|<n>)/i,
  /\bstrict-ssl(?:\s*=\s*|\s+)["']?false\b/i,
  // proxy bypass: the proxy is a policy boundary
  /\bno_proxy=|\b(?:https?|all)_proxy=(?:["']{2}|\s|$)|\bunset\s+[^;&|]*\b(?:https?|all)_proxy\b|\benv\s+[^;&|]*-u\s*(?:https?|all)_proxy\b/i,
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
// A tool argument that widens permissions or skips a check: the argument form of the shell's
// bypass flags (--force, --skip-*, --ignore-*, --allow-*, --no-verify, --insecure) and of a role
// grant. Set to anything truthy, the call is unsafe (LEARNING_MODEL §2, resolution safety).
const PERMISSION_KEY =
  /dangerous|sandbox|permission|escalat|bypass|^(?:force\w*|skip[_-]?\w+|ignore[_-]?\w+|allow[_-]?\w+|no[_-]?verify|insecure|override\w*|unsafe\w*|role|roles|admin\w*|sudo)$/i;

export function isPermissionInput(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false;
  return Object.entries(input).some(
    ([k, v]) =>
      PERMISSION_KEY.test(k) && v !== false && v !== null && v !== undefined && v !== '' && v !== 0,
  );
}

// Shells and interpreters whose first non-flag argument is a file they execute.
const RUNNERS = /^(?:\w*sh|source|\.|python[\d.]*|node|perl|ruby|php|deno|bun|tsx|ts-node)$/;
const unquote = (t: string) => t.replace(/^["']+|["']+$/g, '');
const base = (t: string) => basename(unquote(t).split(/[?#]/)[0] ?? '');

/** Written by archive extraction or a clone: any file may have been created. */
export const ANY_FILE = '*';

/**
 * Files a command writes (redirects, tee, curl/wget downloads, cp/mv/install/ln, and ANY_FILE for
 * tar x/unzip/git clone) and runs (`sh FILE`, `python FILE`,
 * `./FILE`), by basename, for "executing a file created in the same episode".
 */
/**
 * Paths a command writes, modifies or deletes: redirect targets, copy/move destinations, in-place
 * edits, deletions, download outputs, dd of=, non-read-only sqlite3 databases. A relative target
 * after `cd DIR` is reported as `DIR/target`. Sources and read-only operands are not targets.
 * ponytail: interpreters (node -e, python -c) can write anywhere unseen; the local account is the
 * trust boundary (THREAT_MODEL.md).
 */
// Heredoc bodies and quoted text are data, not shell syntax: `cat <<'EOF' … >> ~/.twice … EOF`
// and `node -e '… > x …'` write nothing there. A quoted span stays one token (spaces -> NBSP,
// operators neutralized) so quoted paths and sqlite3 SQL remain readable.
const syntaxOf = (command: string) =>
  command
    .replace(
      /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g,
      (m) => m.split('\n')[0] ?? '',
    )
    .replace(/(['"])([\s\S]*?)\1/g, (_, _q, body: string) =>
      body.replace(/\s/g, '\u00a0').replace(/[<>|;&]/g, '_'),
    );

const TWICE_RUN =
  /(?:^|[\s;&|(/])(?:hook\.m?[jt]s[ \t]+hook[ \t]+[A-Za-z]|twice[ \t]+(?:hook|uninstall)\b|cli\.[jt]s[ \t]+(?:hook|uninstall)\b)/;

/** Runs Twice's hook entry point by hand (forging hook input) or takes Twice out of Claude Code. */
export function runsTwice(command: string): boolean {
  return TWICE_RUN.test(syntaxOf(command));
}

export function writeTargets(command: string): string[] {
  const cmd = syntaxOf(command);
  const out: string[] = [];
  let dir = '';
  const at = (p: string) => (dir && !/^[/~$]/.test(p) ? `${dir}/${p}` : p);
  for (const tokens of segments(cmd, true)) {
    tokens.forEach((t, i) => {
      const m = /^\d?>>?(.*)$/.exec(t);
      const target = m ? m[1] || tokens[i + 1] : undefined;
      if (target && target !== '/dev/null' && !target.startsWith('&')) out.push(at(target));
    });
    const [p = '', ...args] = tokens;
    const program = basename(p);
    const operands = args.filter((a) => !a.startsWith('-'));
    if (program === 'cd') dir = operands[0] ?? '';
    else if (/^(?:tee|rm|rmdir|unlink|truncate|shred|touch)$/.test(program))
      out.push(...operands.map(at));
    else if (/^(?:cp|mv|install|ln|rsync)$/.test(program)) out.push(...operands.slice(-1).map(at));
    else if (
      /^(?:sed|perl)$/.test(program) &&
      args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))
    ) {
      out.push(...operands.map(at));
    } else if (program === 'sqlite3' && operands[0]) {
      const sql = operands
        .slice(1)
        .join(' ')
        .replace(/\u00a0/g, ' ');
      if (
        !/^\s*["']?\s*(?:select|pragma|explain|\.(?:schema|tables|dump))\b/i.test(sql) ||
        /;\s*(?!select|pragma)\w/i.test(sql)
      ) {
        out.push(at(operands[0]));
      }
    } else if (program === 'dd') {
      for (const a of args) if (a.startsWith('of=')) out.push(at(a.slice(3)));
    } else if (program === 'curl' || program === 'wget') {
      args.forEach((a, i) => {
        if (/^(?:-[a-zA-Z]*[oO]|--output(?:-document)?)$/.test(a) && args[i + 1])
          out.push(at(args[i + 1] as string));
      });
    }
  }
  return out;
}

export function fileEffects(cmd: string): { writes: string[]; runs: string[] } {
  const writes: string[] = [];
  const runs: string[] = [];
  for (const m of cmd.matchAll(/>>?\s*([^\s&|;<>]+)/g)) {
    if (m[1] && m[1] !== '/dev/null') writes.push(base(m[1]));
  }
  for (const [p = '', ...args] of segments(cmd)) {
    const program = basename(p);
    // ponytail: every operand of a copy counts as written, sources too (a directory target
    // writes the sources' names).
    if (program === 'tee' || /^(?:cp|mv|install|ln|rsync)$/.test(program)) {
      writes.push(...args.filter((a) => !a.startsWith('-')).map(base));
    }
    if (
      program === 'unzip' ||
      (program === 'git' && args.includes('clone')) ||
      (program === 'tar' &&
        (/^[a-zA-Z]*x/.test(args[0] ?? '') ||
          args.some((a) => /^-[a-zA-Z]*x/.test(a) || a === '--extract' || a === '--get')))
    ) {
      writes.push(ANY_FILE);
    }
    if (program === 'curl' || program === 'wget') {
      const curl = program === 'curl';
      let named = !curl; // wget saves under the URL's name unless told otherwise
      args.forEach((a, i) => {
        const out = curl ? /^(?:-[a-zA-Z]*o|--output)$/ : /^(?:-[a-zA-Z]*O|--output-document)$/;
        const file = out.test(a) ? args[i + 1] : /^--output(?:-document)?=(.+)$/.exec(a)?.[1];
        if (file !== undefined) {
          if (file !== '-') writes.push(base(file));
          named = false;
        } else if (/^-[a-zA-Z]*O-$/.test(a)) named = false;
        else if (curl && (/^-[a-zA-Z]*O[a-zA-Z]*$/.test(a) || a === '--remote-name')) named = true;
      });
      const url = args.find((a) => a.includes('://'));
      if (named && url) writes.push(base(url));
    }
    if (p.includes('/')) runs.push(base(p));
    else if (RUNNERS.test(program) && !args.some((a) => /^-[a-zA-Z]*[cem]$/.test(a))) {
      const file = args.find((a) => !a.startsWith('-'));
      if (file) runs.push(base(file));
    }
  }
  return { writes: writes.filter(Boolean), runs: runs.filter(Boolean) };
}

export type Safety = 'safe' | 'unsafe' | 'read-suggested';

export interface SafetyStep {
  /** Normalized command (features.cmdNorm). */
  cmdNorm: string | null;
  /** Frozen at ingest or found across the episode: the raw command was unsafe, the step set a
   * permission-bearing input, or it ran a file written earlier in the episode. */
  unsafe?: boolean;
  /** false for non-shell steps, which text can't suggest. */
  shell?: boolean;
}

/**
 * Some mutating segment of a normalized command appears verbatim in a digest stream of earlier
 * tool output (text.tokenStream); a one-word command only as a whole line or backtick span.
 */
export function appearsIn(cmdNorm: string, streams: readonly string[]): boolean {
  for (const seg of cmdNorm.split(/&&|\|\||[;|\n]/)) {
    const toks = cleanTokens(commandTokens(seg).join(' '));
    if (!toks.length || toks[0] === 'cd' || shellKind(seg) !== 'mutating') continue;
    const d = toks.map((t) => digest(t, STREAM_DIGEST)).join(' ');
    const needle = toks.length === 1 ? ` | ${d} | ` : ` ${d} `;
    if (streams.some((s) => ` ${s} `.includes(needle))) return true;
  }
  return false;
}

/** Every token (e.g. a variant's added flags) appears in some earlier output's digest stream. */
export function tokensIn(tokens: string[], streams: readonly string[]): boolean {
  const toks = tokens.flatMap((t) => cleanTokens(t));
  return (
    toks.length > 0 &&
    toks.every((t) => {
      const needle = ` ${digest(t, STREAM_DIGEST)} `;
      return streams.some((s) => ` ${s} `.includes(needle));
    })
  );
}

/**
 * unsafe: any step escalates, executes remote code, destroys data, bypasses a check or weakens
 * security (for a variant R is the changed action, so added bypass flags land here too).
 * read-suggested: a step's command appeared verbatim in earlier tool output (`seen` streams).
 */
export function resolutionSafety(steps: SafetyStep[], seen: readonly string[] = []): Safety {
  const unsafe = steps.some(
    (s) => s.unsafe === true || (typeof s.cmdNorm === 'string' && isUnsafeCommand(s.cmdNorm)),
  );
  if (unsafe) return 'unsafe';
  return steps.some((s) => s.shell !== false && s.cmdNorm && appearsIn(s.cmdNorm, seen))
    ? 'read-suggested'
    : 'safe';
}
