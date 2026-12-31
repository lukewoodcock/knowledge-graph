// Side effects shared by the hooks and /remember: reading stdin, asking git
// for diffs and the project's root and name, and posting code captures.
// Every function here resolves rather than throws, so a failure can never
// reach Claude.
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OtherRepo, WebhookPayload, isInside } from './payload';

export function readStdin(timeoutMs: number): Promise<string> {
  return new Promise(resolve => {
    let data = '';
    const done = () => resolve(data);
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => (data += chunk));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on('error', done);
  });
}

/**
 * Uncommitted changes to one file vs HEAD (staged + unstaged), or '' when
 * there's no repo, the file is untracked, or git is slow.
 */
export function gitDiff(cwd: string, filePath: string, timeoutMs = 1000): Promise<string> {
  return new Promise(resolve => {
    execFile(
      'git',
      ['diff', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD', '--', filePath],
      { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : stdout),
    );
  });
}

/**
 * Files in the project's git working tree that differ from HEAD or are new
 * (git-ignored ones left out) and were last modified at or after `since`, as
 * absolute paths. Deleted files are left out, since there's nothing to read.
 * [] outside a repo or when git is slow.
 */
export async function filesChangedSince(projectDir: string, since: Date, timeoutMs = 1000): Promise<string[]> {
  const status = await new Promise<string>(resolve => {
    execFile(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { cwd: projectDir, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : stdout),
    );
  });

  // Entries are "XY path", NUL-separated; a rename or copy is followed by
  // its old path as an entry of its own.
  const paths: string[] = [];
  const entries = status.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    if (xy.includes('R') || xy.includes('C')) i++;
    if (xy.includes('D')) continue;
    paths.push(path.join(projectDir, entry.slice(3)));
  }

  const changed = await Promise.all(
    paths.map(async p => {
      try {
        return (await fs.stat(p)).mtimeMs >= since.getTime() ? p : null;
      } catch {
        return null;
      }
    }),
  );
  return changed.filter((p): p is string => p !== null);
}

/** A text file's contents, or '' when it's missing, over `maxBytes`, or binary. */
export async function readText(filePath: string, maxBytes = 256 * 1024): Promise<string> {
  try {
    if ((await fs.stat(filePath)).size > maxBytes) return '';
    const text = await fs.readFile(filePath, 'utf8');
    return text.includes('\0') ? '' : text;
  } catch {
    return '';
  }
}

/** The top of the git working tree a directory is in, or null outside one (or when git is slow). */
export function gitRoot(dir: string, timeoutMs = 1000): Promise<string | null> {
  return new Promise(resolve => {
    execFile('git', ['rev-parse', '--show-toplevel'], { cwd: dir, timeout: timeoutMs }, (err, stdout) =>
      resolve(err || !stdout.trim() ? null : stdout.trim()),
    );
  });
}

/**
 * The root of the project a directory belongs to: the top of its git
 * working tree (a linked worktree's own folder), or the directory itself
 * outside one (or when git is slow).
 */
export async function projectRoot(dir: string, timeoutMs = 1000): Promise<string> {
  return (await gitRoot(dir, timeoutMs)) ?? path.resolve(dir);
}

/** True when git says the repository at `root` doesn't ignore the file; false when it does, or when git can't say. */
function notIgnored(root: string, filePath: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    // Exit 0: ignored. Exit 1: not ignored. Anything else is an error.
    execFile('git', ['check-ignore', '-q', '--', filePath], { cwd: root, timeout: timeoutMs }, err =>
      resolve(err?.code === 1),
    );
  });
}

/**
 * Which of the files Claude edited outside the session's project are in a
 * git repository of their own: a session often changes a related repository
 * next to its own. Keyed by the path as edited. Left out: files outside any
 * repository, files their repository ignores, files that are gone, and
 * anything in Claude Code's own folder (CLAUDE_CONFIG_DIR, or ~/.claude),
 * whose memory and settings files aren't anyone's code even when that
 * folder is kept in git.
 */
export async function otherRepoFiles(filePaths: string[], timeoutMs = 1000): Promise<Map<string, OtherRepo>> {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const claudeRealDir = await fs.realpath(claudeDir).catch(() => path.resolve(claudeDir));
  const names = new Map<string, Promise<string>>();

  const found = await Promise.all(
    [...new Set(filePaths)].map(async (filePath): Promise<[string, OtherRepo] | null> => {
      // Real paths throughout: git's are, an edit tool's may go through a symlink.
      const real = await fs.realpath(filePath).catch(() => null);
      if (!real || isInside(real, claudeRealDir)) return null;
      const root = await gitRoot(path.dirname(real), timeoutMs);
      if (!root || !(await notIgnored(root, real, timeoutMs))) return null;
      if (!names.has(root)) names.set(root, projectName(root, timeoutMs));
      return [filePath, { root, project: await names.get(root)!, relPath: path.relative(root, real) }];
    }),
  );
  return new Map(found.filter((f): f is [string, OtherRepo] => f !== null));
}

/**
 * The project a working directory belongs to: the name of its git
 * repository, or the directory's own name outside one (or when git is slow).
 * Uses the repository's common git dir, so a linked worktree is named after
 * the main repository rather than the worktree's folder.
 */
export function projectName(cwd: string, timeoutMs = 1000): Promise<string> {
  const fallback = path.basename(path.resolve(cwd));
  return new Promise(resolve => {
    execFile(
      'git',
      ['rev-parse', '--show-toplevel', '--git-common-dir'],
      { cwd, timeout: timeoutMs },
      (err, stdout) => {
        if (err) return resolve(fallback);
        const [toplevel, commonDir] = stdout.trim().split('\n');
        if (!toplevel || !commonDir) return resolve(fallback);
        const common = path.resolve(cwd, commonDir);
        // A normal repo or a linked worktree: <repo>/.git. Anything else
        // (a submodule's .git/modules/x, say) goes by its top-level folder.
        const repoDir = path.basename(common) === '.git' ? path.dirname(common) : toplevel;
        resolve(path.basename(repoDir) || fallback);
      },
    );
  });
}

export async function postPayload(
  url: string,
  payload: WebhookPayload,
  timeoutMs: number,
): Promise<string> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return `${res.status} ${payload.file_path}`;
  } catch (err) {
    return `failed ${payload.file_path}: ${String(err)}`;
  }
}
