// `twice install` / `twice uninstall`: merge Twice's hook entries into a coding agent's user hook
// config and take them out again: Claude Code (~/.claude/settings.json), Codex (~/.codex/hooks.json,
// the same shape), Gemini CLI (~/.gemini/settings.json) or Muse Code (~/.config/muse/settings.json,
// the same shape, with the schema_version it requires); for Hermes Agent, whose hooks are Python,
// Twice's plugin directory ($HERMES_HOME/plugins/twice). Only Twice's own entries are touched, found by
// their command string; every other setting and hook stays as it was. Idempotent; the file is
// backed up before any write.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type HookRuntime, hermesHome, NATIVE_EVENTS, openclawState } from './adapters/hooks.ts';
import { hermesPlugin, openclawPlugin, PLUGIN_MARKER } from './plugins.ts';

/** Seconds; the hook itself fails open well before this. */
const TIMEOUT_S = 5;
/** A Twice hook command: `<node> --disable-warning=ExperimentalWarning <…/hook.mjs> hook <Event>
 * [codex|gemini|muse|cursor]`, with or without the shell's fail-open tail (older installs have none). */
const TWICE_COMMAND =
  /--disable-warning=ExperimentalWarning\s+(?:"[^"]*|\S*)hook\.mjs"?\s+hook\s+[A-Za-z]+(?:\s+(?:codex|gemini|muse|cursor))?(?:\s+2>\/dev\/null\s+\|\|\s+true)?\s*$/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function defaultSettingsPath(agent: HookRuntime = 'claude-code'): string {
  if (agent === 'codex')
    return join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'hooks.json');
  if (agent === 'gemini') {
    return join(process.env.GEMINI_CLI_HOME ?? homedir(), '.gemini', 'settings.json');
  }
  if (agent === 'hermes') return join(hermesHome(), 'plugins', 'twice');
  if (agent === 'cursor') return join(homedir(), '.cursor', 'hooks.json');
  if (agent === 'openclaw') return join(openclawState(), 'extensions', 'twice');
  if (agent === 'muse') {
    return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'muse', 'settings.json');
  }
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json');
}

/** dist/hook.mjs next to this module when running from dist/, else the repo's dist/. */
export function hookPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return basename(here) === 'dist' ? join(here, 'hook.mjs') : join(here, '..', 'dist', 'hook.mjs');
}

const quote = (s: string) => (/^[\w./:@%+=,-]+$/.test(s) ? s : JSON.stringify(s));

/** `process.execPath` is the resolved binary (Homebrew: /opt/homebrew/Cellar/node/26.8.1/bin/node),
 * which the next upgrade deletes, and a hook that can't start fails open without a sign. A `node`
 * on PATH that resolves to the same binary (/opt/homebrew/bin/node) survives upgrades. */
export function stableNode(exec = process.execPath, path = process.env.PATH ?? ''): string {
  const real = realpathSync(exec);
  for (const dir of path.split(delimiter)) {
    try {
      if (dir && realpathSync(join(dir, 'node')) === real) return join(dir, 'node');
    } catch {
      // no node in this directory
    }
  }
  return exec;
}

/** Fails open in the shell too: a deleted dist/ or a node that moved (nvm, an upgrade) would
 * otherwise print a stack trace or `not found` and exit non-zero on every tool call. */
export function commandFor(
  event: string,
  hook = hookPath(),
  node = stableNode(),
  agent: HookRuntime = 'claude-code',
): string {
  const rt = agent === 'claude-code' ? '' : ` ${agent}`;
  return `${quote(node)} --disable-warning=ExperimentalWarning ${quote(hook)} hook ${event}${rt} 2>/dev/null || true`;
}

/** One hook group in the agent's own shape (timeouts: seconds, Gemini milliseconds). */
function groupFor(agent: HookRuntime, event: string, command: string): Json {
  // Cursor's entries are the hooks themselves, not groups.
  if (agent === 'cursor') return { command, timeout: TIMEOUT_S };
  if (agent === 'gemini') {
    return {
      matcher: '*',
      hooks: [{ name: `twice-${event}`, type: 'command', command, timeout: TIMEOUT_S * 1000 }],
    };
  }
  return { hooks: [{ type: 'command', command, timeout: TIMEOUT_S }] };
}

export const isTwice = (h: unknown): boolean =>
  isObj(h) && typeof h.command === 'string' && TWICE_COMMAND.test(h.command);

