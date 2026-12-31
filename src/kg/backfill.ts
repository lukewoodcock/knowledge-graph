/**
 * `kg backfill`: captures work from before a repository was wired, or from
 * while its service was off. Commits go as the post-commit hook would have
 * sent them; a Claude Code session goes as its Stop hook would have, replayed
 * from the transcript.
 *
 * It lists what it would send, and sends only with --send. It never picks a
 * vault: everything goes to the service the repository is wired to.
 */
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { clearMissed, commitPayloads, missedCommits } from '../hook/commits';
import { gitDiff, postPayload, projectName, projectRoot, readText } from '../hook/io';
import { CAPTURE_PATH, HookConfig, WebhookPayload, buildPayloads, changedFiles, isInside, loadHookConfig } from '../hook/payload';
import { extractTurns, sessionFolder } from '../hook/transcript';
import { KgIo } from './io';
import { ServiceRef, serviceRunning, startCommand } from './service';
import { KgError, KgSettings } from './settings';
import { named, wiringOf } from './wire';

const DEFAULT_SINCE = '7 days ago';

export const BACKFILL_USAGE = `Usage: kg backfill [<repo>] [--since <when>] [--branch <name>] [--send]
       kg backfill --missed [<repo>] [--send]
       kg backfill --session <file> [<repo>] [--only <file>]... [--whole-file] [--send]

Sends work from before a repository was wired, or from while its service was
off, to the service the repository is wired to (kg wire). Without --send it only
lists what it would send.

Commits, oldest first, as the post-commit hook would have sent them:
  <repo>          any folder in the repository; default the one you're in
  --since <when>  git's date syntax; default "${DEFAULT_SINCE}"
  --branch <name> only this branch; default every local branch, so worktrees' too
  --missed        only the commits the hook couldn't send, however old (see kg check)
At most 5 files a commit (KG_MAX_FILES), the most changed first; no merges,
lockfiles, binaries or deletions. When several commits changed a file, its note
ends up describing the newest.

A Claude Code session, one capture per file, with the prompt of the last turn
that changed it:
  --session <file>  the session's transcript, ~/.claude/projects/<folder>/<id>.jsonl
  <repo>          default the repository the session started in
  --only <file>   only this file, as listed (repeatable)
  --whole-file    send a file git has no diff for as it is now, rather than the
                  text of its last edit
Only files Claude's edit tools changed, in that repository: what a shell command
changed isn't in a transcript.

Notes are dated today. The service writes them one at a time; what is still
waiting when it stops is lost.
`;

class BackfillUsage extends Error {}

interface BackfillArgs {
  repo?: string;
  since?: string;
  branch?: string;
  missed: boolean;
  session?: string;
  only: string[];
  wholeFile: boolean;
  send: boolean;
}

function parse(args: string[]): BackfillArgs {
  const a: BackfillArgs = { missed: false, only: [], wholeFile: false, send: false };
  for (let i = 0; i < args.length; i++) {
    const opt = args[i];
    const value = () => {
      if (!args[i + 1]) throw new BackfillUsage(`${opt} needs a value.`);
      return args[++i];
    };
    if (opt === '--send') a.send = true;
    else if (opt === '--missed') a.missed = true;
    else if (opt === '--whole-file') a.wholeFile = true;
    else if (opt === '--since') a.since = value();
    else if (opt === '--branch') a.branch = value();
    else if (opt === '--session') a.session = value();
    else if (opt === '--only') a.only.push(value());
    else if (opt.startsWith('-')) throw new BackfillUsage(`unknown option ${opt}.`);
    else if (a.repo !== undefined) throw new BackfillUsage('give one repository.');
    else a.repo = opt;
  }
  if (a.missed && (a.since || a.branch || a.session)) throw new BackfillUsage('--missed goes with no other choice of what to send.');
  if (a.session ? a.since || a.branch : a.only.length > 0 || a.wholeFile) {
    throw new BackfillUsage('--since and --branch are for commits; --only and --whole-file are for --session.');
  }
  return a;
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

function git(root: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise(resolve =>
    execFile('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout) })),
  );
}

const real = (p: string) => fs.realpath(p).catch(() => path.resolve(p));

/** The wired repository `dir` is in; a KgError when it isn't wired, or is the vault itself. */
async function wired(dir: string, settings: KgSettings): Promise<{ root: string; service: ServiceRef }> {
  const { root, service } = await wiringOf(dir, settings);
  if (!service) throw new KgError(`${root} isn't wired, so there is nowhere to send it (kg wire).`);
  // Feedback loop guard, as in the hooks: a vault kept in git.
  if (isInside(await real(root), await real(service.vault))) throw new KgError(`${root} is the vault; its notes don't go back into it.`);
  return { root, service };
}

/** The hooks' settings, sending to `service` whatever the session this is run from says. */
function hookConfig(io: KgIo, service: ServiceRef, over: NodeJS.ProcessEnv = {}): HookConfig {
  return loadHookConfig({
    KG_URL: `${service.url}${CAPTURE_PATH}`,
    KG_VAULT_PATH: service.vault,
    KG_MAX_FILES: io.env.KG_MAX_FILES,
    KG_TIMEOUT_MS: io.env.KG_TIMEOUT_MS,
    ...over,
  });
}

async function checkRunning(service: ServiceRef): Promise<void> {
  if (!(await serviceRunning(service))) throw new KgError(`the service isn't running at ${service.url} (${startCommand(service)}).`);
}

/** Posts captures and returns the files that weren't accepted. */
async function post(cfg: HookConfig, payloads: WebhookPayload[]): Promise<string[]> {
  const results = await Promise.all(payloads.map(p => postPayload(cfg.url, p, cfg.timeoutMs)));
  return payloads.filter((_, i) => !results[i].startsWith('2')).map(p => p.file_path);
}

const AFTER_SENDING = 'The service writes the notes one at a time; keep it running until they are there.\n';

interface Commit {
  hash: string;
  short: string;
  date: string;
  subject: string;
}

const COMMIT_FORMAT = ['--date=short', '--format=%H%x09%h%x09%ad%x09%s'];

function parseCommits(log: string): Commit[] {
  return log
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [hash, short, date, ...subject] = line.split('\t');
      return { hash, short, date, subject: subject.join('\t') };
    });
}

