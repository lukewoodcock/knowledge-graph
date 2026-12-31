import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { wireCommand, unwireCommand, WireDeps, LocalMcp } from '../src/kg/wire';
import { reportingErrors } from '../src/kg/io';
import { loadKgSettings, KgSettings } from '../src/kg/settings';
import { captureIo } from './helpers/kg-io';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' }).toString();
}

const status = (repo: string) => git(repo, 'status', '--porcelain', '--untracked-files=all');

/** Every file of the repo's working tree, plus the git files wire may write, by path. */
async function snapshot(repo: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  async function walk(dir: string) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p !== path.join(repo, '.git')) await walk(p);
      } else files[path.relative(repo, p)] = await fs.readFile(p, 'utf8');
    }
  }
  await walk(repo);
  for (const f of ['.git/info/exclude', '.git/knowledge-graph-wire.json', '.git/hooks/post-commit']) {
    files[f] = await fs.readFile(path.join(repo, f), 'utf8').catch(() => '(none)');
  }
  return files;
}

/** An in-memory stand-in for `claude mcp ... --scope local`. */
function fakeLocalMcp(): LocalMcp & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    has: async repo => entries.has(repo),
    add: async (repo, serviceUrl) => void entries.set(repo, serviceUrl),
    remove: async repo => void entries.delete(repo),
  };
}

