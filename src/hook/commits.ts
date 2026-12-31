// What a commit gives the graph, shared by the post-commit hook (commit.ts),
// which captures it, kg backfill, which captures older ones, and the Stop
// hook, which leaves out what the post-commit hook captured.
// Every function here resolves rather than throws.
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { projectName } from './io';
import { HookConfig, WebhookPayload, languageFromPath, truncate } from './payload';

/** The first line of the block `kg wire` puts in a repository's post-commit hook. */
export const COMMIT_HOOK_BEGIN = '# >>> knowledge-graph (kg wire)';
export const COMMIT_HOOK_END = '# <<< knowledge-graph';

/** Written by a package manager: they'd take a commit's places without saying anything. */
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'cargo.lock',
  'poetry.lock', 'uv.lock', 'pipfile.lock', 'gemfile.lock', 'composer.lock', 'go.sum', 'flake.lock',
]);

/** Lines git or a tool adds at the end of a message; they name people, not the change. */
const TRAILER = /^(co-authored-by|signed-off-by|reviewed-by|change-id):/i;

function git(root: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise(resolve => {
    execFile(
      'git',
      ['--literal-pathspecs', ...args],
      { cwd: root, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : stdout),
    );
  });
}

/**
 * The files of a commit that are captured, as paths from the repository's
 * root: added or changed text files, without lockfiles, the most changed
 * first, at most `max`. [] for a merge commit, whose changes were captured
 * when they were committed.
 */
export async function committedFiles(root: string, commit: string, max: number, timeoutMs = 5000): Promise<string[]> {
  const parents = (await git(root, ['show', '-s', '--format=%P', commit], timeoutMs)).trim();
  if (parents.includes(' ')) return [];
  // "<added>\t<deleted>\t<path>", NUL-separated; "-" for the counts of a binary file.
  const numstat = await git(
    root,
    ['show', '--format=', '--no-textconv', '--numstat', '-z', '--no-renames', '--diff-filter=AM', commit],
    timeoutMs,
  );
  return numstat
    .split('\0')
    .map(entry => /^\s*(\d+)\t(\d+)\t([\s\S]+)$/.exec(entry))
    .filter((m): m is RegExpExecArray => m !== null)
    .map(m => ({ file: m[3], lines: Number(m[1]) + Number(m[2]) }))
    .filter(f => f.lines > 0 && !LOCKFILES.has(path.basename(f.file).toLowerCase()))
    .sort((a, b) => b.lines - a.lines)
    .slice(0, max)
    .map(f => f.file);
}

