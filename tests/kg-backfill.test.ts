import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { backfillCommand } from '../src/kg/backfill';
import { reportingErrors } from '../src/kg/io';
import { loadKgSettings, KgSettings } from '../src/kg/settings';
import { captureIo } from './helpers/kg-io';
import { close, listen } from './helpers/mock-ollama';

const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(KG_|GIT_|CLAUDE)/.test(k)));
const gitEnv = {
  ...cleanEnv,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...gitEnv, ...env } }).toString();

interface Capture {
  file_path: string;
  description: string;
  changed_code: string;
  project?: string;
  session_id?: string;
}

describe('kg backfill', () => {
  let server: http.Server;
  let url: string;
  let received: Capture[];
  /** Captures of these files are refused. */
  let refuse: Set<string>;
  let tmp: string;
  let repo: string;
  let vault: string;
  let settings: KgSettings;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/healthz') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        const c = JSON.parse(body) as Capture;
        if (refuse.has(c.file_path)) return res.writeHead(500).end();
        received.push(c);
        res.writeHead(202, { 'Content-Type': 'application/json' }).end('{}');
      });
    });
    url = `http://127.0.0.1:${await listen(server)}`;
  });
  afterAll(() => close(server));

  beforeEach(async () => {
    received = [];
    refuse = new Set();
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kg-backfill-')));
    vault = path.join(tmp, 'vault');
    repo = path.join(tmp, 'billing');
    await fs.mkdir(repo);
    git(repo, ['init', '-q', '-b', 'main']);
    // Nothing listens on the main service's port: only the repository's wiring may be used.
    settings = loadKgSettings({ HOME: tmp, KG_DATA_DIR: path.join(tmp, 'data'), KG_SERVICE_PORT: '9' }, null);
  });
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

  const wire = (service: object | null = { sandbox: 'acme', url, vault }) =>
    fs.writeFile(path.join(repo, '.git', 'knowledge-graph-wire.json'), JSON.stringify(service ? { service } : {}));

  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

  async function commit(message: string, files: Record<string, string>, age: number, dir = repo) {
    for (const [rel, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), text);
    }
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', message], { GIT_COMMITTER_DATE: daysAgo(age), GIT_AUTHOR_DATE: daysAgo(age) });
    return git(dir, ['rev-parse', 'HEAD']).trim();
  }

  async function backfill(args: string[], over: Parameters<typeof captureIo>[0] = {}) {
    const io = captureIo({ cwd: repo, ...over });
    const code = await reportingErrors('backfill', io, () => backfillCommand(args, io, async () => settings));
    return { code, out: io.stdout(), err: io.stderr() };
  }

  describe('commits', () => {
    test('lists the commits of the last week, oldest first, and sends nothing', async () => {
      await wire();
      await commit('Ancient', { 'old.ts': 'a\n' }, 30);
      await commit('Add billing', { 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }, 3);
      await commit('Raise the limit', { 'src/a.ts': 'aa\n' }, 1);

      const { code, out } = await backfill([]);
      expect(code).toBe(0);
      const lines = out.trim().split('\n');
      expect(lines[0]).toMatch(/^[0-9a-f]{7,} \d{4}-\d\d-\d\d Add billing \(2 files\)$/);
      expect(lines[1]).toMatch(/^[0-9a-f]{7,} \d{4}-\d\d-\d\d Raise the limit \(1 file\)$/);
      expect(out).toContain(`2 commits would go to sandbox acme (${url})`);
      expect(out).toContain('--send');
      expect(out).not.toContain('Ancient');
      expect(received).toEqual([]);
    });

    test('--send sends each commit as its hook would have, where the repository is wired', async () => {
      await wire();
      await commit('Add billing\n\nCo-Authored-By: Someone <s@example.com>', { 'src/a.ts': 'one\n' }, 3);
      await commit('Raise the limit', { 'src/a.ts': 'two\n' }, 1);

      // Run from a session, in a kg local sandbox: neither may change where the notes go, or whose they are.
      const env = { CLAUDE_CODE_SESSION_ID: 'sess-1', KG_CAPTURE_URL: 'http://127.0.0.1:9/x', KG_DISABLE: '1', KG_SANDBOX: 'other' };
      const { code, out } = await backfill(['--send'], { env });
      expect(code).toBe(0);
      expect(received.map(c => [c.file_path, c.description, c.project, c.session_id])).toEqual([
        ['src/a.ts', 'Add billing', 'billing', undefined],
        ['src/a.ts', 'Raise the limit', 'billing', undefined],
      ]);
      expect(received[1].changed_code).toContain('-one\n+two');
      expect(out).toContain('Sent 2 commits (2 files)');
    });

    test('takes at most five files a commit, and says which commits have none to capture', async () => {
      await wire();
      await commit('Many', Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`f${n}.ts`, 'x\n'.repeat(n)])), 2);
      await commit('Lock', { 'package-lock.json': '{}\n' }, 1);
      const listed = await backfill([]);
      expect(listed.out).toMatch(/Many \(5 files\)/);
      expect(listed.out).not.toMatch(/ Lock/);
      expect(listed.out).toContain('1 other commit has no file to capture');
      await backfill(['--send']);
      expect(received.map(c => c.file_path).sort()).toEqual(['f2.ts', 'f3.ts', 'f4.ts', 'f5.ts', 'f6.ts']);
    });

    test('covers every local branch, or only --branch, from --since', async () => {
      await wire();
      await commit('Base', { 'base.ts': 'x\n' }, 20);
      git(repo, ['switch', '-q', '-c', 'topic']);
      await commit('On topic', { 'topic.ts': 'x\n' }, 2);
      git(repo, ['switch', '-q', 'main']);
      await commit('On main', { 'main.ts': 'x\n' }, 1);

      expect((await backfill([])).out).toMatch(/On topic[\s\S]*On main/);
      const topic = (await backfill(['--branch', 'topic', '--since', '30 days ago'])).out;
      expect(topic).toMatch(/Base[\s\S]*On topic/);
      expect(topic).not.toContain('On main');
      const none = await backfill(['--branch', 'nope']);
      expect(none.code).toBe(1);
      expect(none.err).toContain('no local branch nope');
    });

    test('says so when there is nothing to send', async () => {
      await wire();
      await commit('Ancient', { 'old.ts': 'a\n' }, 30);
      const { code, out } = await backfill(['--send']);
      expect(code).toBe(0);
      expect(out).toBe('No commits to send since 7 days ago.\n');
    });

    test('works from a linked worktree, and from a folder inside the repository', async () => {
      await wire();
      await commit('Add billing', { 'src/a.ts': 'a\n' }, 1);
      const tree = path.join(tmp, 'agent-1');
      git(repo, ['worktree', 'add', '-q', '-b', 'agent', tree]);
      expect((await backfill([], { cwd: tree })).out).toContain('Add billing');
      expect((await backfill([path.join(repo, 'src')], { cwd: tmp })).out).toContain('Add billing');
      await backfill(['--send'], { cwd: tree });
      expect(received.map(c => c.project)).toEqual(['billing']);
    });

    test('refuses a repository that is not wired, rather than pick a vault', async () => {
      await commit('Add billing', { 'src/a.ts': 'a\n' }, 1);
      const { code, err } = await backfill(['--send']);
      expect(code).toBe(1);
      expect(err).toContain(`${repo} isn't wired`);
      expect(err).toContain('kg wire');
      expect((await backfill([], { cwd: tmp })).err).toContain('not in a git repository');
    });

    test('a record from before sandboxes means the main service', async () => {
      await wire(null);
      await commit('Add billing', { 'src/a.ts': 'a\n' }, 1);
      expect((await backfill([])).out).toContain('would go to the main service (http://127.0.0.1:9)');
    });

    test('--send stops before sending when the service is not running', async () => {
      await wire({ sandbox: 'acme', url: 'http://127.0.0.1:9', vault });
      await commit('Add billing', { 'src/a.ts': 'a\n' }, 1);
      const { code, err } = await backfill(['--send']);
      expect(code).toBe(1);
      expect(err).toContain('kg service start acme');
    });

    test('never sends a vault kept in git to itself', async () => {
      await wire({ sandbox: null, url, vault: repo });
      await commit('Notes', { 'code/a.md': 'a\n' }, 1);
      const { code, err } = await backfill(['--send']);
      expect(code).toBe(1);
      expect(err).toContain('is the vault');
      expect(received).toEqual([]);
    });

    test('names the commits that were not fully sent, and clears the ones that were from the missed list', async () => {
      await wire();
      const good = await commit('Good', { 'good.ts': 'a\n' }, 2);
      const bad = await commit('Bad', { 'bad.ts': 'a\n' }, 1);
      const log = path.join(repo, '.git', 'knowledge-graph.log');
      const line = (c: string) => `2026-12-01T10:00:00.000Z ${c.slice(0, 10)} 1 of 1 files not captured: is the service running?\n`;
      await fs.writeFile(log, line(good) + line(bad));
      refuse.add('bad.ts');

      const r = await backfill(['--send']);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(new RegExp(`1 of 2 commits weren't fully sent: ${bad.slice(0, 7)}`));
      expect(await fs.readFile(log, 'utf8')).toBe(line(bad));

      refuse.clear();
      expect((await backfill(['--send'])).code).toBe(0);
      await expect(fs.stat(log)).rejects.toThrow();
    });
  });

  describe('--missed', () => {
    const line = (c: string) => `2026-12-01T10:00:00.000Z ${c.slice(0, 10)} 1 of 1 files not captured: is the service running?\n`;

    test('sends only the commits that could not be sent, however old', async () => {
      await wire();
      const old = await commit('Old and missed', { 'old.ts': 'a\n' }, 90);
      await commit('Sent at the time', { 'sent.ts': 'a\n' }, 2);
      const recent = await commit('Missed too', { 'new.ts': 'a\n' }, 1);
      const log = path.join(repo, '.git', 'knowledge-graph.log');
      await fs.writeFile(log, line(recent) + line(old) + line('b'.repeat(40)));

      const { code, out } = await backfill(['--missed', '--send']);
      expect(code).toBe(0);
      expect(received.map(c => c.file_path)).toEqual(['old.ts', 'new.ts']);
      expect(out).not.toContain('Sent at the time');
      expect((await backfill(['--missed'])).out).toBe('No missed commits to send.\n');
    });
  });

  describe('--session', () => {
    const prompt = (content: string, timestamp: string, cwd = repo) => ({ type: 'user', cwd, timestamp, message: { role: 'user', content } });
    const use = (id: string, name: string, input: object) => ({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    });
    const failed = (id: string) => ({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'no' }] },
    });
    let transcript: string;

    async function session(...lines: object[]) {
      transcript = path.join(tmp, 'sess-7.jsonl');
      await fs.writeFile(transcript, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    }

    beforeEach(async () => {
      await wire();
      await commit('First', { 'src/a.ts': 'one\n', 'src/b.ts': 'one\n' }, 30);
      await fs.writeFile(path.join(repo, 'src/a.ts'), 'two\n');
      await session(
        prompt('Add the limiter', '2026-12-01T09:00:00.000Z'),
        use('t1', 'Edit', { file_path: path.join(repo, 'src/a.ts'), new_string: 'limiter' }),
        use('t2', 'Edit', { file_path: path.join(repo, 'src/b.ts'), new_string: 'first b' }),
        use('t3', 'Write', { file_path: path.join(repo, 'src/denied.ts'), content: 'x' }),
        failed('t3'),
        use('t4', 'Write', { file_path: path.join(repo, '.claude/settings.json'), content: '{}' }),
        use('t5', 'Write', { file_path: path.join(tmp, 'elsewhere.ts'), content: 'x' }),
        prompt('Now tidy a', '2026-12-02T09:00:00.000Z'),
        use('t6', 'Edit', { file_path: path.join(repo, 'src/a.ts'), new_string: 'tidy' }),
      );
    });

    test('lists one capture per changed file, from the last turn that changed it, and sends nothing', async () => {
      const { code, out } = await backfill(['--session', transcript], { cwd: tmp });
      expect(code).toBe(0);
      expect(out).toMatch(/2026-12-01 src\/b\.ts \(\d+ characters, the edit's text\)/);
      expect(out).toMatch(/2026-12-02 src\/a\.ts \(\d+ characters, git diff\)/);
      expect(out).not.toMatch(/denied|settings\.json/);
      expect(out).toContain('1 file outside billing left out');
      expect(out).toContain('2 files would go to sandbox acme');
      expect(received).toEqual([]);
    });

    test('--send posts them with their prompt, the session and the project', async () => {
      const { code } = await backfill(['--session', transcript, '--send'], { cwd: tmp });
      expect(code).toBe(0);
      expect(received.map(c => [c.file_path, c.description, c.session_id, c.project])).toEqual([
        ['src/b.ts', 'Add the limiter', 'sess-7', 'billing'],
        ['src/a.ts', 'Now tidy a', 'sess-7', 'billing'],
      ]);
      expect(received[0].changed_code).toBe('first b');
      expect(received[1].changed_code).toContain('-one\n+two');
    });

    test('--only limits it to the files named, and --whole-file sends a file with no diff as it is now', async () => {
      const { code } = await backfill(['--session', transcript, '--only', 'src/b.ts', '--whole-file', '--send'], { cwd: tmp });
      expect(code).toBe(0);
      expect(received.map(c => [c.file_path, c.changed_code])).toEqual([['src/b.ts', 'one\n']]);
      const none = await backfill(['--session', transcript, '--only', 'src/zzz.ts'], { cwd: tmp });
      expect(none.code).toBe(1);
      expect(none.err).toContain('src/zzz.ts');
    });

    test('goes where the repository the session ran in is wired, or the one given', async () => {
      await session(prompt('x', '2026-12-01T09:00:00.000Z', path.join(tmp, 'gone')), use('t1', 'Edit', { file_path: path.join(repo, 'src/b.ts'), new_string: 'b' }));
      const gone = await backfill(['--session', transcript], { cwd: repo });
      expect(gone.code).toBe(1);
      expect(gone.err).toContain('give the repository');
      expect((await backfill(['--session', transcript, repo], { cwd: tmp })).out).toContain('src/b.ts');
    });

    test('names the files that were refused', async () => {
      refuse.add('src/a.ts');
      const { code, err } = await backfill(['--session', transcript, '--send'], { cwd: tmp });
      expect(code).toBe(1);
      expect(err).toContain("1 of 2 files weren't sent: src/a.ts");
    });

    test('a session file that is missing or empty is an error', async () => {
      expect((await backfill(['--session', path.join(tmp, 'no.jsonl')])).err).toContain("can't read");
      await fs.writeFile(transcript, 'not json\n');
      expect((await backfill(['--session', transcript, repo])).err).toContain('no prompt');
    });
  });

  test('wrong options are a usage error', async () => {
    for (const args of [['--nope'], ['--since'], ['a', 'b'], ['--only', 'x'], ['--session', 'x', '--since', 'y'], ['--missed', '--since', 'y']]) {
      const r = await backfill(args);
      expect(r.code).toBe(2);
      expect(r.err).toContain('Usage: kg backfill');
    }
  });
});
