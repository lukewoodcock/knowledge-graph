import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { existsSync, promises as fs } from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { localCommand, LocalDeps } from '../src/kg/local';
import { reportingErrors } from '../src/kg/io';
import { runKg } from '../src/kg/cli';
import { loadKgSettings, KgSettings } from '../src/kg/settings';
import { captureIo } from './helpers/kg-io';
import { close, listen } from './helpers/mock-ollama';
import { freePort } from './helpers/ports';

const FAKE_CLAUDE = path.join(__dirname, 'fixtures', 'kg', 'fake-claude.js');
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** A stand-in for Ollama's model API: which models it has, and what kg local asks it to create. */
interface FakeOllama {
  models: Map<string, { parameters?: string; remote_host?: string }>;
  created: unknown[];
}

function fakeOllama(state: FakeOllama): http.Server {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/version') return res.end('{"version":"0.13.0"}');
      const json = body ? JSON.parse(body) : {};
      if (req.url === '/api/show') {
        const m = state.models.get(json.model);
        return m ? res.end(JSON.stringify({ capabilities: ['tools'], ...m })) : res.writeHead(404).end('{"error":"not found"}');
      }
      if (req.url === '/api/create') {
        state.created.push(json);
        state.models.set(json.model, { parameters: `num_ctx                        ${json.parameters.num_ctx}` });
        return res.end('{"status":"success"}');
      }
      res.writeHead(404).end('{}');
    });
  });
}