export interface Change {
  event: string;
  action: 'add' | 'remove';
  command: string;
}

/** settings without any Twice hook entry; groups left empty by that are dropped. */
function strip(settings: Json, changes: Change[]): Json {
  if (settings.hooks === undefined) return settings;
  if (!isObj(settings.hooks)) throw new Error('"hooks" in the settings file is not an object');
  const hooks: Json = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) throw new Error(`"hooks.${event}" is not an array`);
    const kept = groups.flatMap((g) => {
      if (isTwice(g)) {
        changes.push({ event, action: 'remove', command: String((g as Json).command) });
        return [];
      }
      if (!isObj(g) || !Array.isArray(g.hooks) || !g.hooks.some(isTwice)) return [g];
      for (const h of g.hooks.filter(isTwice)) {
        changes.push({ event, action: 'remove', command: String((h as Json).command) });
      }
      const rest = g.hooks.filter((h) => !isTwice(h));
      return rest.length ? [{ ...g, hooks: rest }] : [];
    });
    if (kept.length) hooks[event] = kept;
  }
  const { hooks: _, ...rest } = settings;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

export interface Plan {
  path: string;
  before: string | undefined;
  after: string;
  changes: Change[];
}

/** What install (or uninstall) would write; throws on a settings file it can't safely merge. */
export function plan(
  given: string,
  mode: 'install' | 'uninstall',
  hook = hookPath(),
  agent: HookRuntime = 'claude-code',
): Plan {
  // A symlinked settings file (stow, chezmoi) is changed at its target; the link stays.
  const path = existsSync(given) ? realpathSync(given) : given;
  const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  let settings: unknown = {};
  if (before?.trim()) {
    try {
      settings = JSON.parse(before);
    } catch {
      throw new Error(`${path} is not valid JSON; fix it first (nothing was changed)`);
    }
  }
  if (!isObj(settings)) throw new Error(`${path} is not a JSON object (nothing was changed)`);
  const changes: Change[] = [];
  let next = strip(settings, changes);
  if (mode === 'install') {
    const hooks: Json = isObj(next.hooks) ? { ...next.hooks } : {};
    for (const event of NATIVE_EVENTS[agent]) {
      const command = commandFor(event, hook, process.execPath, agent);
      const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
      hooks[event] = [...groups, groupFor(agent, event, command)];
      changes.push({ event, action: 'add', command });
    }
    next = { ...next, hooks };
    // Muse Code refuses a settings file without its schema version.
    if (agent === 'muse' && next.schema_version === undefined)
      next = { schema_version: 1, ...next };
    // Cursor's hooks file is versioned.
    if (agent === 'cursor' && next.version === undefined) next = { version: 1, ...next };
  }
  // A reinstall of the same command is no change: removed and added again.
  const net = changes.filter(
    (c) =>
      !changes.some((o) => o.event === c.event && o.command === c.command && o.action !== c.action),
  );
  const after = `${JSON.stringify(next, null, 2)}\n`;
  return { path, before, after, changes: before === after ? [] : net };
}

