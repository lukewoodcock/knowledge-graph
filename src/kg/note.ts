/**
 * `kg note`: saves a note you write as a memo, with no session and no model
 * writing it. It sends through the same code as /remember (remember.ts), so
 * the memo is stamped with the session and the project the same way.
 */
import { execFile, spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { projectName } from '../hook/io';
import { remember } from '../remember';
import { KgIo } from './io';
import { KgSettings } from './settings';
import { ensureSandbox, mainUrl, sandboxUrl } from './service';

export const NOTE_USAGE = `Usage: kg note <kind> "<title>" [-m <body>] [-f <file>]... [-t <ticket>] [-s <sandbox>] [-n]

Saves a note you write into the knowledge graph as a memo, with no Claude Code
session and no model writing it. The service files it: saves it in the vault,
links it to related notes and indexes it.

  kind   todo | decision | learning | snippet | conversation
  -m     the body; without it, the body comes from a pipe or file on stdin, or
         else your editor opens ($VISUAL, $EDITOR, git's core.editor, else nano)
  -f     a file the note is about, relative to the repository root (repeatable)
  -t     the ticket (default $KG_TICKET). The title starts with it, and its notes
         share a session, so they link up. Without one: a session per day.
  -s     save into a sandbox (default $KG_SANDBOX), started if needed
  -n     dry run: print the memo instead of sending it

The project is the git repository you're in (or the folder's name), as for
captures.
`;

const KINDS = ['todo', 'decision', 'learning', 'snippet', 'conversation'];

export interface NoteDeps {
  /** Today, for the session of a note without a ticket. */
  now?: () => Date;
  /** Starts a sandbox if need be and returns its URL. */
  sandbox?: (name: string) => Promise<string>;
}

interface NoteArgs {
  kind: string;
  title: string;
  body: string | null;
  files: string[];
  ticket: string;
  sandbox: string;
  dryRun: boolean;
}

class NoteUsage extends Error {}
/** Nothing is sent, for the reason in the message. */
class NotSent extends Error {}

function parse(args: string[], env: NodeJS.ProcessEnv): NoteArgs {
  const [kind, title, ...rest] = args;
  if (!kind || !title) throw new NoteUsage('');
  if (!KINDS.includes(kind)) throw new NoteUsage(`kind must be one of: ${KINDS.join(' ')}.`);
  const a: NoteArgs = {
    kind,
    title,
    body: null,
    files: [],
    ticket: env.KG_TICKET ?? '',
    sandbox: env.KG_SANDBOX ?? '',
    dryRun: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const opt = rest[i];
    const value = () => {
      if (i + 1 >= rest.length) throw new NoteUsage(`${opt} needs a value.`);
      return rest[++i];
    };
    if (opt === '-m') a.body = value();
    else if (opt === '-f') a.files.push(value());
    else if (opt === '-t') a.ticket = value();
    else if (opt === '-s') a.sandbox = value();
    else if (opt === '-n') a.dryRun = true;
    else throw new NoteUsage(`unknown argument ${opt} (put the title in quotes).`);
  }
  return a;
}

function day(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function gitEditor(cwd: string): Promise<string> {
  return new Promise(resolve =>
    execFile('git', ['config', 'core.editor'], { cwd, timeout: 2000 }, (err, stdout) => resolve(err ? '' : stdout.trim())),
  );
}

/** Opens the editor on a template; returns what was written, without # lines and without a lone context line. */
async function fromEditor(io: KgIo, a: NoteArgs, project: string): Promise<string> {
  const editor = io.env.VISUAL || io.env.EDITOR || (await gitEditor(io.cwd)) || 'nano';
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-note-'));
  const file = path.join(dir, 'note.md');
  const context = [a.ticket ? `ticket ${a.ticket}` : '', `project ${project}`, a.files.length ? `files ${a.files.join(' ')}` : '']
    .filter(Boolean)
    .join(', ');
  try {
    await fs.writeFile(
      file,
      `# ${a.kind}: ${a.title}\n` +
        '# Write the note below. Lines starting with # are dropped. Save and close to send;\n' +
        "# leave it empty to send nothing. Start with the context: you'll read it cold later.\n" +
        `\nContext: ${context}.\n\n`,
    );
    // Through the shell, as git runs it, so an editor command can have arguments ("idea --wait").
    const ok = await new Promise<boolean>(resolve => {
      const child = spawn('/bin/sh', ['-c', `${editor} "$1"`, 'sh', file], { stdio: 'inherit', cwd: io.cwd, env: io.env });
      child.on('error', () => resolve(false));
      child.on('exit', code => resolve(code === 0));
    });
    if (!ok) throw new NotSent('the editor failed; nothing sent.');
    const body = (await fs.readFile(file, 'utf8'))
      .split('\n')
      .filter(l => !l.startsWith('#'))
      .join('\n');
    const meaningful = body.split('\n').filter(l => !l.startsWith('Context: ')).join('').trim();
    return meaningful ? body : '';
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function noteCommand(
  args: string[],
  io: KgIo,
  settings: () => Promise<KgSettings>,
  deps: NoteDeps = {},
): Promise<number> {
  let a: NoteArgs;
  try {
    a = parse(args, io.env);
  } catch (err) {
    io.err(err instanceof NoteUsage && err.message ? `kg note: ${err.message}\n` : NOTE_USAGE);
    return 2;
  }
  const project = await projectName(io.cwd);
  const title = a.ticket && !a.title.includes(a.ticket) ? `${a.ticket}: ${a.title}` : a.title;
  const session = a.ticket || `notes-${day((deps.now ?? (() => new Date()))())}`;

  let body: string;
  try {
    if (a.body !== null) body = a.body;
    // Only a real pipe or file counts: a terminal (or no stdin) opens the editor instead of waiting.
    else if (io.stdin.kind === 'pipe' || io.stdin.kind === 'file') body = await io.stdin.read();
    else body = await fromEditor(io, a, project);
    if (!body.trim()) throw new NotSent('the note is empty; nothing sent.');
  } catch (err) {
    if (err instanceof NotSent) {
      io.err(`kg note: ${err.message}\n`);
      return 1;
    }
    throw err;
  }

  const memo: Record<string, unknown> = { kind: a.kind, title, body: body.trim() };
  if (a.files.length) memo.files = a.files;
  const memos = JSON.stringify([memo], null, 2);

  let url: string;
  if (a.dryRun) {
    url = a.sandbox
      ? await sandboxUrl(await settings(), a.sandbox).catch(() => `(sandbox ${a.sandbox}, not created yet)`)
      : '';
    io.out(`project: ${project}, session: ${session}${a.sandbox ? `, sandbox: ${a.sandbox} (${url})` : ''}\n${memos}\n`);
    return 0;
  }
  if (a.sandbox) {
    const start = deps.sandbox ?? (async (name: string) => ensureSandbox(await settings(), name, io, () => {}));
    url = await start(a.sandbox);
  } else {
    url = io.env.KG_SERVICE_URL || mainUrl(await settings());
  }
  return remember(['--session', session, '--project-dir', io.cwd], memos, { ...io.env, KG_SERVICE_URL: url }, line =>
    io.out(`${line}\n`),
  );
}
