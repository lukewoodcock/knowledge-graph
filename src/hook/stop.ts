// Claude Code Stop hook: POSTs the files Claude changed this turn to the
// knowledge-graph webhook. Run as `node dist/hook/stop.js` with the hook JSON on stdin.
//
// It must never get in Claude's way: it prints nothing to stdout, always
// exits 0 (exit 2 would stop Claude from stopping), and gives up after a
// hard deadline whatever is still pending.
import { promises as fs } from 'fs';
import * as path from 'path';
import { capturedByCommits } from './commits';
import { FileEdit, extractLastTurn } from './transcript';
import { StopHookInput, buildPayloads, changedFiles, isInside, loadHookConfig, skipReason } from './payload';
import {
  filesChangedSince,
  gitDiff,
  otherRepoFiles,
  postPayload,
  projectName,
  projectRoot,
  readStdin,
  readText,
} from './io';

const HARD_DEADLINE_MS = 5000;

async function main(): Promise<void> {
  const cfg = loadHookConfig();
  // stderr only, and only when asked: stdout on a Stop hook can be read as a decision.
  const log = (msg: string): void => {
    if (cfg.debug) process.stderr.write(`[knowledge-graph hook] ${msg}\n`);
  };

  const input = JSON.parse((await readStdin(1000)) || '{}') as StopHookInput;
  const skip = skipReason(input, cfg);
  if (skip) return log(`skip: ${skip}`);

  const turn = extractLastTurn(await fs.readFile(input.transcript_path!, 'utf8'));
  if (!turn) return log('skip: no user prompt in transcript');

  /**
   * Leaves out files committed this turn and unchanged since, where the
   * post-commit hook is wired: it sent them with the commit's diff, and with
   * nothing uncommitted left to diff, sending them again would replace those
   * notes with ones made from edit fragments.
   */
  const withoutCommitted = async (edits: FileEdit[], roots: string[]): Promise<FileEdit[]> => {
    if (!turn.startedAt || edits.length === 0) return edits;
    const captured = new Set<string>();
    for (const root of new Set(roots)) {
      const realRoot = await fs.realpath(root).catch(() => root);
      for (const rel of await capturedByCommits(root, new Date(turn.startedAt), cfg.maxFiles)) {
        if (!(await gitDiff(root, path.join(root, rel)))) captured.add(path.join(realRoot, rel));
      }
    }
    if (captured.size === 0) return edits;
    const reals = await Promise.all(edits.map(e => fs.realpath(e.filePath).catch(() => path.resolve(e.filePath))));
    return edits.filter((_, i) => !captured.has(reals[i]));
  };

  // The project root: Claude Code's project directory (where the session
  // started, even if the shell has since cd'd elsewhere), else the cwd, up to
  // the top of its git repository. Without either nothing can be captured.
  const sessionDir = process.env.CLAUDE_PROJECT_DIR || input.cwd;
  if (!sessionDir) return log('skip: no project directory');
  const projectDir = await projectRoot(sessionDir);
  // Files Claude edited outside the project count when they're in another git repository.
  const otherRepos = await otherRepoFiles(turn.edits.map(e => e.filePath).filter(f => !isInside(f, projectDir)));
  const scope = { projectDir, scratchpadDir: input.scratchpad_dir, otherRepos };

  // A shell command (a Python script, sed, a code generator) changes files
  // without an edit tool call. When the turn ran one, git's changed files
  // that were modified after the prompt count too. Turns with no command
  // skip this, so a file the user changes in their editor meanwhile is left
  // alone; in a turn with one, it can't be told apart and is captured.
  const shellFiles = turn.ranCommands && turn.startedAt ? await filesChangedSince(projectDir, new Date(turn.startedAt)) : [];
  // Compared as real paths: git's are, an edit tool's may go through a symlink.
  const editedFiles = new Set(
    await Promise.all(turn.edits.map(e => fs.realpath(e.filePath).catch(() => path.resolve(e.filePath)))),
  );
  const shellEdits: FileEdit[] = [];
  for (const filePath of shellFiles.filter(f => !editedFiles.has(f))) {
    const content = await readText(filePath);
    if (content) shellEdits.push({ tool: 'shell', filePath, content });
  }
  const edits = await withoutCommitted([...turn.edits, ...shellEdits], [projectDir, ...[...otherRepos.values()].map(o => o.root)]);
  const files = changedFiles({ ...turn, edits }, cfg, scope);
  if (files.length === 0) return log('skip: no project files edited this turn');

  // The project's name and the diffs come from git; ask for them all at once.
  // A file in another repository is diffed there.
  const diffs = new Map<string, string>();
  const projectNameLookup = projectName(projectDir);
  await Promise.all(
    files.map(async f => {
      const other = otherRepos.get(f.filePath);
      const diff = other ? gitDiff(other.root, path.join(other.root, other.relPath)) : gitDiff(projectDir, f.filePath);
      diffs.set(f.filePath, await diff);
    }),
  );
  const project = await projectNameLookup;

  const payloads = buildPayloads({ ...turn, edits: files }, { ...scope, diffs, cfg, sessionId: input.session_id, project });
  const results = await Promise.all(payloads.map(p => postPayload(cfg.url, p, cfg.timeoutMs)));
  results.forEach(r => log(r));
}

setTimeout(() => process.exit(0), HARD_DEADLINE_MS).unref();
main()
  .catch(err => {
    if (process.env.KG_DEBUG === '1') process.stderr.write(`[knowledge-graph hook] error: ${String(err)}\n`);
  })
  .finally(() => process.exit(0));
