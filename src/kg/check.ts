/**
 * `kg check`: says whether a wired repository's captures reach the graph, and
 * what to do when they don't. It changes nothing.
 */
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { missedCommits } from '../hook/commits';
import { projectName } from '../hook/io';
import { isInside } from '../hook/payload';
import { listMarkdownFiles, parseNote, today } from '../vault';
import { isNote } from '../vault-format';
import { KgIo } from './io';
import { serviceRunning, startCommand } from './service';
import { KgSettings } from './settings';
import { captureHooks, named, wiringOf } from './wire';

export const CHECK_USAGE = `Usage: kg check [<repo>]

Says whether a repository's captures reach the graph (the one you're in, by
default; any folder in it, or a linked worktree, will do). It changes nothing.

It looks at which service the repository is wired to and whether that answers,
the capture hooks, the commits that couldn't be sent, the Claude Code sessions
that started before the wiring (they don't have the hooks until you /exit and
resume them), and how many notes the vault has for the project.

Exits 1 when a line says TODO.
`;

/** A Claude Code process on this machine. */
export interface RunningSession {
  pid: number;
  startedAt: Date;
  cwd: string;
}

export interface CheckDeps {
  /** The Claude Code sessions running now; null when that can't be told. */
  sessions?: () => Promise<RunningSession[] | null>;
}

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise(resolve =>
    execFile(cmd, args, { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
      // lsof exits 1 when one of several processes is gone; what it printed still counts.
      resolve(err && (typeof err.code !== 'number' || !stdout) ? null : stdout),
    ),
  );
}

/** ps's elapsed time, "[[days-]hours:]minutes:seconds". */
export function elapsedMs(etime: string): number {
  const [clock, days = '0'] = etime.split('-').reverse();
  return clock.split(':').reduce((total, part) => total * 60 + Number(part), 0) * 1000 + Number(days) * 86_400_000;
}

/** The folder each process runs in: from /proc on Linux, else from lsof. Processes it can't read are left out. */
async function foldersOf(pids: number[]): Promise<Map<number, string> | null> {
  const folders = new Map<number, string>();
  if (process.platform === 'linux') {
    for (const pid of pids) {
      const dir = await fs.readlink(`/proc/${pid}/cwd`).catch(() => null);
      if (dir) folders.set(pid, dir);
    }
    return folders;
  }
  // One field per line: p is the pid, n the folder.
  const listed = await run('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn']);
  if (listed === null) return null;
  let pid = 0;
  for (const line of listed.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n')) folders.set(pid, line.slice(1));
  }
  return folders;
}

/** The running processes with this name, or null when ps or lsof can't tell. */
export async function runningSessions(name = 'claude'): Promise<RunningSession[] | null> {
  // Elapsed time rather than the start time, whose format depends on the system and its language.
  const listed = await run('ps', ['-A', '-o', 'pid=', '-o', 'etime=', '-o', 'comm=']);
  if (listed === null) return null;
  const now = Date.now();
  const found = listed
    .split('\n')
    .map(l => /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && path.basename(m[3]) === name)
    .map(m => ({ pid: Number(m[1]), startedAt: new Date(now - elapsedMs(m[2])) }));
  if (found.length === 0) return [];
  const folders = await foldersOf(found.map(p => p.pid));
  return folders && found.flatMap(p => (folders.has(p.pid) ? [{ ...p, cwd: folders.get(p.pid)! }] : []));
}

/** The repository's working trees: its main checkout and every linked worktree. */
async function workingTrees(root: string): Promise<string[]> {
  const listed = (await run('git', ['-C', root, 'worktree', 'list', '--porcelain'])) ?? '';
  const trees = listed.split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice('worktree '.length));
  return [root, ...trees];
}

/** How many notes of the project the vault has, and how many of them are dated today; null without a vault. */
async function countNotes(vault: string, project: string): Promise<{ all: number; today: number } | null> {
  if (!(await fs.stat(vault).catch(() => null))) return null;
  const count = { all: 0, today: 0 };
  for (const rel of (await listMarkdownFiles(vault)).filter(isNote)) {
    const text = await fs.readFile(path.join(vault, rel), 'utf8').catch(() => '');
    if (parseNote(text).frontmatter.project !== project) continue;
    count.all++;
    if (path.basename(rel).startsWith(today())) count.today++;
  }
  return count;
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

export async function checkCommand(
  args: string[],
  io: KgIo,
  settings: () => Promise<KgSettings>,
  deps: CheckDeps = {},
): Promise<number> {
  if (args.length > 1 || args[0]?.startsWith('-')) {
    io.err(CHECK_USAGE);
    return 2;
  }
  let todos = 0;
  const ok = (line: string) => io.out(`  ok    ${line}\n`);
  const note = (line: string) => io.out(`  note  ${line}\n`);
  const todo = (line: string) => {
    todos++;
    io.out(`  TODO  ${line}\n`);
  };

  const { root, service, wiredAt } = await wiringOf(path.resolve(io.cwd, args[0] ?? '.'), await settings());
  io.out(`${root}\n`);
  if (!service || !wiredAt) {
    todo(`not wired: kg wire ${root}`);
    return 1;
  }
  ok(`wired to ${named(service)}`);
  if (await serviceRunning(service)) ok('the service answers');
  else todo(`the service isn't running: ${startCommand(service)}`);

  const hooks = await captureHooks(root, service);
  if (hooks.stop) ok("Claude's turns are captured (Stop hook)");
  else todo('no Stop hook, or an older one: run kg wire again');
  if (hooks.commits.kind === 'current') ok('commits are captured, in every worktree (post-commit hook)');
  else if (hooks.commits.kind === 'skip') note(`commits aren't captured: ${hooks.commits.why}`);
  else todo('the post-commit hook is missing or out of date: run kg wire again');

  const missed = (await missedCommits(root)).length;
  if (missed > 0) todo(`${plural(missed, 'commit')} couldn't be sent: kg backfill --missed --send`);
  else ok('no commit failed to send');

  // A session reads its hooks, skills and MCP servers when it starts.
  const running = await (deps.sessions ?? runningSessions)();
  if (running === null) note("can't tell which sessions are running (ps and lsof are needed)");
  else {
    const trees = await workingTrees(root);
    const here = running.filter(s => trees.some(t => isInside(s.cwd, t)));
    const old = here.filter(s => s.startedAt < wiredAt);
    if (old.length > 0) {
      todo(
        `${plural(old.length, 'session')} started before the wiring (pid ${old.map(s => s.pid).join(', ')}): ` +
          `/exit ${old.length === 1 ? 'it and resume it' : 'them and resume them'} (claude --resume)`,
      );
    } else if (here.length > 0) ok(`${plural(here.length, 'session')} running there, started since the wiring`);
    else ok('no session running there');
  }

  const project = await projectName(root);
  const notes = await countNotes(service.vault, project);
  if (notes) ok(`${plural(notes.all, 'note')} for project ${project}, ${notes.today} of them from today`);
  else todo(`the vault isn't at ${service.vault}`);
  return todos > 0 ? 1 : 0;
}