/** The commits the post-commit hook couldn't send, oldest first. */
async function commitsMissed(root: string): Promise<Commit[]> {
  const hashes = await missedCommits(root);
  if (hashes.length === 0) return [];
  return parseCommits((await git(root, ['show', '-s', ...COMMIT_FORMAT, ...hashes, '--'])).stdout);
}

/** The commits since `since`, oldest first, without merges. */
async function commitsSince(root: string, since: string, branch: string | undefined): Promise<Commit[]> {
  const ref = `refs/heads/${branch}`;
  if (branch && !(await git(root, ['show-ref', '--verify', '--quiet', ref])).ok) throw new KgError(`no local branch ${branch}.`);
  const log = await git(root, [
    'log', '--reverse', '--no-merges', `--since=${since}`, ...COMMIT_FORMAT, branch ? ref : '--branches', '--',
  ]);
  if (!log.ok) throw new KgError(`git log failed in ${root}.`);
  return parseCommits(log.stdout);
}

async function backfillCommits(a: BackfillArgs, io: KgIo, settings: KgSettings): Promise<number> {
  const { root, service } = await wired(path.resolve(io.cwd, a.repo ?? '.'), settings);
  const cfg = hookConfig(io, service);
  const since = a.since ?? DEFAULT_SINCE;
  const all: (Commit & { payloads: WebhookPayload[] })[] = [];
  for (const c of a.missed ? await commitsMissed(root) : await commitsSince(root, since, a.branch)) all.push({ ...c, payloads: await commitPayloads(root, c.hash, cfg) });
  const commits = all.filter(c => c.payloads.length > 0);
  if (commits.length === 0) {
    io.out(a.missed ? 'No missed commits to send.\n' : `No commits to send since ${since}.\n`);
    return 0;
  }
  if (a.send) await checkRunning(service);

  const missed: Commit[] = [];
  const sent: string[] = [];
  let files = 0;
  for (const c of commits) {
    io.out(`${c.short} ${c.date} ${c.subject} (${count(c.payloads.length, 'file')})\n`);
    if (!a.send) continue;
    const refused = await post(cfg, c.payloads);
    files += c.payloads.length - refused.length;
    if (refused.length > 0) missed.push(c);
    else sent.push(c.hash);
  }

  const without = all.length - commits.length;
  if (without > 0) io.out(`${count(without, 'other commit')} ${without === 1 ? 'has' : 'have'} no file to capture.\n`);
  if (!a.send) {
    io.out(`\n${count(commits.length, 'commit')} would go to ${named(service)}, vault ${service.vault}. Add --send to send them.\n`);
    return 0;
  }
  await clearMissed(root, sent);
  io.out(`\nSent ${count(sent.length, 'commit')} (${count(files, 'file')}) to ${named(service)}. ${AFTER_SENDING}`);
  if (missed.length > 0) {
    io.err(`kg backfill: ${missed.length} of ${count(commits.length, 'commit')} weren't fully sent: ${missed.map(c => c.short).join(', ')}\n`);
    return 1;
  }
  return 0;
}

interface Replayed {
  payload: WebhookPayload;
  /** The day of the turn, when the transcript says. */
  date: string;
  /** Where the capture's text comes from, for the listing. */
  source: 'git diff' | 'the whole file' | "the edit's text";
}

