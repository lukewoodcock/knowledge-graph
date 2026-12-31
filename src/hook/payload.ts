// Pure pieces of the Stop hook: config, skip rules, and webhook payloads.
import * as path from 'path';
import { FileEdit, Turn, uniqueFiles } from './transcript';
import { positiveInt } from '../env';

/** The subset of the Stop hook stdin JSON we use. */
export interface StopHookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  /** The session's scratchpad (Claude Code 2.1.257+): temporary files, never project work. */
  scratchpad_dir?: string;
  hook_event_name?: string;
  stop_hook_active?: boolean;
}

/** Same shape the webhook accepts (see src/server.ts). */
export interface WebhookPayload {
  file_path: string;
  language: string;
  description: string;
  changed_code: string;
  /** The Claude Code session the turn belongs to. */
  session_id?: string;
  /** The project the session works in (see projectName in io.ts). */
  project?: string;
}

export interface HookConfig {
  url: string;
  disabled: boolean;
  vaultPath?: string;
  timeoutMs: number;
  maxFiles: number;
  maxCodeChars: number;
  maxDescriptionChars: number;
  debug: boolean;
}

/** Where a service takes captures, after its URL. */
export const CAPTURE_PATH = '/webhook/knowledge-graph/trigger';
export const DEFAULT_URL = `http://localhost:5678${CAPTURE_PATH}`;

/**
 * KG_CAPTURE_URL comes from the session (`kg local` in a sandbox), and wins over
 * both the KG_URL set in the hook's command and KG_DISABLE: the session also sets
 * KG_DISABLE=1, so a hook too old to know KG_CAPTURE_URL does nothing rather
 * than send the captures where the folder is wired.
 */
export function loadHookConfig(env: NodeJS.ProcessEnv = process.env): HookConfig {
  const capture = env.KG_CAPTURE_URL || undefined;
  return {
    url: capture ?? (env.KG_URL || DEFAULT_URL),
    disabled: !capture && env.KG_DISABLE === '1',
    vaultPath: env.KG_VAULT_PATH || undefined,
    timeoutMs: positiveInt(env.KG_TIMEOUT_MS, 2000),
    maxFiles: positiveInt(env.KG_MAX_FILES, 5),
    maxCodeChars: 4000,
    maxDescriptionChars: 1000,
    debug: env.KG_DEBUG === '1',
  };
}

/** True if `child` is `parent` or somewhere below it. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Why the hook should do nothing, or null to proceed. */
export function skipReason(input: StopHookInput, cfg: HookConfig): string | null {
  if (cfg.disabled) return 'KG_DISABLE=1';
  if (input.stop_hook_active) return 'stop_hook_active';
  if (input.hook_event_name && input.hook_event_name !== 'Stop') return `event ${input.hook_event_name}`;
  if (!input.transcript_path) return 'no transcript_path';
  // Feedback loop guard: a Claude session working in the vault itself.
  if (cfg.vaultPath && input.cwd && isInside(input.cwd, cfg.vaultPath)) return 'cwd is inside the vault';
  return null;
}

const LANGUAGES: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.java': 'java',
  '.kt': 'kotlin', '.kts': 'kotlin', '.scala': 'scala', '.sc': 'scala', '.swift': 'swift',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp', '.cs': 'csharp',
  '.php': 'php', '.sh': 'bash', '.bash': 'bash', '.zsh': 'zsh', '.sql': 'sql',
  '.html': 'html', '.css': 'css', '.scss': 'scss', '.vue': 'vue', '.svelte': 'svelte',
  '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.xml': 'xml',
  '.md': 'markdown', '.ipynb': 'python', '.tf': 'terraform', '.lua': 'lua',
  '.ex': 'elixir', '.exs': 'elixir', '.hs': 'haskell', '.dart': 'dart', '.r': 'r',
};

const FILENAMES: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
};

export function languageFromPath(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  return FILENAMES[base] ?? LANGUAGES[path.extname(base)] ?? 'unknown';
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]`;
}

/** Path relative to the project when the file is inside it, so notes get readable titles. */
export function displayPath(filePath: string, projectDir?: string): string {
  if (!projectDir || !path.isAbsolute(filePath) || !isInside(filePath, projectDir)) return filePath;
  return path.relative(projectDir, filePath);
}

/** The other git repository a file edited outside the session's project is in. */
export interface OtherRepo {
  /** The top of that repository's working tree. */
  root: string;
  /** Its name, which the capture carries as its project. */
  project: string;
  /** The file's path from that root. */
  relPath: string;
}

/** Where the session works, which decides which edited files are code captures. */
export interface CaptureScope {
  /** The session's project root; a file outside it is captured only when it's in `otherRepos`. */
  projectDir?: string;
  /** The session's scratchpad (temporary files, such as /remember's memos file). */
  scratchpadDir?: string;
  /** The files edited outside the project that are in another git repository, by their path as edited (see otherRepoFiles in io.ts). */
  otherRepos?: Map<string, OtherRepo>;
}

/**
 * One payload per changed file (deduped, capped at cfg.maxFiles), all
 * sharing the turn's prompt as the description, each path relative to the
 * project. `diffs` maps a file path to its git diff; files without one fall
 * back to the tool input's new text. Only files inside the project or in
 * another git repository become captures (see changedFiles); one in another
 * repository has its path from that repository's root and that repository
 * as its project. Each payload carries the session id and project when
 * they're known.
 */
export function buildPayloads(
  turn: Turn,
  opts: CaptureScope & {
    diffs?: Map<string, string>;
    cfg: HookConfig;
    sessionId?: string;
    project?: string;
  },
): WebhookPayload[] {
  const { diffs, cfg, sessionId, project, projectDir, otherRepos } = opts;
  const description = truncate(turn.prompt, cfg.maxDescriptionChars);

  return changedFiles(turn, cfg, opts).map((e: FileEdit) => {
    const other = otherRepos?.get(e.filePath);
    const fileProject = other?.project ?? project;
    return {
      file_path: other?.relPath ?? displayPath(e.filePath, projectDir),
      language: languageFromPath(e.filePath),
      description,
      changed_code: truncate(diffs?.get(e.filePath) || e.content, cfg.maxCodeChars),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(fileProject ? { project: fileProject } : {}),
    };
  });
}

/**
 * The files a turn changed that we'd report on, before any diffs are fetched.
 * Files inside the session's project count, and so do files in another git
 * repository (scope.otherRepos): a session often changes a related
 * repository next to its own. Other files don't: Claude also edits its own
 * memory files under ~/.claude/projects/, and those aren't anyone's code.
 * Files in the vault or the session's scratchpad are left out too: the
 * scratchpad holds temporary files, such as the memos file the /remember
 * skill writes there before sending it.
 */
export function changedFiles(turn: Turn, cfg: HookConfig, scope: CaptureScope = {}): FileEdit[] {
  const { projectDir, scratchpadDir, otherRepos } = scope;
  return uniqueFiles(turn.edits)
    .filter(e => !projectDir || isInside(e.filePath, projectDir) || otherRepos?.has(e.filePath))
    .filter(e => !(cfg.vaultPath && isInside(e.filePath, cfg.vaultPath)))
    .filter(e => !(scratchpadDir && isInside(e.filePath, scratchpadDir)))
    .slice(0, cfg.maxFiles);
}
