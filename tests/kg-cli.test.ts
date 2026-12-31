import { describe, test, expect } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runKg } from '../src/kg/cli';
import { loadKgSettings } from '../src/kg/settings';
import { captureIo } from './helpers/kg-io';

describe('kg command line', () => {
  test('kg --help lists the commands', async () => {
    const io = captureIo();
    expect(await runKg(['--help'], io)).toBe(0);
    for (const cmd of ['kg local', 'kg note', 'kg wire', 'kg unwire', 'kg check', 'kg backfill', 'kg service', 'kg tags', 'kg ask']) {
      expect(io.stdout()).toContain(cmd);
    }
  });

  test.each(['local', 'note', 'wire', 'unwire', 'check', 'backfill', 'service', 'tags', 'ask'])('kg %s --help prints its usage', async cmd => {
    const io = captureIo();
    expect(await runKg([cmd, '--help'], io)).toBe(0);
    expect(io.stdout()).toMatch(new RegExp(`^Usage: kg ${cmd}`));
  });

  test('an unknown command is a usage error', async () => {
    const io = captureIo();
    expect(await runKg(['frobnicate'], io)).toBe(2);
    expect(io.stderr()).toContain('unknown command frobnicate');
  });

  test('kg ask with no question is a usage error', async () => {
    const io = captureIo();
    expect(await runKg(['ask'], io)).toBe(2);
  });

  test('kg ask refuses a non-loopback Ollama URL before reading any note', async () => {
    const io = captureIo({ env: { KG_OLLAMA_URL: 'http://ollama.example.com:11434' } });
    expect(await runKg(['ask', 'what did we decide?'], io)).toBe(1);
    expect(io.stderr()).toContain('is not on this machine');
  });
});

describe('kg settings', () => {
  const home = '/home/someone';

  test('defaults: a data dir under the home folder, the usual ports and models', () => {
    const s = loadKgSettings({ HOME: home }, null);
    expect(s.dataDir).toBe('/home/someone/.local/share/knowledge-graph');
    expect(s.vaultPath).toBe('/home/someone/.local/share/knowledge-graph/vault');
    expect(s.stateDir).toBe('/home/someone/.local/state/knowledge-graph');
    expect(s.servicePort).toBe(5678);
    expect(s.sandboxPorts).toEqual({ base: 5680, count: 20 });
    expect(s.ollamaUrl).toBe('http://127.0.0.1:11434');
    expect(s.localModel).toBe('qwen3.6:35b-a3b-coding');
    expect(s.localContext).toBe(131072);
    expect(s.localModelTag).toBe('qwen3.6-35b-a3b-coding-kg-131072');
  });

  test('the config file sets them, and the environment wins over it', () => {
    const file = { dataDir: '/data/kg', servicePort: 7000, localModel: 'qwen3:8b', localContext: 65536 };
    const s = loadKgSettings({ HOME: home, KG_SERVICE_PORT: '7100' }, file);
    expect(s.dataDir).toBe('/data/kg');
    expect(s.vaultPath).toBe('/data/kg/vault');
    expect(s.servicePort).toBe(7100);
    expect(s.localModelTag).toBe('qwen3-8b-kg-65536');
  });

  test('every setting has an environment variable', () => {
    const s = loadKgSettings(
      {
        HOME: home,
        KG_DATA_DIR: '/d',
        KG_STATE_DIR: '/st',
        KG_VAULT: '/v',
        KG_SERVICE_PORT: '6000',
        KG_SANDBOX_PORT_BASE: '6100',
        KG_SANDBOX_PORT_COUNT: '5',
        KG_OLLAMA_URL: 'http://localhost:11500/',
        KG_LOCAL_MODEL: 'm:1',
        KG_LOCAL_CONTEXT: '1000',
        KG_LOCAL_MODEL_TAG: 'my-tag',
        KG_LOCAL_PROXY_PORT: '6200',
        KG_LOCAL_WATCH_MS: '100',
        KG_SERVICE_MODEL: 'small:1',
        KG_EMBED_MODEL: 'emb',
      },
      null,
    );
    expect(s).toMatchObject({
      dataDir: '/d',
      stateDir: '/st',
      vaultPath: '/v',
      servicePort: 6000,
      sandboxPorts: { base: 6100, count: 5 },
      ollamaUrl: 'http://localhost:11500',
      localModel: 'm:1',
      localContext: 1000,
      localModelTag: 'my-tag',
      proxyPort: 6200,
      watchIntervalMs: 100,
      serviceModel: 'small:1',
      embedModel: 'emb',
    });
  });

  test('the config file is $KG_CONFIG, and a broken one is an error', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-settings-'));
    const file = path.join(dir, 'config.json');
    await fs.writeFile(file, '{ "servicePort": 6001 }');
    const io = captureIo({ env: { HOME: dir, KG_CONFIG: file } });
    expect(await runKg(['service', 'url'], io)).toBe(0);
    expect(io.stdout()).toBe('http://127.0.0.1:6001\n');

    await fs.writeFile(file, '{ nope');
    const bad = captureIo({ env: { HOME: dir, KG_CONFIG: file } });
    expect(await runKg(['service', 'url'], bad)).toBe(1);
    expect(bad.stderr()).toContain(`${file} isn't valid JSON`);
  });
});