/** One file's diff in a commit, of what was committed: a textconv may decrypt it. */
export function commitDiff(root: string, commit: string, file: string, timeoutMs = 5000): Promise<string> {
  return git(root, ['show', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', commit, '--', file], timeoutMs);
}

/** The commit's message, without the lines that name its authors. */
export async function commitMessage(root: string, commit: string, timeoutMs = 5000): Promise<string> {
  const text = await git(root, ['show', '-s', '--format=%B', commit], timeoutMs);
  return text
    .split('\n')
    .filter(l => !TRAILER.test(l.trim()))
    .join('\n')
    .trim();
}

/** A commit's captures: one per file (see committedFiles), with its diff and the commit's message. */
export async function commitPayloads(
  root: string,
  commit: string,
  cfg: HookConfig,
  session?: string,
  timeoutMs = 5000,
): Promise<WebhookPayload[]> {
  const files = await committedFiles(root, commit, cfg.maxFiles, timeoutMs);
  if (files.length === 0) return [];
  const [message, project] = await Promise.all([commitMessage(root, commit, timeoutMs), projectName(root, timeoutMs)]);
  return Promise.all(
    files.map(async file => ({
      file_path: file,
      language: languageFromPath(file),
      description: truncate(message, cfg.maxDescriptionChars),
      changed_code: truncate(await commitDiff(root, commit, file, timeoutMs), cfg.maxCodeChars),
      ...(session ? { session_id: session } : {}),
      project,
    })),
  );
}

/**
 * The list of commits that weren't (fully) sent, one line each, in the git
 * folder every worktree shares, where git status never sees it. It holds
 * times, commits and counts, never file names. null outside a repository.
 */
async function missedFile(root: string): Promise<string | null> {
  const dir = (await git(root, ['rev-parse', '--git-common-dir'], 5000)).trim();
  return dir ? path.resolve(root, dir, 'knowledge-graph.log') : null;
}

/** Notes a commit that wasn't (fully) sent. */
export async function noteMissed(root: string, commit: string, what: string): Promise<void> {
  const file = await missedFile(root);
  // With nowhere to say it, there's nothing more to do.
  if (file) await fs.appendFile(file, `${new Date().toISOString()} ${commit.slice(0, 10)} ${what}\n`).catch(() => {});
}

/**
 * The commits on that list, as full hashes, oldest first. Left out: those no
 * local branch has any more (amended, or rebased), which there's no point in
 * sending.
 */
export async function missedCommits(root: string): Promise<string[]> {
  const file = await missedFile(root);
  const text = file ? await fs.readFile(file, 'utf8').catch(() => '') : '';
  const listed = new Set(text.split('\n').map(l => l.split(' ')[1]).filter(h => /^[0-9a-f]{10}$/.test(h ?? '')));
  const found: { hash: string; at: number }[] = [];
  for (const h of listed) {
    if (!(await git(root, ['for-each-ref', '--count=1', '--contains', h, 'refs/heads'], 5000))) continue;
    const [hash, at] = (await git(root, ['show', '-s', '--format=%H %ct', h], 5000)).trim().split(' ');
    if (hash) found.push({ hash, at: Number(at) });
  }
  return found.sort((a, b) => a.at - b.at).map(c => c.hash);
}

/** Takes commits off the list, once they have been sent, and the list away with its last line. */
export async function clearMissed(root: string, commits: string[]): Promise<void> {
  const file = await missedFile(root);
  const text = file ? await fs.readFile(file, 'utf8').catch(() => null) : null;
  if (!file || text === null) return;
  const sent = new Set(commits.map(c => c.slice(0, 10)));
  const left = text.split('\n').filter(l => l && !sent.has(l.split(' ')[1]));
  if (left.length === 0) await fs.rm(file, { force: true });
  else await fs.writeFile(file, left.map(l => `${l}\n`).join(''));
}

/** Whether the repository's post-commit hook is wired, so its commits are captured. */
async function commitsAreCaptured(root: string, timeoutMs: number): Promise<boolean> {
  const hooks = (await git(root, ['rev-parse', '--git-path', 'hooks'], timeoutMs)).trim();
  if (!hooks) return false;
  const text = await fs.readFile(path.resolve(root, hooks, 'post-commit'), 'utf8').catch(() => '');
  return text.includes(COMMIT_HOOK_BEGIN);
}

/**
 * The files the post-commit hook captured from commits made in this working
 * tree at or after `since`, as paths from its root. Read from the reflog,
 * which tells a commit made here from one that arrived by a pull or was
 * replayed by a rebase. Empty when the hook isn't wired.
 */
export async function capturedByCommits(root: string, since: Date, max: number, timeoutMs = 1000): Promise<Set<string>> {
  if (!(await commitsAreCaptured(root, timeoutMs))) return new Set();
  const log = await git(root, ['log', '-g', '-n', '50', '--date=unix', '--format=%H%x09%gd%x09%gs', 'HEAD'], timeoutMs);
  const from = Math.floor(since.getTime() / 1000);
  const commits = log
    .split('\n')
    .map(l => l.split('\t'))
    .filter(([, when, what]) => Number(/@\{(\d+)\}$/.exec(when ?? '')?.[1] ?? 0) >= from && /^commit( \((initial|amend)\))?:/.test(what ?? ''))
    .map(([commit]) => commit);
  const files = await Promise.all(commits.map(c => committedFiles(root, c, max, timeoutMs)));
  return new Set(files.flat());
}
