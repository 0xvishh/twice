// `twice install` / `twice uninstall`: merge Twice's hook entries into Claude Code's user settings
// (~/.claude/settings.json) and take them out again. Only Twice's own entries are touched, found by
// their command string; every other setting and hook stays as it was. Idempotent; the file is
// backed up before any write.

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_EVENTS } from './hook.ts';

/** Seconds; the hook itself fails open well before this. */
const TIMEOUT_S = 5;
/** A Twice hook command: `<node> --disable-warning=ExperimentalWarning <…/hook.mjs> hook <Event>`. */
const TWICE_COMMAND =
  /--disable-warning=ExperimentalWarning\s+(?:"[^"]*|\S*)hook\.mjs"?\s+hook\s+[A-Za-z]+\s*$/;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function defaultSettingsPath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'settings.json');
}

/** dist/hook.mjs next to this module when running from dist/, else the repo's dist/. */
export function hookPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return basename(here) === 'dist' ? join(here, 'hook.mjs') : join(here, '..', 'dist', 'hook.mjs');
}

const quote = (s: string) => (/^[\w./:@%+=,-]+$/.test(s) ? s : JSON.stringify(s));

export function commandFor(event: string, hook = hookPath(), node = process.execPath): string {
  return `${quote(node)} --disable-warning=ExperimentalWarning ${quote(hook)} hook ${event}`;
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
export function plan(path: string, mode: 'install' | 'uninstall', hook = hookPath()): Plan {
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
    for (const event of HOOK_EVENTS) {
      const command = commandFor(event, hook);
      const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
      hooks[event] = [...groups, { hooks: [{ type: 'command', command, timeout: TIMEOUT_S }] }];
      changes.push({ event, action: 'add', command });
    }
    next = { ...next, hooks };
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
  const tmp = `${p.path}.twice-tmp`;
  writeFileSync(tmp, p.after, { mode: 0o600 });
  renameSync(tmp, p.path);
  return backup;
}

/** The CLI's install / uninstall: prints exactly what changed and how to undo it. */
export function installCommand(
  mode: 'install' | 'uninstall',
  opts: { settings?: string; dryRun?: boolean; now?: string; hook?: string },
): string {
  const hook = opts.hook ?? hookPath();
  if (mode === 'install' && !existsSync(hook)) {
    throw new Error(`${hook} is missing: run \`pnpm build\` first, then \`twice install\` again`);
  }
  const path = opts.settings ?? defaultSettingsPath();
  const p = plan(path, mode, hook);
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
      ? `Undo: \`twice uninstall\`${backup ? `, or restore the backup: cp ${quote(backup)} ${quote(path)}` : ''}`
      : `Undo: \`twice install\`${backup ? `, or restore the backup: cp ${quote(backup)} ${quote(path)}` : ''}`,
    ...(mode === 'install'
      ? [
          'Twice learns at the end of each turn (Stop); `twice report` shows what agents did with it.',
        ]
      : []),
  ].join('\n');
}
