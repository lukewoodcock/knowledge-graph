import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { checkCommand, CheckDeps, elapsedMs, runningSessions, RunningSession } from '../src/kg/check';
import { reportingErrors } from '../src/kg/io';
import { loadKgSettings, KgSettings } from '../src/kg/settings';
import { unwireCommand, wireCommand } from '../src/kg/wire';
import { captureIo } from './helpers/kg-io';
import { close, listen } from './helpers/mock-ollama';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'pipe' }).toString();

describe('kg check', () => {
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  let server: http.Server;
  let port: number;
  let tmp: string;
  let repo: string;
  let settings: KgSettings;
  let sessions: RunningSession[] | null;

  beforeAll(async () => {
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    server = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}'));
    port = await listen(server);
  });
  afterAll(async () => {
    for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.nosystem]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await close(server);
  });

  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kg-check-')));
    repo = path.join(tmp, 'billing');
    await fs.mkdir(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
    settings = loadKgSettings({ HOME: tmp, KG_DATA_DIR: path.join(tmp, 'data'), KG_SERVICE_PORT: String(port) }, null);
    await fs.mkdir(path.join(settings.vaultPath, 'code'), { recursive: true });
    sessions = [];
  });
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

  const localMcp = { has: async () => false, add: async () => {}, remove: async () => {} };
  async function wire() {
    const io = captureIo({ cwd: repo });
    expect(await wireCommand(['-y'], io, async () => settings, { localMcp, serviceRunning: async () => true })).toBe(0);
  }

  async function check(args: string[] = [], cwd = repo) {
    const io = captureIo({ cwd });
    const deps: CheckDeps = { sessions: async () => sessions };
    const code = await reportingErrors('check', io, () => checkCommand(args, io, async () => settings, deps));
    return { code, out: io.stdout(), err: io.stderr() };
  }

  test('all is well: exits 0, with nothing to do', async () => {
    await wire();
    const { code, out } = await check();
    expect(out).not.toContain('TODO');
    expect(code).toBe(0);
    expect(out.split('\n')[0]).toBe(repo);
    expect(out).toContain(`ok    wired to the main service (http://127.0.0.1:${port})`);
    expect(out).toContain('ok    the service answers');
    expect(out).toContain("ok    Claude's turns are captured (Stop hook)");
    expect(out).toContain('ok    commits are captured, in every worktree (post-commit hook)');
    expect(out).toContain('ok    no commit failed to send');
    expect(out).toContain('ok    no session running there');
    expect(out).toContain('ok    0 notes for project billing');
  });

  test('a repository that is not wired', async () => {
    const { code, out } = await check([repo], tmp);
    expect(code).toBe(1);
    expect(out).toContain('TODO  not wired: kg wire');
    expect((await check([], tmp)).err).toContain('not in a git repository');
  });

  test('works from a linked worktree', async () => {
    await wire();
    const tree = path.join(tmp, 'agent-1');
    git(repo, 'worktree', 'add', '-q', '-b', 'agent', tree);
    expect((await check([], tree)).out.split('\n')[0]).toBe(repo);
  });

  test('a service that is down, hooks that are gone or out of date', async () => {
    await wire();
    const hook = path.join(repo, '.git', 'hooks', 'post-commit');
    await fs.writeFile(hook, (await fs.readFile(hook, 'utf8')).replace('kg_node=', 'kg_node=/old'));
    await fs.rm(path.join(repo, '.claude', 'settings.local.json'));
    const record = path.join(repo, '.git', 'knowledge-graph-wire.json');
    await fs.writeFile(record, (await fs.readFile(record, 'utf8')).replace(`:${port}"`, ':9"').replace('"sandbox": null', '"sandbox": "acme"'));
    const { code, out } = await check();
    expect(code).toBe(1);
    expect(out).toContain("TODO  the service isn't running: kg service start acme");
    expect(out).toContain('TODO  no Stop hook');
    expect(out).toContain('TODO  the post-commit hook is missing or out of date');
  });

  test('a commit hook that could not be added is a note, not something to do', async () => {
    git(repo, 'config', 'core.hooksPath', '.husky');
    await wire();
    const { code, out } = await check();
    expect(code).toBe(0);
    expect(out).toContain("note  commits aren't captured: core.hooksPath is set");
  });

  test('commits that could not be sent, but not ones that are on no branch any more', async () => {
    await wire();
    const head = git(repo, 'rev-parse', 'HEAD').trim();
    const line = (c: string, day: string) => `2026-12-${day}T10:00:00.000Z ${c.slice(0, 10)} 1 of 1 files not captured: is the service running?\n`;
    const log = path.join(repo, '.git', 'knowledge-graph.log');
    await fs.writeFile(log, line('a'.repeat(40), '01'));
    expect((await check()).out).toContain('ok    no commit failed to send');
    await fs.appendFile(log, line(head, '02') + line(head, '03'));
    const { code, out } = await check();
    expect(code).toBe(1);
    expect(out).toContain("TODO  1 commit couldn't be sent: kg backfill --missed --send");
  });

  test('sessions that started before the wiring need a restart, wherever in the repository they run', async () => {
    const tree = path.join(tmp, 'agent-1');
    git(repo, 'worktree', 'add', '-q', '-b', 'agent', tree);
    await wire();
    const before = new Date(Date.now() - 3_600_000);
    const after = new Date(Date.now() + 5000);
    sessions = [
      { pid: 11, startedAt: before, cwd: tree },
      { pid: 12, startedAt: after, cwd: path.join(repo, 'src') },
      { pid: 13, startedAt: before, cwd: path.join(tmp, 'billing-old') },
    ];
    let r = await check();
    expect(r.code).toBe(1);
    expect(r.out).toContain('TODO  1 session started before the wiring (pid 11): /exit it and resume it (claude --resume)');

    sessions = [sessions[1]];
    r = await check();
    expect(r.code).toBe(0);
    expect(r.out).toContain('ok    1 session running there, started since the wiring');

    sessions = null;
    r = await check();
    expect(r.code).toBe(0);
    expect(r.out).toContain("note  can't tell which sessions are running");
  });

  test('wiring again, with nothing to change, does not make every session look old', async () => {
    await wire();
    const record = path.join(repo, '.git', 'knowledge-graph-wire.json');
    const longAgo = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(record, longAgo, longAgo);
    await wire();
    expect((await fs.stat(record)).mtime).toEqual(longAgo);
  });

  test("counts the project's notes in the vault it is wired to", async () => {
    await wire();
    const day = new Date().toISOString().slice(0, 10);
    const note = (name: string, project: string) =>
      fs.writeFile(path.join(settings.vaultPath, 'code', name), `---\ntitle: "x"\nproject: "${project}"\n---\n\nproject: billing\n`);
    await note(`${day}_a.md`, 'billing');
    await note('2026-01-01_b.md', 'billing');
    await note(`${day}_c.md`, 'other');
    expect((await check()).out).toContain('ok    2 notes for project billing, 1 of them from today');

    await fs.rm(settings.vaultPath, { recursive: true });
    expect((await check()).out).toContain(`TODO  the vault isn't at ${settings.vaultPath}`);
  });

  test('changes nothing, and takes one repository', async () => {
    await wire();
    const files = async () => git(repo, 'status', '--porcelain', '--ignored') + (await fs.readdir(path.join(repo, '.git'))).join();
    const before = await files();
    await check();
    expect(await files()).toBe(before);
    expect((await check(['a', 'b'])).code).toBe(2);
    expect((await check(['--nope'])).code).toBe(2);
    await unwireCommand(['-y'], captureIo({ cwd: repo }), async () => settings, { localMcp });
  });
});

describe('running sessions', () => {
  test("reads ps's elapsed times", () => {
    expect(elapsedMs('00:07')).toBe(7_000);
    expect(elapsedMs('02:03:04')).toBe(((2 * 60 + 3) * 60 + 4) * 1000);
    expect(elapsedMs('01-05:40:22')).toBe((((24 + 5) * 60 + 40) * 60 + 22) * 1000);
  });

  test('finds a process by its name, with its folder and when it started', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kg-sessions-')));
    const child = spawn(process.execPath, ['-e', "process.title = 'kg-claude'; console.log('up'); setInterval(() => {}, 1000)"], { cwd: dir });
    try {
      await new Promise(resolve => child.stdout.once('data', resolve));
      const found = (await runningSessions('kg-claude'))!.filter(s => s.pid === child.pid);
      expect(found).toEqual([{ pid: child.pid, cwd: dir, startedAt: expect.any(Date) }]);
      expect(Math.abs(found[0].startedAt.getTime() - Date.now())).toBeLessThan(10_000);
      expect(await runningSessions('kg-no-such-process')).toEqual([]);
    } finally {
      child.kill();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
