/**
 * `kg service`: runs the knowledge-graph service in the background, with a
 * log, for the main vault and for sandboxes.
 *
 * A service kg started has a pid file next to its log. One started some other
 * way (by hand, or by an older script) is still found: by its health check,
 * and by the process listening on its port when that is a knowledge-graph
 * service (`dist/index.js`).
 */
import { execFile, spawn } from 'child_process';
import { promises as fs, openSync, closeSync } from 'fs';
import * as net from 'net';
import * as path from 'path';
import { KgIo, confirmed } from './io';
import { KgError, KgSettings, REPO_DIR } from './settings';

export const SERVICE_USAGE = `Usage: kg service start|stop|status [<sandbox>]
       kg service url [<sandbox>]
       kg service rm <sandbox> [-y]

  start [<sandbox>]    start the main service on 127.0.0.1 (KG_SERVICE_PORT, default
                       5678), or a sandbox's, creating the sandbox on its first start
  stop [<sandbox>]     stop a sandbox's service; with no name, stop all of them, the
                       main one included
  status [<sandbox>]   say what is running; with no name, the main one and every sandbox
  url [<sandbox>]      print the service's URL (for KG_SERVICE_URL)
  rm <sandbox> [-y]    stop a sandbox and delete it, vault included (asks first)

A sandbox is a separate vault with its own service, for notes that mustn't mix
with the main vault. It lives in <data dir>/sandboxes/<name>/ (vault/,
service.log, port); its port is the first free one from KG_SANDBOX_PORT_BASE
(default 5680), picked on its first start and kept. Every model call goes to the
local Ollama: cloud model settings are cleared from the service's environment.
`;

/** What tests swap out: the script that is the service, and how long it may take to come up. */
export interface ServiceDeps {
  /** Default: the built service, dist/index.js. */
  serviceEntry?: string;
  startTimeoutMs?: number;
  /** The environment the service inherits (before kg's settings); default the command's. */
  env?: NodeJS.ProcessEnv;
}

/** The main service (name null) or a sandbox, and where its files are. */
interface Target {
  name: string | null;
  /** The sandbox's folder; the data dir for the main service. */
  dir: string;
  vault: string;
  log: string;
  pidFile: string;
  /** null for a sandbox that has no port yet (never started). */
  port: number | null;
}

const SANDBOX_NAME = /^[a-z0-9][a-z0-9-]*$/;

export class UsageError extends KgError {}

function sandboxesDir(s: KgSettings): string {
  return path.join(s.dataDir, 'sandboxes');
}

