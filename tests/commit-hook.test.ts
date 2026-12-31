// The post-commit hook as git runs it: real commits in a temp repository
// whose hook is the block `kg wire` adds, with a local server standing in
// for the service. Only the script's path differs: src/ through tsx, not dist/.
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { commitHookBlock } from '../src/kg/commit-hook';
import { listen } from './helpers/mock-ollama';

const ROOT = path.join(__dirname, '..');
const TSX = pathToFileURL(require.resolve('tsx')).href;
const DIST = `'${path.join(ROOT, 'dist', 'hook', 'commit.js')}'`;

// Free of the developer's own git config, KG_* settings and Claude Code session.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(KG_|GIT_|CLAUDE)/.test(k)),
) as Record<string, string>;
const gitEnv = {
  ...cleanEnv,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_EDITOR: 'true',
};
const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...gitEnv, ...env } }).toString();

interface Capture {
  file_path: string;
  description: string;
  changed_code: string;
  language: string;
  project?: string;
  session_id?: string;
}

describe('the post-commit hook', () => {
  let server: http.Server;
  let url: string;
  let received: Capture[];
  let tmp: string;
  let repo: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        received.push(JSON.parse(body));
        res.writeHead(202, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    url = `http://127.0.0.1:${await listen(server)}`;
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));

  beforeEach(async () => {
    received = [];
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kg-commit-')));
    repo = path.join(tmp, 'billing');
    await fs.mkdir(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
  });
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

  async function hook(serviceUrl = url, vault = path.join(tmp, 'vault')) {
    const block = commitHookBlock(serviceUrl, vault);
    expect(block).toContain(DIST);
    const text = block.replace(DIST, `--import '${TSX}' '${path.join(ROOT, 'src', 'hook', 'commit.ts')}'`);
    await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-commit'), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  }

  /** Instead of the script, notes each commit the block would send. */
  async function recordingHook(): Promise<() => Promise<string[]>> {
    const seen = path.join(tmp, 'seen');
    const stub = path.join(tmp, 'stub');
    await fs.writeFile(stub, `#!/bin/sh\necho "$2" >> '${seen}'\n`, { mode: 0o755 });
    const block = commitHookBlock(url, tmp).replace(`kg_node='${process.execPath}'`, `kg_node='${stub}'`);
    await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-commit'), `#!/bin/sh\n${block}\n`, { mode: 0o755 });
    return async () => {
      await new Promise(r => setTimeout(r, 400));
      return (await fs.readFile(seen, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    };
  }

  async function write(dir: string, files: Record<string, string | Buffer>) {
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), text);
    }
    git(dir, ['add', '-A']);
  }

  async function captures(n: number): Promise<Capture[]> {
    const deadline = Date.now() + 10_000;
    while (received.length < n && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    return received;
  }

  /** Runs the script itself on HEAD and waits for it, for what must send nothing. */
  function runScript(env: Record<string, string>) {
    return spawnSync(process.execPath, ['--import', TSX, path.join(ROOT, 'src', 'hook', 'commit.ts'), 'HEAD'], {
      cwd: repo,
      env: { ...gitEnv, KG_URL: url, ...env },
    });
  }

  test('sends each file of a commit with its diff, the message and the project', async () => {
    await write(repo, { 'src/rate.ts': 'const limit = 1;\n' });
    git(repo, ['commit', '-q', '-m', 'first']);
    await hook();
    await write(repo, { 'src/rate.ts': 'const limit = 5;\n' });
    git(repo, ['commit', '-q', '-m', 'Raise the limit\n\nOne was too low.\n\nCo-Authored-By: Someone <s@example.com>']);

    const [c, ...rest] = await captures(1);
    expect(rest).toEqual([]);
    expect(c).toMatchObject({
      file_path: 'src/rate.ts',
      language: 'typescript',
      description: 'Raise the limit\n\nOne was too low.',
      project: 'billing',
    });
    expect(c.changed_code).toContain('-const limit = 1;\n+const limit = 5;');
    expect(c).not.toHaveProperty('session_id');
  });

  test('a commit in a linked worktree carries the main repository as its project', async () => {
    await hook();
    const tree = path.join(tmp, 'agent-1');
    git(repo, ['worktree', 'add', '-q', '-b', 'agent', tree]);
    await write(tree, { 'notes/finding.md': '# Finding\n' });
    git(tree, ['commit', '-q', '-m', 'Finding'], { CLAUDE_CODE_SESSION_ID: 'sess-9' });
    expect((await captures(1)).map(c => [c.file_path, c.project, c.session_id])).toEqual([['notes/finding.md', 'billing', 'sess-9']]);
  });

  test('sends the five most changed files, without lockfiles, binaries, deletions or empty files', async () => {
    await write(repo, { 'gone.ts': 'x\n'.repeat(50) });
    git(repo, ['commit', '-q', '-m', 'first']);
    await fs.rm(path.join(repo, 'gone.ts'));
    await write(repo, {
      'package-lock.json': '{}\n'.repeat(90),
      'logo.png': Buffer.from([0, 1, 2, 0, 255]),
      'empty.txt': '',
      'a b.ts': 'x\n'.repeat(6),
      ...Object.fromEntries([1, 2, 3, 4, 5].map(n => [`f${n}.ts`, 'x\n'.repeat(n)])),
    });
    await hook();
    git(repo, ['commit', '-q', '-m', 'many']);
    expect((await captures(5)).map(c => c.file_path).sort()).toEqual(['a b.ts', 'f2.ts', 'f3.ts', 'f4.ts', 'f5.ts']);
  });

  test("sends what was committed, not what a repository's textconv makes of it", async () => {
    git(repo, ['config', 'diff.secret.textconv', 'echo decrypted; cat']);
    await hook();
    await write(repo, { '.gitattributes': '*.enc diff=secret\n', 'token.enc': 'ciphertext\nciphertext\n' });
    git(repo, ['commit', '-q', '-m', 'secret']);
    const c = (await captures(2)).find(x => x.file_path === 'token.enc');
    expect(c?.changed_code).toContain('+ciphertext');
    expect(c?.changed_code).not.toContain('decrypted');
  });

  test('runs for a new commit and an amended one, and not for the commits a rebase replays', async () => {
    const seen = await recordingHook();
    git(repo, ['switch', '-q', '-c', 'topic']);
    for (const f of ['one', 'two']) {
      await write(repo, { [f]: `${f}\n` });
      git(repo, ['commit', '-q', '-m', f]);
    }
    git(repo, ['commit', '-q', '--amend', '-m', 'two, better']);
    git(repo, ['switch', '-q', 'main']);
    await write(repo, { base: 'base\n' });
    git(repo, ['commit', '-q', '-m', 'base']);
    const before = await seen();
    expect(before).toHaveLength(4);

    git(repo, ['switch', '-q', 'topic']);
    git(repo, ['rebase', '-q', 'main']);
    expect(git(repo, ['log', '--format=%s', '-3']).trim().split('\n')).toEqual(['two, better', 'one', 'base']);
    expect(await seen()).toEqual(before);
  });

  test('sends nothing for a merge commit, when turned off, or for a vault kept in git', async () => {
    await write(repo, { 'a.ts': 'a\n' });
    git(repo, ['commit', '-q', '-m', 'a']);
    expect(runScript({ KG_DISABLE: '1' }).status).toBe(0);
    expect(runScript({ KG_VAULT_PATH: repo }).status).toBe(0);
    git(repo, ['switch', '-q', '-c', 'side', 'HEAD~1']);
    await write(repo, { 'b.ts': 'b\n' });
    git(repo, ['commit', '-q', '-m', 'b']);
    git(repo, ['merge', '-q', '--no-ff', '-m', 'merge', 'main']);
    expect(runScript({}).status).toBe(0);
    expect(received).toEqual([]);
  });

  test('in a kg local sandbox session, goes to the sandbox rather than where the repository is wired', async () => {
    await hook('http://127.0.0.1:1');
    await write(repo, { 'a.ts': 'a\n' });
    git(repo, ['commit', '-q', '-m', 'a'], { KG_CAPTURE_URL: url, KG_DISABLE: '1' });
    expect((await captures(1)).map(c => c.file_path)).toEqual(['a.ts']);
  });

  test('with the service down the commit goes through, and a line without paths says it was missed', async () => {
    await hook('http://127.0.0.1:1');
    await write(repo, { 'secret-name.ts': 'a\n' });
    git(repo, ['commit', '-q', '-m', 'a']);
    const log = path.join(repo, '.git', 'knowledge-graph.log');
    const deadline = Date.now() + 10_000;
    let text = '';
    while (!text && Date.now() < deadline) {
      text = await fs.readFile(log, 'utf8').catch(() => '');
      await new Promise(r => setTimeout(r, 20));
    }
    expect(text).toMatch(/^\S+Z [0-9a-f]{10} 1 of 1 files not captured: is the service running\?\n$/);
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  test("a commit missed in a linked worktree is noted in the main repository's git folder", async () => {
    await hook('http://127.0.0.1:1');
    const tree = path.join(tmp, 'agent-1');
    git(repo, ['worktree', 'add', '-q', '-b', 'agent', tree]);
    await write(tree, { 'a.ts': 'a\n' });
    git(tree, ['commit', '-q', '-m', 'a']);
    const log = path.join(repo, '.git', 'knowledge-graph.log');
    const deadline = Date.now() + 4000;
    let text = '';
    while (!text && Date.now() < deadline) {
      text = await fs.readFile(log, 'utf8').catch(() => '');
      await new Promise(r => setTimeout(r, 20));
    }
    expect(text).toContain(git(tree, ['rev-parse', 'HEAD']).slice(0, 10));
  });
});
