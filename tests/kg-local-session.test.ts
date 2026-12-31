import { describe, test, expect } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { localSession, LocalSessionInput } from '../src/kg/local-session';
import { loadKgSettings, REPO_DIR } from '../src/kg/settings';
import { loadHookConfig } from '../src/hook/payload';

const settings = loadKgSettings({ HOME: '/home/someone', KG_DATA_DIR: '/data/kg', KG_STATE_DIR: '/state/kg' }, null);

function input(over: Partial<LocalSessionInput> = {}): LocalSessionInput {
  return {
    settings,
    baseEnv: { PATH: '/usr/bin', HOME: '/home/someone' },
    proxyUrl: 'http://127.0.0.1:49999',
    serviceUrl: 'http://127.0.0.1:5678',
    sandbox: null,
    runFile: '/tmp/run-file',
    mcpConfigFile: '/tmp/mcp.json',
    claudeArgs: [],
    ...over,
  };
}

/** The environment `kg local` builds for Claude Code. */
describe('kg local session', () => {
  test('model calls go to the local Ollama, every model role to the local model', () => {
    const { env } = localSession(input());
    const tag = 'qwen3.6-35b-a3b-coding-kg-131072';
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434',
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_MODEL: tag,
      ANTHROPIC_DEFAULT_OPUS_MODEL: tag,
      ANTHROPIC_DEFAULT_SONNET_MODEL: tag,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: tag,
      ANTHROPIC_SMALL_FAST_MODEL: tag,
      CLAUDE_CODE_SUBAGENT_MODEL: tag,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '131072',
    });
  });

  test("auto mode's safety check runs on the local model, not on Anthropic's server", () => {
    const { env } = localSession(
      input({ baseEnv: { PATH: '/usr/bin', CLAUDE_CODE_AUTO_MODE_SERVER: '1', CLAUDE_CODE_AUTO_MODE_MODEL: 'claude-sonnet-5' } }),
    );
    expect(env).toMatchObject({
      CLAUDE_CODE_AUTO_MODE_SERVER: '0',
      CLAUDE_CODE_AUTO_MODE_MODEL: 'qwen3.6-35b-a3b-coding-kg-131072',
    });
  });

  test("auto mode's safety check is told the knowledge-graph tools are the user's own, on top of its defaults", () => {
    // /remember runs `node <repo>/dist/remember.js`; without this the check blocks it as code from an external source.
    const { settings: sessionSettings } = localSession(input());
    const [defaults, tools] = sessionSettings.autoMode.environment;
    expect(defaults).toBe('$defaults');
    expect(tools).toContain(`node ${path.join(REPO_DIR, 'dist')}/`);
    expect(tools).toMatch(/not code from an external source/);
  });

  test("Claude Code's own traffic is switched off and other web traffic goes to the proxy", () => {
    const { env } = localSession(input());
    expect(env).toMatchObject({
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DISABLE_AUTOUPDATER: '1',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      HTTPS_PROXY: 'http://127.0.0.1:49999',
      HTTP_PROXY: 'http://127.0.0.1:49999',
      https_proxy: 'http://127.0.0.1:49999',
      http_proxy: 'http://127.0.0.1:49999',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
      KG_LOCAL: '1',
      KG_SERVICE_URL: 'http://127.0.0.1:5678',
      KG_LOCAL_RUN_FILE: '/tmp/run-file',
      PATH: '/usr/bin',
    });
  });

  test('no Anthropic credential reaches it', () => {
    const { env } = localSession(
      input({
        baseEnv: {
          PATH: '/usr/bin',
          ANTHROPIC_API_KEY: 'sk-ant-1',
          ANTHROPIC_AUTH_TOKEN: 'tok',
          ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: 1',
          CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
          CLAUDE_CODE_USE_BEDROCK: '1',
          CLAUDE_CODE_USE_VERTEX: '1',
          CLAUDE_CODE_USE_FOUNDRY: '1',
          AWS_BEARER_TOKEN_BEDROCK: 'b',
        },
      }),
    );
    for (const key of [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_CUSTOM_HEADERS',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'AWS_BEARER_TOKEN_BEDROCK',
    ]) {
      expect(env).not.toHaveProperty(key);
    }
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('ollama');
  });

  test('the only MCP server is knowledge-graph, on the session\'s service', () => {
    const { mcpConfig, args } = localSession(input({ serviceUrl: 'http://127.0.0.1:5690' }));
    expect(Object.keys(mcpConfig.mcpServers)).toEqual(['knowledge-graph']);
    const server = mcpConfig.mcpServers['knowledge-graph'];
    expect(server.args[0]).toMatch(/dist\/mcp\/server\.js$/);
    expect(server.env).toEqual({ KG_SERVICE_URL: 'http://127.0.0.1:5690' });
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('/tmp/mcp.json');
  });

  test('Claude Code denies git push, and its own arguments come last, after an option that takes one value', () => {
    const { args } = localSession(input({ claudeArgs: ['fix the bug', '--resume', 'abc'] }));
    const i = args.indexOf('--disallowedTools');
    expect(args.slice(i, i + 3)).toEqual(['--disallowedTools', 'Bash(git push:*)', 'Bash(git push)']);
    expect(args.slice(-3)).toEqual(['fix the bug', '--resume', 'abc']);
    // --disallowedTools and --mcp-config take several values: a prompt right after them would be eaten.
    expect(args[args.length - 5]).toBe('--settings');
    expect(args[args.indexOf('--model') + 1]).toBe('qwen3.6-35b-a3b-coding-kg-131072');
  });

  test('its sessions are recorded by a SessionStart hook passed with --settings', () => {
    const { args, settings: sessionSettings } = localSession(input());
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual(sessionSettings);
    const [entry] = sessionSettings.hooks.SessionStart;
    expect(entry.hooks[0].command).toMatch(/dist\/kg\/session-guard\.js' record '\/state\/kg\/local-sessions\.txt'$/);
    expect(sessionSettings).not.toHaveProperty('env');
  });

  test("in a sandbox, /recall, /remember and the folder's captures all go to its service", () => {
    const s = localSession(input({ sandbox: 'scratch', serviceUrl: 'http://127.0.0.1:5690' }));
    const sandboxEnv = {
      KG_SERVICE_URL: 'http://127.0.0.1:5690',
      KG_CAPTURE_URL: 'http://127.0.0.1:5690/webhook/knowledge-graph/trigger',
      // For a capture hook too old to know KG_CAPTURE_URL: it does nothing rather than reach the main service.
      KG_DISABLE: '1',
      KG_SANDBOX: 'scratch',
    };
    expect(s.settings.env).toEqual(sandboxEnv);
    expect(s.env).toMatchObject(sandboxEnv);
  });

  test("a sandbox session's captures never reach the main service, whatever the hook command says", () => {
    const s = localSession(input({ sandbox: 'scratch', serviceUrl: 'http://127.0.0.1:5690' }));
    // The wired hook command sets the main service's KG_URL inline.
    const hookEnv = { ...s.env, ...s.settings.env, KG_URL: 'http://127.0.0.1:5678/webhook/knowledge-graph/trigger' };
    expect(loadHookConfig(hookEnv).url).toBe('http://127.0.0.1:5690/webhook/knowledge-graph/trigger');
  });

  test('outside a sandbox, a KG_CAPTURE_URL from the shell is dropped, so captures go where the folder is wired', () => {
    const s = localSession(input({ baseEnv: { PATH: '/usr/bin', KG_CAPTURE_URL: 'http://127.0.0.1:5690/webhook/knowledge-graph/trigger' } }));
    expect(s.env).not.toHaveProperty('KG_CAPTURE_URL');
  });

  test("the user's own GIT_CONFIG_* entries are kept, and the push rule is added after them", () => {
    const { env } = localSession(
      input({ baseEnv: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Someone' } }),
    );
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Someone',
      GIT_CONFIG_KEY_1: 'url.kg-local-no-push::.pushInsteadOf',
      GIT_CONFIG_VALUE_1: '',
    });
  });

  test('a push from that environment fails before any connection, while a fetch works', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-local-push-'));
    const remote = path.join(tmp, 'remote.git');
    const clone = path.join(tmp, 'clone');
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
    git(tmp, 'init', '-q', '--bare', '-b', 'main', remote);
    git(tmp, 'clone', '-q', remote, clone);
    git(clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
    git(clone, 'push', '-q', 'origin', 'HEAD:main'); // set up outside the session

    git(clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'second');
    const { env } = localSession(input({ baseEnv: process.env }));
    const push = spawnSync('git', ['push', 'origin', 'HEAD:main'], { cwd: clone, env, encoding: 'utf8' });
    expect(push.status).not.toBe(0);
    expect(push.stderr).toContain('kg-local-no-push');
    expect(git(remote, 'rev-list', '--count', 'main').trim()).toBe('1');

    const fetch = spawnSync('git', ['fetch', 'origin'], { cwd: clone, env, encoding: 'utf8' });
    expect(fetch.status).toBe(0);
  });
});
