/**
 * `kg local`: Claude Code on the local Ollama model, with the knowledge-graph
 * tools. This module checks the model and the service, runs the egress proxy,
 * the watcher and Claude Code, and prints the resume hint; what Claude Code is given is
 * built in local-session.ts.
 */
import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EgressWatch, WatchTools, startEgressWatch } from './egress-watch';
import { KgIo } from './io';
import { guardCommand, localSession } from './local-session';
import { startEgressProxy } from './proxy';
import { ensureSandbox, mainRunning, mainUrl } from './service';
import { installGuard, uninstallGuard, userSettingsFile } from './session-guard';
import { KgError, KgSettings } from './settings';

export const LOCAL_USAGE = `Usage: kg local [--allow-web] [claude options...]
       kg local --install-guard | --uninstall-guard

Claude Code on the local Ollama model, with the knowledge-graph tools: /recall
and /remember stay on the machine.

  - Model calls go to Ollama's Anthropic-compatible API (KG_OLLAMA_URL), which
    must be loopback; an Ollama cloud model is refused. Every model role uses
    KG_LOCAL_MODEL, through a tag with a KG_LOCAL_CONTEXT window (default 131072).
    Auto mode's safety check runs on that model too, not on Anthropic's server.
  - Claude Code's telemetry, error reports, update checks and claude.ai
    connectors are off, and any Anthropic credential is unset.
  - The only MCP server is knowledge-graph (--strict-mcp-config).
  - All other web traffic goes through a local proxy that refuses it and logs
    each host to <state dir>/local-egress.log. --allow-web (or
    KG_LOCAL_ALLOW_WEB=1) lets it through, still logged.
  - A connection that skips the proxy isn't stopped, but it is logged, to
    <state dir>/local-bypass.log: every KG_LOCAL_WATCH_MS (default 500) it looks
    at the session's processes with ps and lsof.
  - git push is denied, and fails in git itself.
  - KG_SANDBOX=<name> points /recall, /remember and the folder's capture hook
    at a sandbox (KG_CAPTURE_URL); a capture hook too old to know that variable
    is turned off (KG_DISABLE=1).

Its sessions are recorded, and on exit it prints the command that resumes the
session locally (Claude Code's own hint, claude --resume, would continue it on
Anthropic). A script that starts kg local can set KG_LOCAL_LAUNCHER to its own
name, so the hint resumes through that script instead of kg local.

  --install-guard     add a UserPromptSubmit hook to your Claude Code user
                      settings that refuses a prompt in a recorded session
                      unless its model calls go to loopback (fails open)
  --uninstall-guard   remove that hook again
`;

export interface LocalDeps {
  /** The claude executable; default \`claude\` on the PATH. */
  claude?: string;
  /** Starts a sandbox if need be and returns its URL. */
  sandbox?: (name: string) => Promise<string>;
  /** What the watcher asks the system; default ps and lsof. */
  watchTools?: WatchTools;
}

/** Ollama names its cloud models with a "cloud" tag or tag suffix: "gpt-oss:120b-cloud". */
const CLOUD_MODEL = /[:-]cloud$/;

function cloudModel(model: string): KgError {
  return new KgError(
    `${model} is an Ollama cloud model: it runs on Ollama's servers, so the session would leave this machine. ` +
      'Pick a local model with KG_LOCAL_MODEL.',
  );
}

