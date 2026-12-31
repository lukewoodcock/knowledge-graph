import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { reportingErrors } from '../src/kg/io';
import { loadKgSettings, KgSettings } from '../src/kg/settings';
import { tagsCommand } from '../src/kg/tags';
import { captureIo } from './helpers/kg-io';

describe('kg tags', () => {
  let tmp: string;
  let settings: KgSettings;

  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kg-tags-')));
    settings = loadKgSettings({ HOME: tmp, KG_DATA_DIR: path.join(tmp, 'data') }, null);
  });
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

  async function note(vault: string, rel: string, frontmatter: string, body = '') {
    const file = path.join(vault, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `---\n${frontmatter}\n---\n\n${body}\n`);
  }

  async function tags(args: string[] = []) {
    const io = captureIo({ cwd: tmp });
    const code = await reportingErrors('tags', io, () => tagsCommand(args, io, async () => settings));
    return { code, out: io.stdout(), err: io.stderr() };
  }

  test('lists the main vault’s tags, most used first, then by name', async () => {
    const v = settings.vaultPath;
    await note(v, 'code/a.md', 'type: "code"\ntags: [redis, Caching]');
    await note(v, 'code/b.md', 'type: code\ntags: [caching, "auth"]');
    await note(v, 'memos/c.md', "type: memo\ntags: ['caching', redis, zod]");
    const { code, out } = await tags();
    expect(code).toBe(0);
    expect(out).toBe('3\tCaching\n2\tredis\n1\tauth\n1\tzod\n');
  });

  test('reads a list with one tag a line, and # in front of a tag', async () => {
    await note(settings.vaultPath, 'a.md', 'title: "x"\ntags:\n  - redis\n  - "#auth"\nrelated:\n  - nope\ntype: memo');
    expect((await tags()).out).toBe('1\tauth\n1\tredis\n');
  });

  test('counts a note once however often it repeats a tag, and ignores tags in the body and dot folders', async () => {
    const v = settings.vaultPath;
    await note(v, 'a.md', 'tags: [redis, Redis]', '#body\n\ntags: [body]');
    await note(v, '.trash/b.md', 'tags: [redis]');
    await fs.writeFile(path.join(v, 'plain.md'), 'tags: [plain]\n');
    expect((await tags()).out).toBe('1\tredis\n');
  });

  test('--type keeps one type of note, and --notes names the notes', async () => {
    const v = settings.vaultPath;
    await note(v, 'code/b.md', 'type: "code"\ntags: [redis]');
    await note(v, 'code/a.md', 'type: "code"\ntags: [redis]');
    await note(v, 'memos/c.md', 'type: "memo"\ntags: [redis]');
    expect((await tags(['--type', 'code', '--notes'])).out).toBe('2\tredis\n    a\n    b\n');
  });

  test('takes a sandbox by name, or any vault by its folder', async () => {
    await note(path.join(settings.dataDir, 'sandboxes', 'scratch', 'vault'), 'a.md', 'tags: [sandboxed]');
    await note(path.join(tmp, 'other'), 'a.md', 'tags: [elsewhere]');
    // A folder that happens to have the sandbox's name doesn't hide it.
    await note(path.join(tmp, 'scratch'), 'a.md', 'tags: [wrong]');
    expect((await tags(['scratch'])).out).toBe('1\tsandboxed\n');
    expect((await tags(['./scratch'])).out).toBe('1\twrong\n');
    expect((await tags(['other'])).out).toBe('1\telsewhere\n');
  });

  test('says so when there are no tags, or no vault', async () => {
    await note(settings.vaultPath, 'a.md', 'tags: []');
    expect(await tags()).toMatchObject({ code: 0, out: 'No tags.\n' });
    const r = await tags(['nope']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('no sandbox or folder nope');
    await fs.rm(settings.vaultPath, { recursive: true });
    expect((await tags()).err).toContain(`no vault at ${settings.vaultPath}`);
  });

  test('wrong options are a usage error', async () => {
    for (const args of [['--nope'], ['--type'], ['a', 'b']]) expect((await tags(args)).code).toBe(2);
  });
});
