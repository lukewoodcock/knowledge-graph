/**
 * Keeps kg local sessions local. A session started in kg local holds context
 * that never left the machine; resuming it in plain `claude` would send all
 * of it to Anthropic.
 *
 *   node dist/kg/session-guard.js record <registry>   SessionStart hook, passed by kg local
 *                                                     only: records the session id (and in
 *                                                     $KG_LOCAL_RUN_FILE, for the resume hint)
 *   node dist/kg/session-guard.js guard <registry>    UserPromptSubmit hook, in the user's
 *                                                     settings for every session once
 *                                                     installed (kg local --install-guard):
 *                                                     refuses a prompt in a recorded session
 *                                                     unless its model calls go to loopback
 *
 * The guard checks where model calls go (ANTHROPIC_BASE_URL), not a flag. It
 * fails open: if anything goes wrong (bad input, an unreadable registry) the
 * prompt goes through, so a bug here can't stop every Claude Code session.
 * The registry holds session ids and times only, never paths or prompts.
 */
import { appendFileSync, readFileSync, readSync } from 'fs';
import { promises as fs } from 'fs';
import * as path from 'path';
import { isLoopback } from '../env';
import { KgError } from './settings';

/** What a hook gets on stdin; only the session id is used. */
interface HookInput {
  session_id?: unknown;
}

const SESSION_ID = /^[0-9a-f-]{36}$/;

function recorded(registry: string): Set<string> {
  try {
    return new Set(
      readFileSync(registry, 'utf8')
        .split('\n')
        .map(l => l.split('\t')[0])
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

/** SessionStart: records the session as a kg local one. */
export function record(input: HookInput, registry: string, env: NodeJS.ProcessEnv): void {
  const id = String(input.session_id ?? '');
  if (!SESSION_ID.test(id)) return;
  if (!recorded(registry).has(id)) appendFileSync(registry, `${id}\t${new Date().toISOString()}\n`);
  if (env.KG_LOCAL_RUN_FILE) appendFileSync(env.KG_LOCAL_RUN_FILE, `${id}\n`);
}

/** UserPromptSubmit: the hook's output, a block decision, or '' to let the prompt through. */
export function guard(input: HookInput, registry: string, env: NodeJS.ProcessEnv): string {
  const id = String(input.session_id ?? '');
  if (!id || isLoopback(env.ANTHROPIC_BASE_URL ?? '') || !recorded(registry).has(id)) return '';
  return JSON.stringify({
    decision: 'block',
    reason:
      'Not sent: this session was started in kg local, and this Claude Code session sends prompts to ' +
      `Anthropic, with the whole conversation. Resume it locally instead: kg local --resume ${id}`,
  });
}

/** The Claude Code user settings file the guard is installed in. */
export function userSettingsFile(env: NodeJS.ProcessEnv): string {
  const dir = env.CLAUDE_CONFIG_DIR || (env.HOME ? path.join(env.HOME, '.claude') : '');
  if (!dir) throw new KgError('HOME is not set, so there is no Claude Code settings folder; set CLAUDE_CONFIG_DIR.');
  return path.join(dir, 'settings.json');
}

interface HookEntry {
  hooks?: { type?: string; command?: string; timeout?: number }[];
}
type Settings = Record<string, unknown> & { hooks?: Record<string, HookEntry[] | undefined> };

async function readSettings(file: string): Promise<Settings> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  try {
    const s: unknown = JSON.parse(text);
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error();
    return s as Settings;
  } catch {
    throw new KgError(`${file} isn't valid JSON; not changing it.`);
  }
}

async function writeSettings(file: string, s: Settings): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(s, null, 2) + '\n');
}

const isOurs = (command: string) => (e: HookEntry) => e.hooks?.length === 1 && e.hooks[0].command === command;

/** Adds the guard hook (`command`) to the settings file. */
export async function installGuard(file: string, command: string): Promise<'installed' | 'already installed'> {
  const s = await readSettings(file);
  const entries = s.hooks?.UserPromptSubmit ?? [];
  if (entries.some(isOurs(command))) return 'already installed';
  s.hooks = { ...s.hooks, UserPromptSubmit: [...entries, { hooks: [{ type: 'command', command, timeout: 10 }] }] };
  await writeSettings(file, s);
  return 'installed';
}

/** Removes exactly the guard hook (`command`) from the settings file, and the containers it left empty. */
export async function uninstallGuard(file: string, command: string): Promise<'removed' | 'not installed'> {
  const s = await readSettings(file);
  const entries = s.hooks?.UserPromptSubmit ?? [];
  if (!entries.some(isOurs(command))) return 'not installed';
  const rest = entries.filter(e => !isOurs(command)(e));
  const hooks = { ...s.hooks };
  if (rest.length > 0) hooks.UserPromptSubmit = rest;
  else delete hooks.UserPromptSubmit;
  if (Object.keys(hooks).length > 0) s.hooks = hooks;
  else delete s.hooks;
  await writeSettings(file, s);
  return 'removed';
}

function readStdin(): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EAGAIN') continue;
      break;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

if (require.main === module) {
  try {
    const [mode, registry] = process.argv.slice(2);
    let input: HookInput = {};
    try {
      input = JSON.parse(readStdin()) as HookInput;
    } catch {
      // Not JSON: nothing to record or guard.
    }
    if (registry && mode === 'record') record(input, registry, process.env);
    else if (registry && mode === 'guard') process.stdout.write(guard(input, registry, process.env));
  } catch {
    // Fail open: see the header.
  }
  process.exit(0);
}