async function ollama(s: KgSettings, api: string, body?: unknown, timeoutMs = 5000): Promise<{ status: number; json: any }> {
  let res: Response;
  try {
    res = await fetch(`${s.ollamaUrl}${api}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new KgError(`Ollama isn't running at ${s.ollamaUrl} (start it, or set KG_OLLAMA_URL).`);
  }
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

/**
 * Makes sure the model tag exists with the configured window: Claude Code's
 * prompt is large, and Ollama's default window would cut it.
 */
async function ensureModelTag(s: KgSettings, say: (line: string) => void): Promise<void> {
  if (CLOUD_MODEL.test(s.localModel)) throw cloudModel(s.localModel);
  await ollama(s, '/api/version', undefined, 2000);
  const tag = await ollama(s, '/api/show', { model: s.localModelTag });
  const ctx = /^num_ctx\s+(\d+)\s*$/m.exec(String(tag.json?.parameters ?? ''));
  if (tag.status === 200 && ctx && Number(ctx[1]) === s.localContext && !tag.json.remote_host) return;

  const base = await ollama(s, '/api/show', { model: s.localModel });
  if (base.status === 404) throw new KgError(`${s.localModel} is not pulled into Ollama. Pull it with: ollama pull ${s.localModel}`);
  if (base.status !== 200) throw new KgError(`Ollama couldn't show ${s.localModel} (HTTP ${base.status}).`);
  if (base.json.remote_host || base.json.remote_model) throw cloudModel(s.localModel);
  const created = await ollama(
    s,
    '/api/create',
    { model: s.localModelTag, from: s.localModel, parameters: { num_ctx: s.localContext }, stream: false },
    600_000,
  );
  if (created.status !== 200) {
    throw new KgError(`Ollama couldn't create ${s.localModelTag}: ${created.json?.error ?? `HTTP ${created.status}`}.`);
  }
  say(`kg local: created ${s.localModelTag} from ${s.localModel} with a ${s.localContext}-token window.`);
}

/** Runs claude in the foreground; resolves with its exit code. */
function runClaude(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<number> {
  return new Promise((resolve, reject) => {
    // Ctrl-C reaches claude, which handles it; kg waits for it to exit.
    const ignore = () => {};
    process.on('SIGINT', ignore);
    const child = spawn(command, args, { stdio: 'inherit', env, cwd });
    const done = () => process.off('SIGINT', ignore);
    child.on('error', err => {
      done();
      reject(new KgError(`can't run ${command} (${err.message}). Is Claude Code installed?`));
    });
    child.on('exit', (code, signal) => {
      done();
      resolve(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1));
    });
  });
}

async function lastSession(runFile: string): Promise<string> {
  const lines = (await fs.readFile(runFile, 'utf8').catch(() => '')).trim().split('\n');
  return lines[lines.length - 1] ?? '';
}

export async function localCommand(
  args: string[],
  io: KgIo,
  settings: () => Promise<KgSettings>,
  deps: LocalDeps = {},
): Promise<number> {
  const say = (line: string) => io.err(`${line}\n`);

  if (args[0] === '--install-guard' || args[0] === '--uninstall-guard') {
    if (args.length > 1) {
      io.err(LOCAL_USAGE);
      return 2;
    }
    const s = await settings();
    const file = userSettingsFile(io.env);
    const command = guardCommand(s, 'guard');
    if (args[0] === '--install-guard') {
      const r = await installGuard(file, command);
      io.out(`kg local: the session guard is ${r === 'installed' ? 'now installed' : 'already installed'} in ${file}.\n`);
      io.out('Plain claude now refuses prompts in kg local sessions. kg local --uninstall-guard removes it.\n');
    } else {
      const r = await uninstallGuard(file, command);
      io.out(r === 'removed' ? `kg local: the session guard is removed from ${file}.\n` : `kg local: no session guard in ${file}.\n`);
    }
    return 0;
  }

  const allowWeb = args.includes('--allow-web') || io.env.KG_LOCAL_ALLOW_WEB === '1';
  const claudeArgs = args.filter(a => a !== '--allow-web');
  const s = await settings();
  await ensureModelTag(s, say);

  const sandbox = io.env.KG_SANDBOX || null;
  let serviceUrl: string;
  if (sandbox) {
    const start = deps.sandbox ?? ((name: string) => ensureSandbox(s, name, io, say));
    serviceUrl = await start(sandbox);
    say(`kg local: sandbox ${sandbox} (${serviceUrl}); code captures go there too.`);
  } else {
    serviceUrl = mainUrl(s);
    if (!(await mainRunning(s))) say("kg local: the knowledge-graph service isn't running; /recall won't work (kg service start).");
  }

  await fs.mkdir(s.stateDir, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-local-'));
  const proxy = await startEgressProxy({ port: s.proxyPort, logFile: path.join(s.stateDir, 'local-egress.log'), allow: allowWeb })
    .catch(async err => {
      await fs.rm(tmp, { recursive: true, force: true });
      throw err;
    });
  const runFile = path.join(tmp, 'sessions');
  const mcpConfigFile = path.join(tmp, 'mcp.json');
  const bypassLog = path.join(s.stateDir, 'local-bypass.log');
  let watch: EgressWatch | undefined;
  let code: number;
  try {
    const session = localSession({
      settings: s,
      baseEnv: io.env,
      proxyUrl: proxy.url,
      serviceUrl,
      sandbox,
      runFile,
      mcpConfigFile,
      claudeArgs,
    });
    await fs.writeFile(mcpConfigFile, JSON.stringify(session.mcpConfig, null, 2));
    await fs.writeFile(runFile, '');
    watch = await startEgressWatch({
      // The proxy runs in this process. When it lets the web through, its connections are in its own log.
      root: process.pid,
      skip: allowWeb ? process.pid : undefined,
      listener: proxy.port,
      logFile: bypassLog,
      intervalMs: s.watchIntervalMs,
      tools: deps.watchTools,
    }).catch(err => {
      if (!(err instanceof KgError)) throw err;
      say(`kg local: ${err.message} Without them, such traffic isn't logged.`);
      return undefined;
    });
    code = await runClaude(deps.claude ?? 'claude', session.args, session.env, io.cwd);
    // Claude Code's own exit hint says \`claude --resume <id>\`, which would continue the session
    // on Anthropic. Print the local one after it.
    const last = await lastSession(runFile);
    if (last && io.stdoutIsTTY) {
      const launcher = io.env.KG_LOCAL_LAUNCHER?.trim() || 'kg local';
      io.out(
        `\nkg local: resume this session locally with:\n  ${sandbox ? `KG_SANDBOX=${sandbox} ` : ''}${launcher} --resume ${last}\n` +
          '(not `claude --resume`, which would send it to Anthropic)\n',
      );
    }
  } finally {
    const { direct, udp, blind } = (await watch?.stop()) ?? { direct: 0, udp: 0, blind: false };
    if (blind) say(`kg local: for part of the session it couldn't watch for traffic that skips the proxy; see ${bypassLog}.`);
    if (direct > 0) say(`kg local: ${direct} connection${direct === 1 ? '' : 's'} skipped the proxy and left this machine; see ${bypassLog}.`);
    if (udp > 0) say(`kg local: ${udp} UDP socket${udp === 1 ? '' : 's'} could have sent traffic off this machine; see ${bypassLog}.`);
    await proxy.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
  return code;
}
