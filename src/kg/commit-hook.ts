/**
 * The post-commit hook `kg wire` adds to a repository: a marked block that
 * runs dist/hook/commit.js in the background. It goes in the repository's
 * own hooks folder, which git never commits and every worktree shares, at
 * the top of a hook that is already there.
 */
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { COMMIT_HOOK_BEGIN as BEGIN, COMMIT_HOOK_END as END } from '../hook/commits';
import { CAPTURE_PATH } from '../hook/payload';
import { shellQuote } from './local-session';
import { REPO_DIR } from './settings';

const SHEBANG = '#!/bin/sh';
const SHELL_SCRIPT = /^#!.*\b(sh|bash|zsh|dash|ksh)\b/;

/**
 * The commit is read, and a rebase noticed, before going to the background:
 * by the time node runs, HEAD may have moved on and the rebase be over. git
 * runs post-commit for each commit a rebase replays, and those aren't new
 * work. node is this one, by its path: a commit from an IDE may not have the
 * shell's PATH.
 */
export function commitHookBlock(serviceUrl: string, vaultPath: string): string {
  const q = shellQuote;
  return [
    BEGIN,
    'kg_dir=$(git rev-parse --git-dir 2>/dev/null) || kg_dir=.git',
    'if [ ! -d "$kg_dir/rebase-merge" ] && [ ! -d "$kg_dir/rebase-apply" ]; then',
    '  kg_commit=$(git rev-parse HEAD 2>/dev/null) || kg_commit=',
    `  kg_node=${q(process.execPath)}`,
    '  [ -x "$kg_node" ] || kg_node=node',
    `  (KG_URL=${q(`${serviceUrl}${CAPTURE_PATH}`)} KG_VAULT_PATH=${q(vaultPath)} \\`,
    `    "$kg_node" ${q(path.join(REPO_DIR, 'dist', 'hook', 'commit.js'))} "$kg_commit" </dev/null >/dev/null 2>&1 &)`,
    'fi',
    END,
  ].join('\n');
}

export type CommitHookPlan =
  | { kind: 'create' | 'add' | 'update' | 'current'; file: string; text: string }
  /** Can't be added without touching something that isn't ours; why, for the user. */
  | { kind: 'skip'; why: string };

function gitLine(root: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile('git', args, { cwd: root }, (err, stdout) => resolve(err ? '' : stdout.trim())));
}

async function hookFile(root: string): Promise<string> {
  return path.resolve(root, await gitLine(root, ['rev-parse', '--git-path', 'hooks']), 'post-commit');
}

function blockRange(text: string): [number, number] | null {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END, start);
  return start < 0 || end < 0 ? null : [start, end + END.length];
}

/** What adding (or bringing up to date) the block would do. Writes nothing. */
export async function planCommitHook(root: string, block: string): Promise<CommitHookPlan> {
  if (await gitLine(root, ['config', 'core.hooksPath'])) {
    return { kind: 'skip', why: "core.hooksPath is set, so its hooks are shared or committed; they're left alone" };
  }
  const file = await hookFile(root);
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat) return { kind: 'create', file, text: `${SHEBANG}\n${block}\n` };
  if (!stat.isFile()) return { kind: 'skip', why: 'the post-commit hook there is a link, or not a file' };
  const text = await fs.readFile(file, 'utf8');
  const ours = blockRange(text);
  if (ours) {
    const next = text.slice(0, ours[0]) + block + text.slice(ours[1]);
    return { kind: next === text ? 'current' : 'update', file, text: next };
  }
  if (!SHELL_SCRIPT.test(text)) return { kind: 'skip', why: "the post-commit hook there isn't a shell script" };
  if (!(stat.mode & 0o100)) return { kind: 'skip', why: "the post-commit hook there is turned off (it isn't executable)" };
  // First, so nothing in the hook (an exit, an exec) comes before it.
  const eol = text.indexOf('\n');
  const [first, rest] = eol < 0 ? [text, ''] : [text.slice(0, eol), text.slice(eol + 1)];
  return { kind: 'add', file, text: `${first}\n${block}\n${rest}` };
}

export async function applyCommitHook(plan: CommitHookPlan): Promise<void> {
  if (plan.kind === 'skip' || plan.kind === 'current') return;
  await fs.mkdir(path.dirname(plan.file), { recursive: true });
  await fs.writeFile(plan.file, plan.text, { mode: 0o755 });
}

/** Takes the block out again, and the file with it when nothing else is in it. */
export async function removeCommitHook(root: string): Promise<boolean> {
  const file = await hookFile(root);
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  const ours = text === null ? null : blockRange(text);
  if (text === null || !ours) return false;
  const left = text.slice(0, ours[0]) + text.slice(ours[1]).replace(/^\n/, '');
  if (left.trim() === SHEBANG) await fs.rm(file);
  else await fs.writeFile(file, left);
  return true;
}
