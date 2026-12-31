// git post-commit hook: POSTs the files a commit changed to the
// knowledge-graph webhook. `kg wire` adds the block that runs it, in the
// background, as `node dist/hook/commit.js <commit>`.
//
// It catches what the Stop hook can't see: commits made by hand, in another
// tool, by a subagent, or in a session that started before the wiring.
//
// It must never get in git's way: the block detaches it and drops its
// output, and it gives up after a hard deadline. A commit it couldn't send
// is one line in knowledge-graph.log in the repository's git folder, which
// kg check reads and kg backfill clears.
import { realpathSync } from 'fs';
import * as path from 'path';
import { commitPayloads, noteMissed } from './commits';
import { gitRoot, postPayload } from './io';
import { isInside, loadHookConfig } from './payload';

const HARD_DEADLINE_MS = 30_000;
const GIT_TIMEOUT_MS = 5000;

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

async function main(): Promise<void> {
  const commit = process.argv[2];
  const cfg = loadHookConfig();
  if (!commit || cfg.disabled) return;
  // git sets these for its hooks (a temporary index, say); the folder is enough to find the repository.
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete process.env[k];

  const root = await gitRoot(process.cwd(), GIT_TIMEOUT_MS);
  if (!root) return;
  // Feedback loop guard: a vault kept in git.
  if (cfg.vaultPath && isInside(real(root), real(cfg.vaultPath))) return;

  // A commit Claude made carries its session, so the note links to the session's others.
  const payloads = await commitPayloads(root, commit, cfg, process.env.CLAUDE_CODE_SESSION_ID, GIT_TIMEOUT_MS);
  const results = await Promise.all(payloads.map(p => postPayload(cfg.url, p, cfg.timeoutMs)));
  const failed = results.filter(r => !r.startsWith('2')).length;
  if (failed > 0) await noteMissed(root, commit, `${failed} of ${results.length} files not captured: is the service running?`);
}

setTimeout(() => process.exit(0), HARD_DEADLINE_MS).unref();
main()
  .catch(() => {})
  .finally(() => process.exit(0));
