/**
 * What `kg local` hands Claude Code: its environment, its arguments, the
 * settings passed with --settings and the MCP config passed with
 * --mcp-config. All of it is built here, in one place, so a new switch is
 * added here and nowhere else.
 */
import * as path from 'path';
import { CAPTURE_PATH } from '../hook/payload';
import { KgSettings, REPO_DIR } from './settings';

export interface LocalSessionInput {
  settings: KgSettings;
  /** The environment kg local was started with. */
  baseEnv: NodeJS.ProcessEnv;
  /** The egress proxy's URL. */
  proxyUrl: string;
  /** The service /recall and /remember use: the main one or the sandbox's. */
  serviceUrl: string;
  sandbox: string | null;
  /** Where this run's session ids are recorded, for the resume hint. */
  runFile: string;
  /** Where the MCP config below is written. */
  mcpConfigFile: string;
  /** The user's own options for claude, passed on last. */
  claudeArgs: string[];
}

interface CommandHook {
  type: 'command';
  command: string;
}

export interface McpConfig {
  mcpServers: Record<string, { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }>;
}

export interface SessionSettings {
  hooks: { SessionStart: { hooks: CommandHook[] }[] };
  /** Context for auto mode's safety check; Claude Code reads it from --settings, not from a folder's settings. */
  autoMode: { environment: string[] };
  env?: Record<string, string>;
}

/**
 * The line auto mode's check gets about knowledge-graph, after its defaults ("$defaults").
 * /recall and /remember run this repository's scripts from outside the project, which the
 * check otherwise blocks as code from an external source.
 */
export function trustedToolsRule(): string {
  const dist = path.join(REPO_DIR, 'dist');
  return (
    `**knowledge-graph (the user's own local tool)**: \`node ${dist}/...\` (for example remember.js, ` +
    `used by /remember) runs the knowledge-graph tools the user installed on this machine at ${REPO_DIR}. ` +
    'They are not code from an external source. They talk only to the knowledge-graph service on 127.0.0.1.'
  );
}

export interface LocalSession {
  env: NodeJS.ProcessEnv;
  args: string[];
  settings: SessionSettings;
  mcpConfig: McpConfig;
}

/** A word the shell takes as it is. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Where kg local records the ids of the sessions it starts. */
export function sessionRegistry(s: KgSettings): string {
  return path.join(s.stateDir, 'local-sessions.txt');
}

/** The session guard's hook command, for `mode` record or guard. */
export function guardCommand(s: KgSettings, mode: 'record' | 'guard'): string {
  return `node ${shellQuote(path.join(REPO_DIR, 'dist', 'kg', 'session-guard.js'))} ${mode} ${shellQuote(sessionRegistry(s))}`;
}

/** Credentials and switches that would send model calls anywhere but the local Ollama. */
const CLOUD_ENV = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_BEARER_TOKEN_BEDROCK',
];

function withoutCredentials(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_OAUTH') || CLOUD_ENV.includes(k)) continue;
    // Only a sandbox session redirects captures; outside one they go where the folder is wired.
    if (k === 'KG_CAPTURE_URL') continue;
    env[k] = v;
  }
  return env;
}

/**
 * The push block: every git run in the session rewrites each push URL to a
 * transport that doesn't exist, so a push fails locally before any connection.
 * Fetch and pull are unaffected. Added after any GIT_CONFIG_* entries already set.
 */
function noPush(base: NodeJS.ProcessEnv): Record<string, string> {
  const n = parseInt(base.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: 'url.kg-local-no-push::.pushInsteadOf',
    [`GIT_CONFIG_VALUE_${n}`]: '',
  };
}

export function localSession(i: LocalSessionInput): LocalSession {
  const s = i.settings;
  const model = s.localModelTag;
  const noProxy = 'localhost,127.0.0.1,::1';
  // In a sandbox, captures go to its service too (KG_CAPTURE_URL); KG_DISABLE=1 is for
  // capture hooks too old to know that variable, so they do nothing (see loadHookConfig).
  const sandboxEnv: Record<string, string> = i.sandbox
    ? {
        KG_SERVICE_URL: i.serviceUrl,
        KG_CAPTURE_URL: `${i.serviceUrl}${CAPTURE_PATH}`,
        KG_DISABLE: '1',
        KG_SANDBOX: i.sandbox,
      }
    : {};

  const env: NodeJS.ProcessEnv = {
    ...withoutCredentials(i.baseEnv),
    ANTHROPIC_BASE_URL: s.ollamaUrl,
    ANTHROPIC_AUTH_TOKEN: 'ollama',
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    // The model's window as kg local created it; Claude Code assumes 1M for a name it doesn't know.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(s.localContext),
    // Auto mode's safety check: Claude Code asks the model itself (the local one) instead of
    // waiting for Anthropic's server to review the session, which Ollama can't pass through.
    CLAUDE_CODE_AUTO_MODE_SERVER: '0',
    CLAUDE_CODE_AUTO_MODE_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    HTTPS_PROXY: i.proxyUrl,
    HTTP_PROXY: i.proxyUrl,
    https_proxy: i.proxyUrl,
    http_proxy: i.proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    KG_SERVICE_URL: i.serviceUrl,
    // For hooks that behave differently in a local session.
    KG_LOCAL: '1',
    KG_LOCAL_RUN_FILE: i.runFile,
    ...noPush(i.baseEnv),
    ...sandboxEnv,
  };

  const settings: SessionSettings = {
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: guardCommand(s, 'record') }] }] },
    autoMode: { environment: ['$defaults', trustedToolsRule()] },
  };
  // Settings passed with --settings win over the folder's settings.local.json, which points
  // KG_SERVICE_URL at the main service. The capture hook's own KG_URL is set in its command,
  // so KG_CAPTURE_URL is what moves captures.
  if (i.sandbox) settings.env = sandboxEnv;

  const mcpConfig: McpConfig = {
    mcpServers: {
      'knowledge-graph': {
        type: 'stdio',
        command: 'node',
        args: [path.join(REPO_DIR, 'dist', 'mcp', 'server.js')],
        env: { KG_SERVICE_URL: i.serviceUrl },
      },
    },
  };

  // --disallowedTools and --mcp-config take several values, so they go first, and --settings
  // (one value) last: a prompt among the user's arguments is never taken for one of ours.
  const args = [
    '--disallowedTools',
    'Bash(git push:*)',
    'Bash(git push)',
    '--mcp-config',
    i.mcpConfigFile,
    '--strict-mcp-config',
    '--model',
    model,
    '--settings',
    JSON.stringify(settings),
    ...i.claudeArgs,
  ];
  return { env, args, settings, mcpConfig };
}
