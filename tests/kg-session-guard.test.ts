import { describe, test, expect, beforeEach } from 'vitest';
import { spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { guard, record, installGuard, uninstallGuard } from '../src/kg/session-guard';

const ROOT = path.resolve(__dirname, '..');
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('kg local session guard', () => {
  let tmp: string;
  let registry: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-guard-'));
    registry = path.join(tmp, 'local-sessions.txt');
  });

  describe('record (SessionStart, in kg local sessions only)', () => {
    test('records the session id once, with the time, and in the run file for the resume hint', async () => {
      const runFile = path.join(tmp, 'run');
      record({ session_id: ID }, registry, { KG_LOCAL_RUN_FILE: runFile });
      record({ session_id: ID }, registry, { KG_LOCAL_RUN_FILE: runFile });
      const lines = (await fs.readFile(registry, 'utf8')).trim().split('\n');
      expect(lines).toEqual([expect.stringMatching(new RegExp(`^${ID}\\t\\d{4}-\\d\\d-\\d\\dT`))]);
      expect(await fs.readFile(runFile, 'utf8')).toBe(`${ID}\n${ID}\n`);
    });

    test('ignores anything that is not a session id', async () => {
      record({ session_id: '../../etc/passwd' }, registry, {});
      record({}, registry, {});
      await expect(fs.stat(registry)).rejects.toThrow();
    });
  });

  describe('guard (UserPromptSubmit, in every session once installed)', () => {
    test('refuses a prompt in a recorded session whose model calls leave the machine', () => {
      record({ session_id: ID }, registry, {});
      const out = guard({ session_id: ID }, registry, { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' });
      const decision = JSON.parse(out);
      expect(decision.decision).toBe('block');
      expect(decision.reason).toContain(`kg local --resume ${ID}`);
    });

    test('lets it through when model calls go to loopback, and in a session kg local never started', () => {
      record({ session_id: ID }, registry, {});
      expect(guard({ session_id: ID }, registry, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' })).toBe('');
      expect(guard({ session_id: ID }, registry, { ANTHROPIC_BASE_URL: 'http://localhost:11434' })).toBe('');
      expect(guard({ session_id: 'another' }, registry, {})).toBe('');
    });

    test('a recorded session with no base URL at all is refused (that is plain claude)', () => {
      record({ session_id: ID }, registry, {});
      expect(JSON.parse(guard({ session_id: ID }, registry, {})).decision).toBe('block');
    });

    test('fails open: no registry, or input that is not JSON, lets the prompt through with exit 0', () => {
      expect(guard({ session_id: ID }, path.join(tmp, 'missing.txt'), {})).toBe('');
      const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
      const run = spawnSync(tsx, [path.join(ROOT, 'src', 'kg', 'session-guard.ts'), 'guard', registry], {
        input: 'not json',
        encoding: 'utf8',
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe('');
    });

    test('as a hook process, it reads the prompt event on stdin and prints the decision', () => {
      record({ session_id: ID }, registry, {});
      const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx');
      const run = spawnSync(tsx, [path.join(ROOT, 'src', 'kg', 'session-guard.ts'), 'guard', registry], {
        input: JSON.stringify({ session_id: ID, hook_event_name: 'UserPromptSubmit', prompt: 'hi' }),
        encoding: 'utf8',
        env: { PATH: process.env.PATH, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
      });
      expect(run.status).toBe(0);
      expect(JSON.parse(run.stdout).decision).toBe('block');
    });
  });

  describe('install and uninstall (an explicit step, in the Claude Code user settings)', () => {
    const command = "node '/repo/dist/kg/session-guard.js' guard '/data/local-sessions.txt'";
    let settingsFile: string;
    const mine = {
      model: 'opus',
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'my-own-hook' }] }], Stop: [] },
    };

    beforeEach(async () => {
      settingsFile = path.join(tmp, 'settings.json');
      await fs.writeFile(settingsFile, JSON.stringify(mine, null, 2) + '\n');
    });

    test('adds the guard beside the user\'s own hooks, once', async () => {
      expect(await installGuard(settingsFile, command)).toBe('installed');
      expect(await installGuard(settingsFile, command)).toBe('already installed');
      const s = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
      expect(s.model).toBe('opus');
      expect(s.hooks.UserPromptSubmit).toEqual([
        { hooks: [{ type: 'command', command: 'my-own-hook' }] },
        { hooks: [{ type: 'command', command, timeout: 10 }] },
      ]);
    });

    test('uninstall removes exactly the guard and gives back the file as it was', async () => {
      const before = await fs.readFile(settingsFile, 'utf8');
      await installGuard(settingsFile, command);
      expect(await uninstallGuard(settingsFile, command)).toBe('removed');
      expect(await fs.readFile(settingsFile, 'utf8')).toBe(before);
      expect(await uninstallGuard(settingsFile, command)).toBe('not installed');
    });

    test('works on a settings file that does not exist yet, and leaves none behind', async () => {
      await fs.rm(settingsFile);
      await installGuard(settingsFile, command);
      expect(JSON.parse(await fs.readFile(settingsFile, 'utf8')).hooks.UserPromptSubmit).toHaveLength(1);
      await uninstallGuard(settingsFile, command);
      expect(JSON.parse(await fs.readFile(settingsFile, 'utf8'))).toEqual({});
    });

    test("won't touch a settings file that isn't valid JSON", async () => {
      await fs.writeFile(settingsFile, '{ broken');
      await expect(installGuard(settingsFile, command)).rejects.toThrow("isn't valid JSON");
      expect(await fs.readFile(settingsFile, 'utf8')).toBe('{ broken');
    });
  });
});
