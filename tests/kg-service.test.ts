import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { serviceCommand, ServiceDeps } from '../src/kg/service';
import { loadKgSettings, KgSettings } from '../src/kg/settings';
import { captureIo, CapturedIo } from './helpers/kg-io';
import { freePort, holdPort } from './helpers/ports';

const FAKE_SERVICE = path.join(__dirname, 'fixtures', 'kg', 'fake-service.js');

/** `kg service`, run against a fake service script on free ports in a temporary data folder. */
describe('kg service', () => {
  let dataDir: string;
  let settings: KgSettings;
  const deps: ServiceDeps = { serviceEntry: FAKE_SERVICE, startTimeoutMs: 10_000 };

  async function kg(args: string[], io: CapturedIo = captureIo()): Promise<{ code: number; io: CapturedIo }> {
    const code = await serviceCommand(args, io, async () => settings, deps);
    return { code, io };
  }

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-service-'));
    settings = loadKgSettings(
      {
        HOME: dataDir,
        KG_DATA_DIR: dataDir,
        KG_SERVICE_PORT: String(await freePort()),
        KG_SANDBOX_PORT_BASE: String(await freePort()),
        KG_SANDBOX_PORT_COUNT: '200',
      },
      null,
    );
  });

  afterEach(async () => {
    await kg(['stop']);
  });

  test("won't start without the vault, so nothing is written where the data isn't", async () => {
    const { code, io } = await kg(['start']);
    expect(code).toBe(1);
    expect(io.stdout()).toContain(`${settings.vaultPath} isn't here`);
  });

  test('starts the main service in the background, says so, and stops it', async () => {
    await fs.mkdir(settings.vaultPath);
    const url = `http://127.0.0.1:${settings.servicePort}`;

    let r = await kg(['start']);
    expect(r.code).toBe(0);
    expect(r.io.stdout()).toMatch(new RegExp(`knowledge-graph: started \\(pid \\d+\\) on ${url}`));
    expect((await fetch(`${url}/healthz`)).ok).toBe(true);

    r = await kg(['start']);
    expect(r.io.stdout()).toMatch(/knowledge-graph: already running \(pid \d+\)/);
    r = await kg(['status']);
    expect(r.io.stdout()).toMatch(new RegExp(`knowledge-graph: running \\(pid \\d+\\) on ${url}`));

    r = await kg(['stop']);
    expect(r.code).toBe(0);
    expect(r.io.stdout()).toMatch(/knowledge-graph: stopped \(pid \d+\)/);
    r = await kg(['status']);
    expect(r.io.stdout()).toBe('knowledge-graph: not running.\n');

    const log = await fs.readFile(path.join(dataDir, 'service.log'), 'utf8');
    expect(log).toMatch(/^---- .* kg service start$/m);
    expect(log).toMatch(/^---- .* kg service stop$/m);
  });

  test('makes its data folder when the vault is somewhere else, as on a first start', async () => {
    const vaultPath = path.join(dataDir, 'elsewhere');
    await fs.mkdir(vaultPath);
    settings = { ...settings, vaultPath, dataDir: path.join(dataDir, 'not', 'made', 'yet') };
    const { code, io } = await kg(['start']);
    expect(code).toBe(0);
    expect(io.stdout()).toContain(`logging to ${path.join(settings.dataDir, 'service.log')}`);
  });

  test("a leftover pid file never stops a process that isn't the service on the port", async () => {
    await fs.mkdir(settings.vaultPath);
    // The pid of a program that has nothing to do with it, and a service kg didn't start, as one in a container.
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const service = spawn(process.execPath, [FAKE_SERVICE], {
      stdio: 'ignore',
      env: { ...process.env, PORT: String(settings.servicePort), VAULT_PATH: settings.vaultPath },
    });
    try {
      await fs.writeFile(path.join(dataDir, 'service.pid'), `${other.pid}\n`);
      const url = `http://127.0.0.1:${settings.servicePort}`;
      while (!(await fetch(`${url}/healthz`).then(r => r.ok, () => false))) await new Promise(r => setTimeout(r, 20));

      let r = await kg(['status']);
      expect(r.io.stdout()).toBe(`knowledge-graph: running (pid unknown) on ${url}.\n`);
      r = await kg(['stop']);
      expect(r.code).toBe(1);
      expect(r.io.stdout()).toContain('stop it where it was started');
      expect(other.exitCode ?? other.signalCode).toBeNull();
      expect((await fetch(`${url}/healthz`)).ok).toBe(true);
    } finally {
      other.kill();
      service.kill();
    }
  });

  test('keeps every model call on the local Ollama: cloud settings are cleared', async () => {
    await fs.mkdir(settings.vaultPath);
    const io = captureIo();
    const code = await serviceCommand(['start'], io, async () => settings, {
      ...deps,
      env: { OLLAMA_API_KEY: 'k', OLLAMA_EMBED_URL: 'https://ollama.com', OLLAMA_EMBED_API_KEY: 'k2', PATH: process.env.PATH },
    });
    expect(code).toBe(0);
    const log = await fs.readFile(path.join(dataDir, 'service.log'), 'utf8');
    const env = JSON.parse(log.match(/fake-service env (.*)/)![1]);
    expect(env).toEqual({
      VAULT_PATH: settings.vaultPath,
      PORT: String(settings.servicePort),
      HOST: '127.0.0.1',
      OLLAMA_URL: 'http://127.0.0.1:11434',
      OLLAMA_MODEL: 'qwen3.5:9b',
      OLLAMA_EMBED_MODEL: 'bge-large',
      OLLAMA_API_KEY: null,
      OLLAMA_EMBED_URL: null,
      OLLAMA_EMBED_API_KEY: null,
    });
  });

  test("won't start on a port something else is using", async () => {
    await fs.mkdir(settings.vaultPath);
    const held = await holdPort();
    settings = { ...settings, servicePort: held.port };
    try {
      const { code, io } = await kg(['start']);
      expect(code).toBe(1);
      expect(io.stdout()).toContain(`something else is using port ${held.port}`);
    } finally {
      await held.release();
    }
  }, 15_000);

  describe('sandboxes', () => {
    beforeEach(() => fs.mkdir(settings.vaultPath));

    test('a sandbox is created on its first start, with its own vault, log and port, kept after', async () => {
      const r = await kg(['start', 'scratch']);
      expect(r.code).toBe(0);
      const dir = path.join(dataDir, 'sandboxes', 'scratch');
      const port = Number(await fs.readFile(path.join(dir, 'port'), 'utf8'));
      expect(port).toBeGreaterThanOrEqual(settings.sandboxPorts.base);
      expect(r.io.stdout()).toContain(`knowledge-graph [scratch]: created ${dir}, port ${port}.`);
      expect(r.io.stdout()).toMatch(new RegExp(`knowledge-graph \\[scratch\\]: started \\(pid \\d+\\) on http://127.0.0.1:${port}`));
      expect((await fs.stat(path.join(dir, 'vault'))).isDirectory()).toBe(true);
      expect(await fs.readFile(path.join(dir, 'service.log'), 'utf8')).toContain(`"VAULT_PATH":"${path.join(dir, 'vault')}"`);

      const url = await kg(['url', 'scratch']);
      expect(url.io.stdout()).toBe(`http://127.0.0.1:${port}\n`);

      await kg(['stop', 'scratch']);
      await kg(['start', 'scratch']);
      expect(Number(await fs.readFile(path.join(dir, 'port'), 'utf8'))).toBe(port);
    });

    test('two sandboxes get different ports', async () => {
      await kg(['start', 'one']);
      await kg(['start', 'two']);
      const one = await fs.readFile(path.join(dataDir, 'sandboxes', 'one', 'port'), 'utf8');
      const two = await fs.readFile(path.join(dataDir, 'sandboxes', 'two', 'port'), 'utf8');
      expect(one).not.toBe(two);
    });

    test('status and stop with no name cover the main service and every sandbox', async () => {
      await kg(['start']);
      await kg(['start', 'one']);
      let r = await kg(['status']);
      expect(r.io.stdout()).toMatch(/^knowledge-graph: running .*\nknowledge-graph \[one\]: running .*\n$/);
      r = await kg(['stop']);
      expect(r.io.stdout()).toMatch(/^knowledge-graph: stopped .*\nknowledge-graph \[one\]: stopped .*\n$/);
      r = await kg(['status']);
      expect(r.io.stdout()).toBe('knowledge-graph: not running.\nknowledge-graph [one]: not running.\n');
    });

    test("isn't created while the main vault isn't there", async () => {
      await fs.rmdir(settings.vaultPath);
      const { code, io } = await kg(['start', 'scratch']);
      expect(code).toBe(1);
      expect(io.stdout()).toContain("isn't here; not creating a sandbox");
      await expect(fs.stat(path.join(dataDir, 'sandboxes', 'scratch'))).rejects.toThrow();
    });

    test('a name is lowercase letters, digits and dashes', async () => {
      const { code, io } = await kg(['start', '../escape']);
      expect(code).toBe(2);
      expect(io.stderr()).toContain('a sandbox name is lowercase letters, digits and dashes');
    });

    test('url of a sandbox that was never started is an error', async () => {
      const { code, io } = await kg(['url', 'nope']);
      expect(code).toBe(1);
      expect(io.stderr()).toContain('no sandbox nope');
    });

    test('rm asks, and only a yes stops the sandbox and deletes it', async () => {
      await kg(['start', 'gone']);
      const dir = path.join(dataDir, 'sandboxes', 'gone');

      let r = await kg(['rm', 'gone'], captureIo({ answers: ['n'] }));
      expect(r.code).toBe(1);
      expect(r.io.stderr()).toContain('nothing deleted');
      expect((await fs.stat(dir)).isDirectory()).toBe(true);

      r = await kg(['rm', 'gone'], captureIo({ answers: ['y'] }));
      expect(r.code).toBe(0);
      expect(r.io.stdout()).toMatch(/stopped .*\n.*deleted/);
      await expect(fs.stat(dir)).rejects.toThrow();
    });

    test("a deleted sandbox's port goes to no other sandbox, only back to one of its name", async () => {
      const portOf = async (name: string) => Number(await fs.readFile(path.join(settings.dataDir, 'sandboxes', name, 'port'), 'utf8'));
      await kg(['start', 'one']);
      const port = await portOf('one');
      await kg(['rm', 'one', '-y']);
      await kg(['start', 'two']);
      expect(await portOf('two')).not.toBe(port);
      await kg(['start', 'one']);
      expect(await portOf('one')).toBe(port);
    });

    test('rm -y needs no answer, and rm of an unknown sandbox is an error', async () => {
      await kg(['start', 'gone']);
      expect((await kg(['rm', 'gone', '-y'])).code).toBe(0);
      const r = await kg(['rm', 'gone', '-y']);
      expect(r.code).toBe(1);
      expect(r.io.stderr()).toContain('no sandbox gone');
    });
  });
});