async function readPort(file: string): Promise<number | null> {
  try {
    const n = parseInt(await fs.readFile(file, 'utf8'), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function target(s: KgSettings, name: string | null): Promise<Target> {
  if (name === null) {
    return {
      name,
      dir: s.dataDir,
      vault: s.vaultPath,
      log: path.join(s.dataDir, 'service.log'),
      pidFile: path.join(s.dataDir, 'service.pid'),
      port: s.servicePort,
    };
  }
  if (!SANDBOX_NAME.test(name)) throw new UsageError('a sandbox name is lowercase letters, digits and dashes.');
  const dir = path.join(sandboxesDir(s), name);
  return {
    name,
    dir,
    vault: path.join(dir, 'vault'),
    log: path.join(dir, 'service.log'),
    pidFile: path.join(dir, 'service.pid'),
    port: await readPort(path.join(dir, 'port')),
  };
}

function label(t: Target): string {
  return t.name ? `knowledge-graph [${t.name}]` : 'knowledge-graph';
}

function urlOf(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** The main service's URL. */
export function mainUrl(s: KgSettings): string {
  return urlOf(s.servicePort);
}

async function exists(p: string): Promise<boolean> {
  return fs.stat(p).then(
    () => true,
    () => false,
  );
}

async function healthy(port: number): Promise<boolean> {
  try {
    const res = await fetch(`${urlOf(port)}/healthz`, { signal: AbortSignal.timeout(2000) });
    const body = (await res.json().catch(() => ({}))) as { status?: unknown };
    return res.ok && body.status === 'ok';
  } catch {
    return false;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function portInUse(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(true));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(false)));
  });
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise(resolve => execFile(cmd, args, { timeout: 3000 }, (err, stdout) => resolve(err ? '' : stdout)));
}

/** The processes listening on the port, as far as lsof shows them. */
async function listeners(port: number): Promise<number[]> {
  return (await run('lsof', ['-nP', '-tiTCP:' + port, '-sTCP:LISTEN'])).split('\n').filter(Boolean).map(Number);
}

async function commandOf(pid: number): Promise<string> {
  return run('ps', ['-o', 'command=', '-p', String(pid)]);
}

/** The pid of a knowledge-graph service listening on the port, found without a pid file. */
async function listenerPid(port: number): Promise<number | null> {
  for (const pid of await listeners(port)) if ((await commandOf(pid)).includes('dist/index.js')) return pid;
  return null;
}

/**
 * The pid in the pid file, when that process is this service. The file can
 * outlive its process: the pid may be another program's by now, with a
 * service kg didn't start (one in a container) answering on the port, and
 * stopping must never reach that program. Without lsof, or when it can't see
 * who listens, the process must at least be running the script kg started.
 */
async function filedPid(t: Target, port: number): Promise<number | null> {
  const [pid, entry = 'dist/index.js'] = (await fs.readFile(t.pidFile, 'utf8').catch(() => '')).split('\n').filter(Boolean);
  if (!(Number(pid) > 0) || !alive(Number(pid))) return null;
  const listening = await listeners(port);
  const ours = listening.length ? listening.includes(Number(pid)) : (await commandOf(Number(pid))).includes(entry);
  return ours ? Number(pid) : null;
}

/** The service's pid when it is running (null: running but its pid is unknown), or undefined when it isn't. */
async function runningPid(t: Target): Promise<number | null | undefined> {
  if (t.port === null) return undefined;
  const filed = await readPort(t.pidFile);
  if (filed !== null && !alive(filed)) await fs.rm(t.pidFile, { force: true });
  if (!(await healthy(t.port))) return undefined;
  return (await filedPid(t, t.port)) ?? listenerPid(t.port);
}

function pidText(pid: number | null): string {
  return pid === null ? 'pid unknown' : `pid ${pid}`;
}

async function stamp(t: Target, what: string): Promise<void> {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  await fs.appendFile(t.log, `---- ${time} kg service ${what}\n`);
}

/**
 * Ports of deleted sandboxes, by the name that had each. A repository can
 * still be wired to one (`KG_SANDBOX=<name> kg wire`), and another sandbox
 * answering there would take its captures into the wrong vault. So a port
 * only ever goes back to a sandbox of the same name.
 */
const retiredFile = (s: KgSettings) => path.join(sandboxesDir(s), 'retired-ports.json');

async function retiredPorts(s: KgSettings): Promise<Record<string, string>> {
  let text: string;
  try {
    text = await fs.readFile(retiredFile(s), 'utf8');
  } catch {
    return {};
  }
  try {
    return JSON.parse(text) as Record<string, string>;
  } catch {
    throw new KgError(`${retiredFile(s)} isn't valid JSON; fix it first.`);
  }
}

/** Creates a sandbox: its vault, and the first free port in the range, kept in its folder. */
async function createSandbox(s: KgSettings, t: Target, say: (line: string) => void): Promise<boolean> {
  if (!(await exists(s.vaultPath))) {
    say(`${label(t)}: ${s.vaultPath} isn't here; not creating a sandbox.`);
    return false;
  }
  const taken = new Set<number>([s.servicePort]);
  for (const other of await sandboxNames(s)) {
    const p = await readPort(path.join(sandboxesDir(s), other, 'port'));
    if (p !== null) taken.add(p);
  }
  const retired = await retiredPorts(s);
  for (const [port, name] of Object.entries(retired)) if (name !== t.name) taken.add(Number(port));
  const { base, count } = s.sandboxPorts;
  for (let port = base; port < base + count; port++) {
    if (taken.has(port) || (await portInUse(port))) continue;
    await fs.mkdir(t.vault, { recursive: true });
    await fs.writeFile(path.join(t.dir, 'port'), `${port}\n`);
    t.port = port;
    say(`${label(t)}: created ${t.dir}, port ${port}.`);
    return true;
  }
  const kept = Object.keys(retired).length;
  say(`${label(t)}: no free port in ${base}-${base + count - 1}${kept ? ` (${kept} kept for deleted sandboxes, in ${retiredFile(s)})` : ''}.`);
  return false;
}

/** The environment the service runs with: kg's settings, and no cloud model settings. */
function serviceEnv(s: KgSettings, t: Target, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.OLLAMA_API_KEY;
  delete env.OLLAMA_EMBED_URL;
  delete env.OLLAMA_EMBED_API_KEY;
  return {
    ...env,
    VAULT_PATH: t.vault,
    PORT: String(t.port),
    HOST: '127.0.0.1',
    OLLAMA_URL: s.ollamaUrl,
    OLLAMA_MODEL: s.serviceModel,
    OLLAMA_EMBED_MODEL: s.embedModel,
    RESEARCHER_ENABLED: env.RESEARCHER_ENABLED ?? 'false',
  };
}

async function start(s: KgSettings, t: Target, deps: ServiceDeps, io: KgIo, say: (line: string) => void): Promise<boolean> {
  if (t.name !== null && !(await exists(t.vault))) {
    if (!(await createSandbox(s, t, say))) return false;
  }
  const port = t.port;
  if (port === null) {
    say(`${label(t)}: has no port; delete ${t.dir} and start it again.`);
    return false;
  }
  const pid = await runningPid(t);
  if (pid !== undefined) {
    say(`${label(t)}: already running (${pidText(pid)}) on ${urlOf(port)}.`);
    return true;
  }
  // Never start against a missing vault: the service would make one there.
  if (!(await exists(t.vault))) {
    say(`${label(t)}: ${t.vault} isn't here; not starting. (Make the folder to start a new vault.)`);
    return false;
  }
  if (await portInUse(port)) {
    say(`${label(t)}: something else is using port ${port}; not starting.`);
    return false;
  }
  const entry = deps.serviceEntry ?? path.join(REPO_DIR, 'dist', 'index.js');
  if (!(await exists(entry))) {
    say(`${label(t)}: ${entry} isn't built; run npm run build in ${REPO_DIR}.`);
    return false;
  }

  // The vault can be somewhere else (KG_VAULT), so the log's folder may not be there yet.
  await fs.mkdir(t.dir, { recursive: true });
  await stamp(t, 'start');
  const fd = openSync(t.log, 'a');
  let exited = false;
  try {
    const child = spawn(process.execPath, [entry], {
      cwd: REPO_DIR,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: serviceEnv(s, t, deps.env ?? io.env),
    });
    child.on('exit', () => (exited = true));
    child.unref();
    await fs.writeFile(t.pidFile, `${child.pid}\n${entry}\n`);
    const deadline = Date.now() + (deps.startTimeoutMs ?? 15_000);
    while (Date.now() < deadline && !exited) {
      if (await healthy(port)) {
        say(`${label(t)}: started (pid ${child.pid}) on ${urlOf(port)}, logging to ${t.log}.`);
        return true;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  } finally {
    closeSync(fd);
  }
  say(`${label(t)}: didn't start${exited ? '' : ` within ${Math.round((deps.startTimeoutMs ?? 15_000) / 1000)} s`}; see ${t.log}.`);
  return false;
}

async function stop(t: Target, say: (line: string) => void): Promise<boolean> {
  const pid = await runningPid(t);
  if (pid === undefined) {
    say(`${label(t)}: not running.`);
    return true;
  }
  if (pid === null) {
    say(`${label(t)}: running on ${urlOf(t.port!)}, but not as a process kg can find; stop it where it was started.`);
    return false;
  }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50; i++) {
    if (!alive(pid)) {
      await fs.rm(t.pidFile, { force: true });
      await stamp(t, 'stop');
      say(`${label(t)}: stopped (pid ${pid}).`);
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  say(`${label(t)}: pid ${pid} didn't stop within 10 s.`);
  return false;
}

async function status(t: Target, say: (line: string) => void): Promise<boolean> {
  const pid = await runningPid(t);
  say(pid === undefined ? `${label(t)}: not running.` : `${label(t)}: running (${pidText(pid)}) on ${urlOf(t.port!)}.`);
  return true;
}

/** Sandboxes that have a port (so have been started at least once), by name. */
async function sandboxNames(s: KgSettings): Promise<string[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(sandboxesDir(s));
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const e of entries.sort()) {
    if (SANDBOX_NAME.test(e) && (await exists(path.join(sandboxesDir(s), e, 'port')))) names.push(e);
  }
  return names;
}

/** Where a sandbox of this name keeps its vault, whether or not it exists; null when it can't be a sandbox's name. */
export function sandboxVault(s: KgSettings, name: string): string | null {
  return SANDBOX_NAME.test(name) ? path.join(sandboxesDir(s), name, 'vault') : null;
}

/** The URL of a sandbox's service; a KgError when it has never been started. */
export async function sandboxUrl(s: KgSettings, name: string): Promise<string> {
  const t = await target(s, name);
  if (t.port === null) throw new KgError(`no sandbox ${name} (kg service start ${name} creates it).`);
  return urlOf(t.port);
}

/**
 * Starts a sandbox's service if it isn't running (creating the sandbox if
 * need be) and returns its URL. Progress goes to `say`.
 */
export async function ensureSandbox(
  s: KgSettings,
  name: string,
  io: KgIo,
  say: (line: string) => void,
  deps: ServiceDeps = {},
): Promise<string> {
  const t = await target(s, name);
  if (!(await start(s, t, deps, io, say))) throw new KgError(`sandbox ${name} won't start.`);
  return urlOf(t.port!);
}

/** Whether the main service is running. */
export async function mainRunning(s: KgSettings): Promise<boolean> {
  return (await runningPid(await target(s, null))) !== undefined;
}

/** A service a repository can be wired to: the main one (sandbox null) or a sandbox's. */
export interface ServiceRef {
  sandbox: string | null;
  url: string;
  vault: string;
}

/** Where a service is; a KgError for a sandbox that has never been started. */
export async function serviceRef(s: KgSettings, sandbox: string | null): Promise<ServiceRef> {
  const { vault } = await target(s, sandbox);
  return { sandbox, url: sandbox ? await sandboxUrl(s, sandbox) : mainUrl(s), vault };
}

/** The command that starts a service, for messages. */
export function startCommand(ref: ServiceRef): string {
  return `kg service start${ref.sandbox ? ` ${ref.sandbox}` : ''}`;
}

/** Whether a service answers its health check. */
export function serviceRunning(ref: ServiceRef): Promise<boolean> {
  return healthy(Number(new URL(ref.url).port));
}

export async function serviceCommand(
  args: string[],
  io: KgIo,
  settings: () => Promise<KgSettings>,
  deps: ServiceDeps = {},
): Promise<number> {
  const say = (line: string) => io.out(`${line}\n`);
  const yes = args.includes('-y');
  const [action, name, ...rest] = args.filter(a => a !== '-y');
  if (!action || rest.length > 0 || (yes && action !== 'rm')) {
    io.err(SERVICE_USAGE);
    return 2;
  }
  try {
    const s = await settings();
    const one = async () => target(s, name ?? null);
    const all = async () => [await target(s, null), ...(await Promise.all((await sandboxNames(s)).map(n => target(s, n))))];
    const each = async (targets: Target[], fn: (t: Target) => Promise<boolean>) => {
      let ok = true;
      for (const t of targets) ok = (await fn(t)) && ok;
      return ok ? 0 : 1;
    };
    switch (action) {
      case 'start':
        return (await start(s, await one(), deps, io, say)) ? 0 : 1;
      case 'stop':
        return each(name ? [await one()] : await all(), t => stop(t, say));
      case 'status':
        return each(name ? [await one()] : await all(), t => status(t, say));
      case 'url':
        say(name ? await sandboxUrl(s, name) : mainUrl(s));
        return 0;
      case 'rm': {
        if (!name) break;
        const t = await one();
        if (t.port === null && !(await exists(t.dir))) throw new KgError(`no sandbox ${name}.`);
        if (!(await confirmed(io, yes, `Delete sandbox ${name} (${t.dir}), its vault included? [y/N] `))) {
          io.err(`kg service: nothing deleted.\n`);
          return 1;
        }
        if (!(await stop(t, say))) return 1;
        if (t.port !== null) {
          await fs.writeFile(retiredFile(s), JSON.stringify({ ...(await retiredPorts(s)), [t.port]: name }, null, 2) + '\n');
        }
        await fs.rm(t.dir, { recursive: true, force: true });
        say(`${label(t)}: deleted ${t.dir}.`);
        return 0;
      }
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`kg service: ${err.message}\n`);
      return 2;
    }
    if (err instanceof KgError) {
      io.err(`kg service: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
  io.err(SERVICE_USAGE);
  return 2;
}