describe('kg wire', () => {
  // The machine's own git config (a global excludes file, say) must not change what wire sees.
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  beforeAll(async () => {
    const config = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'kg-wire-gitconfig-')), 'gitconfig');
    await fs.writeFile(config, '[core]\n\texcludesFile = /dev/null\n');
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
  });
  afterAll(() => {
    for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.nosystem]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  let tmp: string;
  let repo: string;
  let settings: KgSettings;
  let mcp: ReturnType<typeof fakeLocalMcp>;
  let deps: WireDeps;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-wire-'));
    repo = await fs.realpath(path.join(tmp));
    repo = path.join(repo, 'client-app');
    await fs.mkdir(repo);
    git(repo, 'init', '-q');
    await fs.writeFile(path.join(repo, 'README.md'), '# app\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    settings = loadKgSettings({ HOME: tmp, KG_DATA_DIR: path.join(tmp, 'data'), KG_SERVICE_PORT: '5999' }, null);
    mcp = fakeLocalMcp();
    deps = { localMcp: mcp, serviceRunning: async () => true };
  });

  async function wire(args: string[], answers: string[] = [], env: Record<string, string> = {}) {
    const io = captureIo({ cwd: repo, answers, env });
    const code = await reportingErrors('wire', io, () => wireCommand(args, io, async () => settings, deps));
    return { code, io };
  }
  async function unwire(args: string[], answers: string[] = []) {
    const io = captureIo({ cwd: repo, answers });
    const code = await reportingErrors('unwire', io, () => unwireCommand(args, io, async () => settings, deps));
    return { code, io };
  }

  test('wires the repository and leaves git status unchanged', async () => {
    const before = status(repo);
    const { code, io } = await wire(['-y']);
    expect(code).toBe(0);
    expect(io.stdout()).toContain('Wired. git status is unchanged.');
    expect(status(repo)).toBe(before);

    const s = JSON.parse(await fs.readFile(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
    expect(s.permissions.allow).toEqual([
      'Skill(recall)',
      'mcp__knowledge-graph__search_notes',
      'mcp__knowledge-graph__get_note',
      'mcp__knowledge-graph__related_notes',
    ]);
    expect(s.enabledMcpjsonServers).toEqual(['knowledge-graph']);
    expect(s.env).toEqual({ KG_SERVICE_URL: 'http://127.0.0.1:5999' });
    expect(s.hooks.Stop[0].hooks[0].command).toMatch(
      /^KG_URL=http:\/\/127\.0\.0\.1:5999\/webhook\/knowledge-graph\/trigger KG_VAULT_PATH=\S+\/data\/vault node \S+\/dist\/hook\/stop\.js$/,
    );
    const server = JSON.parse(await fs.readFile(path.join(repo, '.mcp.json'), 'utf8')).mcpServers['knowledge-graph'];
    expect(server.env.KG_SERVICE_URL).toBe('http://127.0.0.1:5999');
    expect(server.args[0]).not.toContain('/ABSOLUTE/PATH');
    const recall = await fs.readFile(path.join(repo, '.claude', 'skills', 'recall', 'SKILL.md'), 'utf8');
    expect(recall).not.toContain('/ABSOLUTE/PATH');
    expect(await fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8')).toMatch(
      /# >>> knowledge-graph \(local only\)\n\/\.mcp\.json\n\/\.claude\/skills\/recall\/\n\/\.claude\/skills\/remember\/\n\/\.claude\/settings\.local\.json\n# <<< knowledge-graph\n$/,
    );
    expect(mcp.entries.size).toBe(0);
  });

  test('with a committed .mcp.json: a local-scope MCP entry instead, the file left alone, git status unchanged', async () => {
    const theirs = '{ "mcpServers": { "theirs": { "command": "x" } } }\n';
    await fs.writeFile(path.join(repo, '.mcp.json'), theirs);
    git(repo, 'add', '.mcp.json');
    git(repo, 'commit', '-q', '-m', 'mcp');
    const before = status(repo);

    expect((await wire(['-y'])).code).toBe(0);
    expect(status(repo)).toBe(before);
    expect(await fs.readFile(path.join(repo, '.mcp.json'), 'utf8')).toBe(theirs);
    expect(mcp.entries.get(repo)).toBe('http://127.0.0.1:5999');
    expect(await fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8')).not.toContain('/.mcp.json');

    expect((await unwire(['-y'])).code).toBe(0);
    expect(await fs.readFile(path.join(repo, '.mcp.json'), 'utf8')).toBe(theirs);
    expect(mcp.entries.size).toBe(0);
    expect(status(repo)).toBe(before);
  });

  test("undoes itself when the repository's .gitignore un-ignores .claude/", async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '!.claude/\n!.claude/**\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'ignore');
    const before = await snapshot(repo);

    const { code, io } = await wire(['-y']);
    expect(code).toBe(1);
    expect(io.stderr()).toContain('git status changed, so something would be committed; undoing.');
    expect(await snapshot(repo)).toEqual(before);
  });

  test('running it twice changes nothing, and unwire restores the original files', async () => {
    // The user's own settings and excludes, which must come back exactly.
    await fs.mkdir(path.join(repo, '.claude'));
    const mine = '{\n    "permissions": { "allow": ["Bash(npm test)"] },\n    "env": { "FOO": "1" }\n}\n';
    await fs.writeFile(path.join(repo, '.claude', 'settings.local.json'), mine);
    await fs.appendFile(path.join(repo, '.git', 'info', 'exclude'), '/.claude/settings.local.json\n*.local\n');
    const original = await snapshot(repo);
    const before = status(repo);

    await wire(['-y']);
    const once = await snapshot(repo);
    const again = await wire(['-y']);
    expect(again.code).toBe(0);
    expect(await snapshot(repo)).toEqual(once);
    expect(status(repo)).toBe(before);

    const s = JSON.parse(await fs.readFile(path.join(repo, '.claude', 'settings.local.json'), 'utf8'));
    expect(s.permissions.allow[0]).toBe('Bash(npm test)');
    expect(s.env).toEqual({ FOO: '1', KG_SERVICE_URL: 'http://127.0.0.1:5999' });
    expect(s.hooks.Stop).toHaveLength(1);

    expect((await unwire(['-y'])).code).toBe(0);
    expect(await snapshot(repo)).toEqual(original);
  });

  test('unwire keeps what the user added to settings.local.json after wiring, and removes only ours', async () => {
    await wire(['-y']);
    const file = path.join(repo, '.claude', 'settings.local.json');
    const s = JSON.parse(await fs.readFile(file, 'utf8'));
    s.permissions.allow.push('Bash(ls)');
    s.model = 'sonnet';
    await fs.writeFile(file, JSON.stringify(s, null, 2));

    await unwire(['-y']);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ permissions: { allow: ['Bash(ls)'] }, model: 'sonnet' });
    await expect(fs.stat(path.join(repo, '.claude', 'skills'))).rejects.toThrow();
    await expect(fs.stat(path.join(repo, '.mcp.json'))).rejects.toThrow();
    expect(await fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8')).not.toContain('knowledge-graph');
  });

  test('unwire leaves a skill that is no longer exactly ours', async () => {
    await wire(['-y']);
    const skill = path.join(repo, '.claude', 'skills', 'recall', 'SKILL.md');
    await fs.appendFile(skill, '\nmy change\n');
    const { io } = await unwire(['-y']);
    expect(io.stdout()).toContain('left .claude/skills/recall: it differs from ours');
    expect(await fs.readFile(skill, 'utf8')).toContain('my change');
  });

  describe('checks first, and writes nothing if one fails', () => {
    async function expectRefused(message: string) {
      const before = await snapshot(repo);
      const { code, io } = await wire(['-y']);
      expect(code).toBe(1);
      expect(io.stderr()).toContain(message);
      expect(await snapshot(repo)).toEqual(before);
    }

    test('a committed file wire would add', async () => {
      await fs.mkdir(path.join(repo, '.claude'));
      await fs.writeFile(path.join(repo, '.claude', 'settings.local.json'), '{}\n');
      git(repo, 'add', '-f', '.claude/settings.local.json');
      git(repo, 'commit', '-q', '-m', 'settings');
      await expectRefused(".claude/settings.local.json is committed in the repository; not touching it.");
    });

    test('a skill name that is taken', async () => {
      await fs.mkdir(path.join(repo, '.claude', 'skills', 'remember'), { recursive: true });
      await fs.writeFile(path.join(repo, '.claude', 'skills', 'remember', 'SKILL.md'), 'mine\n');
      await expectRefused(".claude/skills/remember exists and isn't ours; the name is taken.");
    });

    test('a settings.local.json that is not valid JSON', async () => {
      await fs.mkdir(path.join(repo, '.claude'));
      await fs.writeFile(path.join(repo, '.claude', 'settings.local.json'), '{ nope');
      await expectRefused(".claude/settings.local.json isn't valid JSON; fix it first.");
    });

    test('a service that is not running', async () => {
      deps = { ...deps, serviceRunning: async () => false };
      await expectRefused("the knowledge-graph service isn't running at http://127.0.0.1:5999 (kg service start).");
    });

    test('a folder that is not a git repository', async () => {
      const io = captureIo({ cwd: tmp });
      expect(await reportingErrors('wire', io, () => wireCommand(['-y'], io, async () => settings, deps))).toBe(1);
      expect(io.stderr()).toContain('not in a git repository; give one.');
    });
  });

  test('asks before writing, and a no changes nothing', async () => {
    const before = await snapshot(repo);
    const { code, io } = await wire([], ['n']);
    expect(code).toBe(1);
    expect(io.stdout()).toContain(`Wire knowledge-graph into ${repo}, to the main service (http://127.0.0.1:5999):`);
    expect(io.stderr()).toContain('nothing changed.');
    expect(await snapshot(repo)).toEqual(before);
    expect((await wire([], ['y'])).code).toBe(0);
  });

  test('takes the repository as an argument too', async () => {
    const io = captureIo({ cwd: tmp });
    expect(await wireCommand([repo, '-y'], io, async () => settings, deps)).toBe(0);
    expect((await fs.stat(path.join(repo, '.mcp.json'))).isFile()).toBe(true);
  });

  describe('to a sandbox', () => {
    const MAIN = 'http://127.0.0.1:5999';
    const SANDBOX = 'http://127.0.0.1:5681';
    beforeEach(async () => {
      const dir = path.join(settings.dataDir, 'sandboxes', 'acme');
      await fs.mkdir(path.join(dir, 'vault'), { recursive: true });
      await fs.writeFile(path.join(dir, 'port'), '5681\n');
    });

    /** Every service address the wiring names, wherever it is. */
    async function addresses(): Promise<string[]> {
      const files = await snapshot(repo);
      const wiring = ['.claude/settings.local.json', '.mcp.json', '.git/hooks/post-commit'].map(f => files[f] ?? '').join('\n');
      return [...new Set(wiring.match(/http:\/\/127\.0\.0\.1:\d+/g))];
    }

    test('KG_SANDBOX wires captures, recall and /remember to the sandbox and its vault', async () => {
      const { code, io } = await wire(['-y'], [], { KG_SANDBOX: 'acme' });
      expect(code).toBe(0);
      expect(io.stdout()).toContain(`to sandbox acme (${SANDBOX})`);
      expect(await addresses()).toEqual([SANDBOX]);
      const files = await snapshot(repo);
      const vault = path.join(settings.dataDir, 'sandboxes', 'acme', 'vault');
      expect(files['.claude/settings.local.json']).toContain(`KG_VAULT_PATH=${vault} `);
      expect(files['.git/hooks/post-commit']).toContain(`KG_VAULT_PATH='${vault}'`);
    });

    test('moves a repository wired to the main service, leaving nothing that names it, and unwire still restores the original', async () => {
      await fs.mkdir(path.join(repo, '.claude'));
      await fs.writeFile(path.join(repo, '.claude', 'settings.local.json'), '{ "env": { "FOO": "1" } }\n');
      await fs.appendFile(path.join(repo, '.git', 'info', 'exclude'), '/.claude/settings.local.json\n');
      const original = await snapshot(repo);
      await wire(['-y']);
      expect(await addresses()).toEqual([MAIN]);
      // As an older build left it: no service in the record, no commit hook.
      const recordFile = path.join(repo, '.git', 'knowledge-graph-wire.json');
      const { service: _service, ...older } = JSON.parse(await fs.readFile(recordFile, 'utf8'));
      await fs.writeFile(recordFile, JSON.stringify(older));
      await fs.rm(path.join(repo, '.git', 'hooks', 'post-commit'));

      const { code, io } = await wire(['-y'], [], { KG_SANDBOX: 'acme' });
      expect(code).toBe(0);
      expect(io.stdout()).toContain(`to sandbox acme (${SANDBOX}) instead of the main service (${MAIN})`);
      expect(await addresses()).toEqual([SANDBOX]);
      expect(JSON.parse((await snapshot(repo))['.claude/settings.local.json']).hooks.Stop).toHaveLength(1);

      await unwire(['-y']);
      expect(await snapshot(repo)).toEqual(original);
    });

    test('keeps the sandbox when run again without KG_SANDBOX', async () => {
      await wire(['-y'], [], { KG_SANDBOX: 'acme' });
      const once = await snapshot(repo);
      expect((await wire(['-y'])).code).toBe(0);
      expect(await snapshot(repo)).toEqual(once);
      expect((await wire(['--status'])).io.stdout()).toContain(`service: sandbox acme (${SANDBOX})`);
    });

    test("moves a local-scope MCP entry too", async () => {
      await fs.writeFile(path.join(repo, '.mcp.json'), '{ "mcpServers": {} }\n');
      git(repo, 'add', '.mcp.json');
      git(repo, 'commit', '-q', '-m', 'mcp');
      await wire(['-y']);
      await wire(['-y'], [], { KG_SANDBOX: 'acme' });
      expect(mcp.entries.get(repo)).toBe(SANDBOX);
    });

    test('puts a wired repository back as it was when moving it fails', async () => {
      await wire(['-y']);
      // Un-hides a file wire adds, but only once the move has rewritten it.
      const before = await snapshot(repo);
      await fs.rm(path.join(repo, '.claude', 'skills'), { recursive: true });
      await fs.writeFile(path.join(repo, '.claude', 'skills'), 'in the way\n');
      const { code } = await wire(['-y'], [], { KG_SANDBOX: 'acme' });
      expect(code).toBe(1);
      const after = await snapshot(repo);
      for (const f of ['.claude/settings.local.json', '.mcp.json', '.git/info/exclude', '.git/knowledge-graph-wire.json', '.git/hooks/post-commit']) {
        expect(after[f], f).toBe(before[f]);
      }
    });

    test('refuses a sandbox that has never been started', async () => {
      const before = await snapshot(repo);
      const { code, io } = await wire(['-y'], [], { KG_SANDBOX: 'nope' });
      expect(code).toBe(1);
      expect(io.stderr()).toContain('no sandbox nope');
      expect(await snapshot(repo)).toEqual(before);
    });
  });

  test('refuses a linked worktree and names the main checkout', async () => {
    const tree = path.join(tmp, 'tree');
    git(repo, 'worktree', 'add', '-q', tree);
    const io = captureIo({ cwd: tree });
    expect(await reportingErrors('wire', io, () => wireCommand(['-y'], io, async () => settings, deps))).toBe(1);
    expect(io.stderr()).toContain(`wire its main checkout (${repo})`);
  });

  describe('the post-commit hook', () => {
    const hook = () => path.join(repo, '.git', 'hooks', 'post-commit');

    test('goes on top of the hook that is there, and unwire gives that back exactly', async () => {
      const theirs = '#!/usr/bin/env bash\nset -e\necho theirs\nexit 0\n';
      await fs.writeFile(hook(), theirs, { mode: 0o755 });
      const { io } = await wire(['-y']);
      expect(io.stdout()).toContain('a block on top of the hook there');
      const text = await fs.readFile(hook(), 'utf8');
      expect(text.startsWith('#!/usr/bin/env bash\n# >>> knowledge-graph')).toBe(true);
      expect(text.endsWith('set -e\necho theirs\nexit 0\n')).toBe(true);
      await unwire(['-y']);
      expect(await fs.readFile(hook(), 'utf8')).toBe(theirs);
    });

    test.each([
      ['shared or committed hooks (core.hooksPath)', async () => void git(repo, 'config', 'core.hooksPath', '.husky'), 'core.hooksPath is set'],
      ['a hook in another language', async () => fs.writeFile(hook(), '#!/usr/bin/env python3\nprint(1)\n', { mode: 0o755 }), "isn't a shell script"],
      ['a hook that is turned off', async () => fs.writeFile(hook(), '#!/bin/sh\necho hi\n', { mode: 0o644 }), "isn't executable"],
      ['a linked hook', async () => fs.symlink('/bin/ls', hook()), 'is a link'],
    ])('leaves %s alone, says so, and wires the rest', async (_name, arrange, why) => {
      await arrange();
      const before = (await snapshot(repo))['.git/hooks/post-commit'];
      const { code, io } = await wire(['-y']);
      expect(code).toBe(0);
      expect(io.stdout()).toContain(why);
      expect((await snapshot(repo))['.git/hooks/post-commit']).toBe(before);
      expect((await wire(['--status'])).io.stdout()).toContain('Stop hook: in settings.local.json');
    });
  });

  test('--status says what is wired', async () => {
    let r = await wire(['--status']);
    expect(r.code).toBe(0);
    expect(r.io.stdout()).toContain('skill recall: missing');
    expect(r.io.stdout()).toContain('MCP: not wired');
    await wire(['-y']);
    r = await wire(['--status']);
    expect(r.io.stdout()).toContain('skill recall: ours');
    expect(r.io.stdout()).toContain('MCP: .mcp.json (ours)');
    expect(r.io.stdout()).toContain('Stop hook: in settings.local.json');
    expect(r.io.stdout()).toContain('exclude block: present');
    expect(r.io.stdout()).toContain('post-commit hook: ours');
    expect(r.io.stdout()).toContain('service: the main service (http://127.0.0.1:5999)');
  });
});