/** Applies a plan: backup, then an atomic replace. Returns the backup path, if a file existed. */
export function apply(p: Plan, stamp: string): string | undefined {
  let backup: string | undefined;
  if (p.before !== undefined) {
    backup = `${p.path}.twice-backup-${stamp.replace(/[:.]/g, '-')}`;
    copyFileSync(p.path, backup);
  }
  // Beside the real file, created fresh (never through a planted link), with the file's own mode.
  const mode = p.before === undefined ? 0o600 : statSync(p.path).mode & 0o777;
  // The agent may not have run yet: its config directory is created, private.
  mkdirSync(dirname(p.path), { recursive: true, mode: 0o700 });
  const tmp = `${p.path}.twice-tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, p.after, { flag: 'wx', mode });
  chmodSync(tmp, mode);
  renameSync(tmp, p.path);
  return backup;
}

const ENABLE = {
  hermes: 'hermes plugins enable twice',
  // Found in <state>/extensions, but its tool-result middleware registers only once the plugin is
  // enabled explicitly, and its prompt and turn-end hooks read the conversation, which a
  // non-bundled plugin may do only once granted.
  openclaw: `openclaw config set plugins.entries.twice '{"enabled":true,"hooks":{"allowConversationAccess":true}}' --strict-json`,
};

/** A plugin directory of Twice's (an agent whose hooks are in-process code): written whole, or
 * removed; a directory there that isn't Twice's is never touched. */
function pluginCommand(
  mode: 'install' | 'uninstall',
  agent: 'hermes' | 'openclaw',
  dir: string,
  files: Record<string, string>,
  dryRun: boolean | undefined,
): string {
  const main = join(dir, agent === 'hermes' ? '__init__.py' : 'index.js');
  const ours = existsSync(main) && readFileSync(main, 'utf8').includes(PLUGIN_MARKER);
  if (existsSync(dir) && !ours)
    throw new Error(`${dir} exists and is not Twice's (nothing was changed)`);
  const same =
    ours &&
    Object.entries(files).every(([f, t]) => {
      try {
        return readFileSync(join(dir, f), 'utf8') === t;
      } catch {
        return false;
      }
    });
  if (mode === 'install' && same) return `Twice is already installed in ${dir}; nothing changed.`;
  if (mode === 'uninstall' && !ours) return `No Twice plugin at ${dir}; nothing changed.`;
  const verb = mode === 'install' ? 'Would write' : 'Would remove';
  if (dryRun)
    return `${verb} ${dir} (${Object.keys(files).join(', ')})\n(dry run: nothing written)`;
  if (mode === 'uninstall') {
    rmSync(dir, { recursive: true, force: true });
    return `Removed ${dir}.\nUndo: \`twice install --agent ${agent}\``;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t, { mode: 0o600 });
  return [
    `Wrote ${dir} (${Object.keys(files).join(', ')}).`,
    `Enable it: \`${ENABLE[agent]}\``,
    `Undo: \`twice uninstall --agent ${agent}\``,
    'Twice learns at the end of each turn; `twice report` shows what agents did with it.',
  ].join('\n');
}

/** The CLI's install / uninstall: prints exactly what changed and how to undo it. */
export function installCommand(
  mode: 'install' | 'uninstall',
  opts: { settings?: string; dryRun?: boolean; now?: string; hook?: string; agent?: HookRuntime },
): string {
  const hook = opts.hook ?? hookPath();
  const agent = opts.agent ?? 'claude-code';
  if (mode === 'install' && !existsSync(hook)) {
    throw new Error(`${hook} is missing: run \`pnpm build\` first, then \`twice install\` again`);
  }
  if (agent === 'hermes' || agent === 'openclaw') {
    const command = [stableNode(), '--disable-warning=ExperimentalWarning', hook];
    const files = agent === 'hermes' ? hermesPlugin(command) : openclawPlugin(command);
    const dir = opts.settings ?? defaultSettingsPath(agent);
    return pluginCommand(mode, agent, dir, files, opts.dryRun);
  }
  const p = plan(opts.settings ?? defaultSettingsPath(agent), mode, hook, agent);
  const { path } = p;
  const lines = p.changes.map(
    (c) => `  ${c.action === 'add' ? '+' : '-'} hooks.${c.event}: ${c.command}`,
  );
  if (!p.changes.length) {
    return mode === 'install'
      ? `Twice is already installed in ${path}; nothing changed.`
      : `No Twice hooks in ${path}; nothing changed.`;
  }
  if (opts.dryRun)
    return [`Would change ${path}:`, ...lines, '(dry run: nothing written)'].join('\n');
  const backup = apply(p, opts.now ?? new Date().toISOString());
  return [
    `Changed ${path}:`,
    ...lines,
    backup ? `Backup of the previous file: ${backup}` : `(${path} did not exist; created it)`,
    mode === 'install'
      ? `Undo: \`twice uninstall${agent === 'claude-code' ? '' : ` --agent ${agent}`}\`${backup ? `, or restore the backup: cp ${quote(backup)} ${quote(path)}` : ''}`
      : `Undo: \`twice install${agent === 'claude-code' ? '' : ` --agent ${agent}`}\`${backup ? `, or restore the backup: cp ${quote(backup)} ${quote(path)}` : ''}`,
    ...(mode === 'install'
      ? [
          'Twice learns at the end of each turn (Stop); `twice report` shows what agents did with it.',
          ...(agent === 'codex'
            ? [
                'Codex runs a new hook only once you trust it: start Codex and open /hooks to review and trust these entries (until then it skips them).',
              ]
            : []),
        ]
      : []),
  ].join('\n');
}