describe('kg local', () => {
  const ollama: FakeOllama = { models: new Map(), created: [] };
  let ollamaServer: http.Server;
  let ollamaUrl: string;
  let tmp: string;
  let out: string;
  let settings: KgSettings;

  beforeAll(async () => {
    ollamaServer = fakeOllama(ollama);
    ollamaUrl = `http://127.0.0.1:${await listen(ollamaServer)}`;
  });
  afterAll(() => close(ollamaServer));

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-local-'));
    out = path.join(tmp, 'claude-saw.json');
    ollama.models = new Map([['qwen3.6:35b-a3b-coding', {}]]);
    ollama.created = [];
    settings = loadKgSettings(
      { HOME: tmp, KG_DATA_DIR: path.join(tmp, 'data'), KG_STATE_DIR: path.join(tmp, 'state'), KG_OLLAMA_URL: ollamaUrl, KG_SERVICE_PORT: '9' },
      null,
    );
  });

  async function local(args: string[], over: Parameters<typeof captureIo>[0] = {}, deps: LocalDeps = {}) {
    const io = captureIo({
      cwd: tmp,
      ...over,
      env: { PATH: process.env.PATH, HOME: tmp, FAKE_CLAUDE_OUT: out, ...over.env },
    });
    const code = await reportingErrors('local', io, () => localCommand(args, io, async () => settings, { claude: FAKE_CLAUDE, ...deps }));
    return { code, io };
  }

  const claudeSaw = async () =>
    JSON.parse(await fs.readFile(out, 'utf8')) as { args: string[]; env: Record<string, string>; mcp: any; mcpFile: string; web: number };

  test('refuses an Ollama URL that is not on this machine, before starting anything', async () => {
    const io = captureIo({ env: { HOME: tmp, KG_OLLAMA_URL: 'http://gpu-box.lan:11434' } });
    expect(await runKg(['local'], io)).toBe(1);
    expect(io.stderr()).toContain('http://gpu-box.lan:11434 is not on this machine');
  });

  test('refuses an Ollama cloud model, by its name or by what Ollama says of it', async () => {
    settings = { ...settings, localModel: 'gpt-oss:120b-cloud' };
    let r = await local([]);
    expect(r.code).toBe(1);
    expect(r.io.stderr()).toContain('gpt-oss:120b-cloud is an Ollama cloud model');

    ollama.models.set('deepseek-v3.1:671b', { remote_host: 'https://ollama.com:443' });
    settings = { ...settings, localModel: 'deepseek-v3.1:671b' };
    r = await local([]);
    expect(r.code).toBe(1);
    expect(r.io.stderr()).toContain('deepseek-v3.1:671b is an Ollama cloud model');
    await expect(fs.stat(out)).rejects.toThrow();
  });

  test('says so when Ollama is not running, or the model is not pulled', async () => {
    settings = { ...settings, ollamaUrl: 'http://127.0.0.1:9' };
    let r = await local([]);
    expect(r.code).toBe(1);
    expect(r.io.stderr()).toContain("Ollama isn't running at http://127.0.0.1:9");

    settings = { ...settings, ollamaUrl, localModel: 'qwen3:8b' };
    r = await local([]);
    expect(r.code).toBe(1);
    expect(r.io.stderr()).toContain('ollama pull qwen3:8b');
  });

  test('creates the model tag with the context window, once', async () => {
    expect((await local([])).code).toBe(0);
    expect(ollama.created).toEqual([
      { model: 'qwen3.6-35b-a3b-coding-kg-131072', from: 'qwen3.6:35b-a3b-coding', parameters: { num_ctx: 131072 }, stream: false },
    ]);
    await local([]);
    expect(ollama.created).toHaveLength(1);
  });

  test('recreates a tag whose window is not the configured one', async () => {
    ollama.models.set('my-tag', { parameters: 'num_ctx 65536' });
    settings = { ...settings, localModelTag: 'my-tag' };
    await local([]);
    expect(ollama.created).toEqual([expect.objectContaining({ model: 'my-tag', parameters: { num_ctx: 131072 } })]);
  });

  test('runs claude with the session it built, its proxy refusing the web, and cleans up after', async () => {
    const { code, io } = await local(['-p', 'hello'], {}, {});
    expect(code).toBe(0);
    const saw = await claudeSaw();
    expect(saw.args.slice(-2)).toEqual(['-p', 'hello']);
    expect(saw.args).toContain('--strict-mcp-config');
    expect(saw.env.ANTHROPIC_BASE_URL).toBe(ollamaUrl);
    expect(saw.env.KG_SERVICE_URL).toBe('http://127.0.0.1:9');
    expect(Object.keys(saw.mcp.mcpServers)).toEqual(['knowledge-graph']);
    expect(saw.web).toBe(403);
    const egress = await fs.readFile(path.join(tmp, 'state', 'local-egress.log'), 'utf8');
    expect(egress).toMatch(/ blocked blocked\.example:80\n$/);
    await expect(fs.stat(saw.mcpFile)).rejects.toThrow();
    await expect(fs.stat(saw.env.KG_LOCAL_RUN_FILE)).rejects.toThrow();
    expect(io.stderr()).toContain("the knowledge-graph service isn't running; /recall won't work (kg service start).");
  });

  describe('watching for traffic that skips the proxy', () => {
    const log = async () => (await fs.readFile(path.join(tmp, 'state', 'local-bypass.log'), 'utf8')).trim().split('\n');
    const direct = `p${process.pid}\ncnode\nn10.0.0.1:1->203.0.113.7:443\np77\nccurl\nn10.0.0.1:2->203.0.113.8:443\n`;
    let listening: string;
    const tools = (lsof: string | null) => ({
      ps: async () => `${process.pid} 1 1\n77 ${process.pid} 1\n`,
      lsof: async () => lsof === null ? null : listening + lsof,
    });
    beforeEach(async () => {
      settings = { ...settings, proxyPort: await freePort() };
      listening = `p${process.pid}\ncnode\nn127.0.0.1:${settings.proxyPort}\n`;
    });

    test('runs for as long as the session, and leaves a quiet log when nothing does', async () => {
      const { io } = await local([], {}, { watchTools: tools('') });
      const lines = await log();
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(new RegExp(` watching pid ${process.pid}$`));
      expect(lines[1]).toMatch(/ stopped$/);
      expect(io.stderr()).not.toContain('skipped the proxy');
    });

    test('logs it, and says so when the session ends', async () => {
      const { code, io } = await local([], {}, { watchTools: tools(direct) });
      expect(code).toBe(0);
      expect((await log()).filter(l => l.includes(' direct '))).toHaveLength(2);
      expect(io.stderr()).toContain('2 connections skipped the proxy and left this machine; see ');
      expect(io.stderr()).not.toContain('UDP');
    });

    test('says when a UDP socket could have sent traffic anywhere', async () => {
      const { io } = await local([], {}, { watchTools: tools('p77\ncdig\nPUDP\nn*:5353\n') });
      expect(io.stderr()).toContain('1 UDP socket could have sent traffic off this machine; see ');
      expect(io.stderr()).not.toContain('skipped the proxy');
    });

    test("with --allow-web, the proxy's own connections aren't counted", async () => {
      const { io } = await local(['--allow-web'], {}, { watchTools: tools(direct) });
      expect(io.stderr()).toContain('1 connection skipped the proxy');
      expect((await log()).join()).toContain('curl');
    });

    test("says so when it couldn't watch the whole session", async () => {
      let looks = 0;
      const { io } = await local([], {}, { watchTools: { ...tools(''), lsof: async () => (looks++ === 0 ? listening : null) } });
      expect(io.stderr()).toContain("for part of the session it couldn't watch");
    });

    test('with the real ps and lsof, sees its own proxy and leaves a quiet log', async () => {
      if (!['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof'].some(p => existsSync(p))) return;
      const { io } = await local([]);
      expect(io.stderr()).not.toContain('watch');
      expect((await log()).map(l => l.split(' ')[1])).toEqual(['watching', 'stopped']);
    });

    test('without ps or lsof the session runs, and says that it is not watched', async () => {
      const { code, io } = await local([], {}, { watchTools: tools(null) });
      expect(code).toBe(0);
      expect(io.stderr()).toContain('ps and lsof are needed to watch for traffic that skips the proxy');
      expect((await log()).at(-1)).toContain('not watching');
    });
  });

  test("passes claude's exit code on", async () => {
    expect((await local([], { env: { FAKE_CLAUDE_EXIT: '3' } })).code).toBe(3);
  });

  test('on a terminal, prints the local resume command for the session on exit', async () => {
    const { io } = await local([], { stdoutIsTTY: true, env: { FAKE_CLAUDE_SESSION: ID } });
    expect(io.stdout()).toContain(`kg local --resume ${ID}`);
    expect(io.stdout()).toContain('not `claude --resume`');
  });

  test('the hint resumes through the launcher named in KG_LOCAL_LAUNCHER, keeping the sandbox', async () => {
    const sandbox = async () => 'http://127.0.0.1:7';
    const env = { KG_LOCAL_LAUNCHER: 'kg-new', KG_SANDBOX: 'scratch', FAKE_CLAUDE_SESSION: ID };
    const { io } = await local([], { stdoutIsTTY: true, env }, { sandbox });
    expect(io.stdout()).toContain(`  KG_SANDBOX=scratch kg-new --resume ${ID}\n`);
    expect(io.stdout()).not.toContain('kg local --resume');
  });

  test('a blank KG_LOCAL_LAUNCHER falls back to kg local', async () => {
    const { io } = await local([], { stdoutIsTTY: true, env: { KG_LOCAL_LAUNCHER: '  ', FAKE_CLAUDE_SESSION: ID } });
    expect(io.stdout()).toContain(`  kg local --resume ${ID}\n`);
  });

  test('prints no resume hint when stdout is not a terminal, or no session was recorded', async () => {
    expect((await local([], { env: { FAKE_CLAUDE_SESSION: ID } })).io.stdout()).toBe('');
    expect((await local([], { stdoutIsTTY: true })).io.stdout()).toBe('');
  });

  test('KG_SANDBOX points the session at the sandbox, started first, and the hint keeps it', async () => {
    const started: string[] = [];
    const sandbox = async (name: string) => {
      started.push(name);
      return 'http://127.0.0.1:7';
    };
    const { io } = await local([], { stdoutIsTTY: true, env: { KG_SANDBOX: 'scratch', FAKE_CLAUDE_SESSION: ID } }, { sandbox });
    expect(started).toEqual(['scratch']);
    const saw = await claudeSaw();
    expect(saw.env).toMatchObject({ KG_SERVICE_URL: 'http://127.0.0.1:7', KG_DISABLE: '1', KG_SANDBOX: 'scratch' });
    expect(saw.mcp.mcpServers['knowledge-graph'].env.KG_SERVICE_URL).toBe('http://127.0.0.1:7');
    expect(io.stdout()).toContain(`KG_SANDBOX=scratch kg local --resume ${ID}`);
  });

  test('says so when claude is not on the PATH', async () => {
    const { code, io } = await local([], {}, { claude: path.join(tmp, 'no-claude') });
    expect(code).toBe(1);
    expect(io.stderr()).toContain("can't run");
  });

  test('--install-guard and --uninstall-guard change only the Claude Code user settings, and are explicit', async () => {
    const configDir = path.join(tmp, 'claude-config');
    const settingsFile = path.join(configDir, 'settings.json');
    let r = await local(['--install-guard'], { env: { CLAUDE_CONFIG_DIR: configDir } });
    expect(r.code).toBe(0);
    expect(r.io.stdout()).toContain(`installed in ${settingsFile}`);
    const [entry] = JSON.parse(await fs.readFile(settingsFile, 'utf8')).hooks.UserPromptSubmit;
    expect(entry.hooks[0].command).toMatch(/session-guard\.js' guard '.*\/state\/local-sessions\.txt'$/);
    await expect(fs.stat(out)).rejects.toThrow();

    r = await local(['--uninstall-guard'], { env: { CLAUDE_CONFIG_DIR: configDir } });
    expect(r.io.stdout()).toContain(`removed from ${settingsFile}`);
    expect(JSON.parse(await fs.readFile(settingsFile, 'utf8'))).toEqual({});
  });

  test('a plain kg local never touches the user settings', async () => {
    const configDir = path.join(tmp, 'claude-config');
    await local([], { env: { CLAUDE_CONFIG_DIR: configDir } });
    await expect(fs.stat(configDir)).rejects.toThrow();
  });
});