async function backfillSession(a: BackfillArgs, io: KgIo, settings: KgSettings): Promise<number> {
  const file = path.resolve(io.cwd, a.session!);
  let transcript: string;
  try {
    transcript = await fs.readFile(file, 'utf8');
  } catch (err) {
    throw new KgError(`can't read ${file} (${(err as Error).message}).`);
  }
  const turns = extractTurns(transcript);
  if (turns.length === 0) throw new KgError(`${file} has no prompt in it; is it a Claude Code transcript?`);
  const dir = a.repo !== undefined ? path.resolve(io.cwd, a.repo) : sessionFolder(transcript);
  if (!dir || !(await fs.stat(dir).catch(() => null))) {
    throw new KgError(`the folder the session started in ${dir ? `(${dir}) is gone` : "isn't in the transcript"}; give the repository.`);
  }
  const { service } = await wired(dir, settings);
  // Unlike the hook, every file: this is the whole session, and you see the list first.
  const cfg = hookConfig(io, service, { KG_MAX_FILES: String(Number.MAX_SAFE_INTEGER) });
  // The session's own checkout, which may be a linked worktree.
  const projectDir = await projectRoot(dir);
  const project = await projectName(projectDir);
  const session = path.basename(file, '.jsonl');

  // The last turn that changed each file. Claude Code's own settings (.claude/) aren't work worth a note.
  const claudeDir = path.join(projectDir, '.claude');
  const lastTurn = new Map<string, number>();
  const outside = new Set<string>();
  turns.forEach((turn, i) => {
    for (const e of turn.edits) if (!isInside(e.filePath, projectDir)) outside.add(e.filePath);
    for (const e of changedFiles(turn, cfg, { projectDir })) if (!isInside(e.filePath, claudeDir)) lastTurn.set(e.filePath, i);
  });

  const replayed: Replayed[] = [];
  for (const [i, turn] of turns.entries()) {
    const edits = turn.edits.filter(e => lastTurn.get(e.filePath) === i);
    const diffs = new Map<string, string>();
    const sources = new Map<string, Replayed['source']>();
    for (const f of new Set(edits.map(e => e.filePath))) {
      const diff = await gitDiff(projectDir, f);
      const whole = !diff && a.wholeFile ? await readText(f) : '';
      diffs.set(f, diff || whole);
      sources.set(path.relative(projectDir, f), diff ? 'git diff' : whole ? 'the whole file' : "the edit's text");
    }
    for (const payload of buildPayloads({ ...turn, edits }, { projectDir, diffs, cfg, sessionId: session, project })) {
      replayed.push({ payload, date: (turn.startedAt ?? '').slice(0, 10), source: sources.get(payload.file_path)! });
    }
  }

  const unknown = a.only.filter(f => !replayed.some(r => r.payload.file_path === f));
  if (unknown.length > 0) throw new KgError(`the session changed no file ${unknown.join(', ')} in ${project} with an edit tool.`);
  const chosen = a.only.length > 0 ? replayed.filter(r => a.only.includes(r.payload.file_path)) : replayed;
  if (outside.size > 0) io.out(`${count(outside.size, 'file')} outside ${project} left out.\n`);
  if (chosen.length === 0) {
    io.out(`The session changed no file in ${project} with an edit tool.\n`);
    return 0;
  }
  if (a.send) await checkRunning(service);

  const refused: string[] = [];
  for (const { payload, date, source } of chosen) {
    io.out(`${date ? `${date} ` : ''}${payload.file_path} (${count(payload.changed_code.length, 'character')}, ${source})\n`);
    if (a.send) refused.push(...(await post(cfg, [payload])));
  }
  if (!a.send) {
    io.out(`\n${count(chosen.length, 'file')} would go to ${named(service)}, vault ${service.vault}. Add --send to send them.\n`);
    return 0;
  }
  io.out(`\nSent ${count(chosen.length - refused.length, 'file')} to ${named(service)}. ${AFTER_SENDING}`);
  if (refused.length > 0) {
    io.err(`kg backfill: ${refused.length} of ${count(chosen.length, 'file')} weren't sent: ${refused.join(', ')}\n`);
    return 1;
  }
  return 0;
}

export async function backfillCommand(args: string[], io: KgIo, settings: () => Promise<KgSettings>): Promise<number> {
  let a: BackfillArgs;
  try {
    a = parse(args);
  } catch (err) {
    if (!(err instanceof BackfillUsage)) throw err;
    io.err(`kg backfill: ${err.message}\n\n${BACKFILL_USAGE}`);
    return 2;
  }
  const s = await settings();
  return a.session !== undefined ? backfillSession(a, io, s) : backfillCommits(a, io, s);
}
