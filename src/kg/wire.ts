/**
 * `kg wire` and `kg unwire`: wire knowledge-graph into an existing
 * repository, or remove it again, with nothing reaching its git.
 *
 * What it adds comes from examples/ (the same files demo/wire.mjs uses), with
 * this repository's path, the vault and the service's URL filled in. It
 * keeps a record of what it added in the repository's git folder, where git
 * status never sees it, so unwire removes exactly that, and gives a file back
 * as it was when nothing else changed it.
 */
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { CAPTURE_PATH } from '../hook/payload';
import { KgIo, confirmed } from './io';
import { shellQuote } from './local-session';
import { CommitHookPlan, applyCommitHook, commitHookBlock, planCommitHook, removeCommitHook } from './commit-hook';
import { ServiceRef, serviceRef, serviceRunning, startCommand } from './service';
import { KgError, KgSettings, REPO_DIR } from './settings';

export const WIRE_USAGE = `Usage: kg wire [<repo>] [-y]
       kg wire --status [<repo>]

Wires knowledge-graph into an existing git repository (the one you're in, by
default) without anything reaching its git: the capture hooks, recall, /remember.
With KG_SANDBOX=<name> it is wired to that sandbox instead of the main service,
and stays so when kg wire runs again without it; to go back to the main service,
kg unwire first.

  .claude/settings.local.json   the Stop hook, recall permissions, the MCP switch
                                and KG_SERVICE_URL, merged into what is there
  .claude/skills/recall, remember
  .mcp.json                     only if the repository has none; else a local-scope
                                MCP entry (claude mcp add --scope local)
  .git/info/exclude             a marked block hiding the files above from git
  .git/hooks/post-commit        a marked block that captures each commit in the
                                background, on top of a hook that is there

It checks first, then asks (unless -y), and writes nothing if a check fails:
the files aren't committed, the skill names aren't taken, settings.local.json
is valid JSON, and the service is running. If git status changes, it undoes
itself. Running it again changes nothing. kg unwire removes it.
`;

export const UNWIRE_USAGE = `Usage: kg unwire [<repo>] [-y]

Removes what kg wire added to the repository (the one you're in, by default),
and only that: never the repository's own .mcp.json or settings. Asks first,
unless -y.
`;

/** The local-scope MCP entry, for a repository that has its own .mcp.json (claude mcp ... --scope local). */
export interface LocalMcp {
  has(repo: string): Promise<boolean>;
  add(repo: string, serviceUrl: string): Promise<void>;
  remove(repo: string): Promise<void>;
}

export interface WireDeps {
  localMcp?: LocalMcp;
  /** Whether the service at `url` is running. */
  serviceRunning?: (url: string) => Promise<boolean>;
}

const SKILLS = ['recall', 'remember'] as const;
const BEGIN = '# >>> knowledge-graph (local only)';
const END = '# <<< knowledge-graph';
const PLACEHOLDER = '/ABSOLUTE/PATH/TO/knowledge-graph';
const SETTINGS = '.claude/settings.local.json';
const EXAMPLES = path.join(REPO_DIR, 'examples');
const SERVER_JS = path.join(REPO_DIR, 'dist', 'mcp', 'server.js');

function run(cmd: string, args: string[], cwd: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise(resolve =>
    execFile(cmd, args, { cwd, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
      resolve({ ok: !err, stdout: String(stdout) }),
    ),
  );
}

/** The local-scope MCP entry through the claude CLI. */
export const claudeLocalMcp: LocalMcp = {
  has: async repo => (await run('claude', ['mcp', 'get', 'knowledge-graph'], repo)).stdout.includes('Scope: Local'),
  add: async (repo, serviceUrl) => {
    const r = await run(
      'claude',
      ['mcp', 'add', '--scope', 'local', '--env', `KG_SERVICE_URL=${serviceUrl}`, '--transport', 'stdio', 'knowledge-graph', '--', 'node', SERVER_JS],
      repo,
    );
    if (!r.ok) throw new KgError('claude mcp add failed.');
  },
  remove: async repo => {
    const r = await run('claude', ['mcp', 'remove', 'knowledge-graph', '--scope', 'local'], repo);
    if (!r.ok) throw new KgError('claude mcp remove failed.');
  },
};

/** A word the shell takes as it is, quoted only when it has to be. */
function word(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : shellQuote(s);
}

interface HookEntry {
  hooks?: { command?: string }[];
  [key: string]: unknown;
}

/** What wire adds, filled in for this service and vault. */
interface Ours {
  service: ServiceRef;
  serviceUrl: string;
  skills: Record<(typeof SKILLS)[number], string>;
  mcpJson: string;
  permissions: string[];
  servers: string[];
  stopEntry: HookEntry;
  commitBlock: string;
}

async function ours(service: ServiceRef): Promise<Ours> {
  const serviceUrl = service.url;
  const read = (p: string) => fs.readFile(path.join(EXAMPLES, p), 'utf8');
  const mcp = JSON.parse(await read('mcp.json'));
  const server = mcp.mcpServers['knowledge-graph'];
  server.args = server.args.map((a: string) => a.replace(PLACEHOLDER, REPO_DIR));
  server.env.KG_SERVICE_URL = serviceUrl;
  const example = JSON.parse(await read('claude-settings.json'));
  const [stopEntry] = example.hooks.Stop as HookEntry[];
  stopEntry.hooks = [
    {
      ...stopEntry.hooks![0],
      command:
        `KG_URL=${word(`${serviceUrl}${CAPTURE_PATH}`)} KG_VAULT_PATH=${word(service.vault)} ` +
        `node ${word(path.join(REPO_DIR, 'dist', 'hook', 'stop.js'))}`,
    },
  ];
  const skills = {} as Ours['skills'];
  for (const k of SKILLS) skills[k] = (await read(path.join('skills', k, 'SKILL.md'))).replaceAll(PLACEHOLDER, REPO_DIR);
  return {
    service,
    serviceUrl,
    skills,
    mcpJson: JSON.stringify(mcp, null, 2) + '\n',
    permissions: example.permissions.allow,
    servers: example.enabledMcpjsonServers,
    stopEntry,
    commitBlock: commitHookBlock(serviceUrl, service.vault),
  };
}

/** The repository's top folder and the git files wire writes. */
interface Repo {
  root: string;
  excludeFile: string;
  recordFile: string;
}

async function repoAt(root: string): Promise<Repo> {
  const gitPath = async (p: string) => path.resolve(root, (await run('git', ['rev-parse', '--git-path', p], root)).stdout.trim());
  return { root, excludeFile: await gitPath('info/exclude'), recordFile: await gitPath('knowledge-graph-wire.json') };
}

/** The top of the working tree `dir` is in, and of its repository's main checkout (the same, but for a linked worktree). */
async function checkouts(dir: string): Promise<{ root: string; main: string } | null> {
  const top = await run('git', ['rev-parse', '--show-toplevel'], dir);
  if (!top.ok) return null;
  const root = top.stdout.trim();
  const dirs = await run('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], root);
  const [gitDir, commonDir] = dirs.stdout.trim().split('\n');
  return { root, main: gitDir === commonDir ? root : path.dirname(commonDir) };
}

/** A repository, and the service it is wired to; null when it isn't wired. */
export interface Wiring {
  /** The repository's main checkout. */
  root: string;
  service: ServiceRef | null;
  /** When what is wired there last changed; a session that started before doesn't have it. */
  wiredAt: Date | null;
}

/**
 * How the repository a folder is in is wired, for the commands that use the
 * wiring rather than change it. Any folder in it will do, a linked worktree's
 * included: its commits and hooks are the repository's.
 */
export async function wiringOf(dir: string, s: KgSettings): Promise<Wiring> {
  const found = await checkouts(dir);
  if (!found) throw new KgError(`${dir} is not in a git repository.`);
  const repo = await repoAt(found.main);
  const record = await readRecord(repo);
  if (!record) return { root: repo.root, service: null, wiredAt: null };
  return { root: repo.root, service: await wiredService(record, s), wiredAt: (await fs.stat(repo.recordFile)).mtime };
}

/** The capture hooks of a wired repository: whether the Stop hook is there, and what kg wire would do to the commit hook. */
export async function captureHooks(root: string, service: ServiceRef): Promise<{ stop: boolean; commits: CommitHookPlan }> {
  return hooksOf(root, await ours(service));
}

async function hooksOf(root: string, o: Ours): Promise<{ stop: boolean; commits: CommitHookPlan }> {
  let s: Settings = {};
  try {
    s = parseSettings(await readText(path.join(root, SETTINGS)));
  } catch {
    // Not JSON: no hook in it runs.
  }
  return { stop: (s.hooks?.Stop ?? []).some(isStop(o)), commits: await planCommitHook(root, o.commitBlock) };
}

async function resolveRepo(arg: string | undefined, cwd: string): Promise<Repo> {
  const dir = path.resolve(cwd, arg ?? '.');
  const found = await checkouts(dir);
  if (!found) throw new KgError(arg ? `${dir} isn't in a git repository.` : 'not in a git repository; give one.');
  const { root, main } = found;
  if (arg && (await fs.realpath(dir)) !== (await fs.realpath(root))) throw new KgError(`${dir} isn't the top of a git repository.`);
  // A linked worktree shares the hooks and excludes of the repository's main checkout, and its
  // sessions read that checkout's .claude/, so that is the one to wire.
  if (main !== root) throw new KgError(`${root} is a linked worktree; wire its main checkout (${main}), which covers it.`);
  return repoAt(root);
}

/** What wire did to a repository, kept in its git folder. */
interface WireRecord {
  /** The service it is wired to; absent in a record from before sandboxes could be, which means the main one. */
  service?: ServiceRef;
  /** settings.local.json before the first wire (null: there was none), and as wire left it. */
  settingsBefore: string | null;
  settingsAfter: string;
  /** .git/info/exclude before the first wire. */
  excludeBefore: string;
  mcp: 'file' | 'local';
  added: { permissions: string[]; servers: string[]; stop: boolean; env: boolean };
}

async function readText(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

async function readRecord(repo: Repo): Promise<WireRecord | null> {
  const text = await readText(repo.recordFile);
  try {
    return text ? (JSON.parse(text) as WireRecord) : null;
  } catch {
    return null;
  }
}

/** The service a wired repository's files name: the recorded one, else the main one. */
async function wiredService(record: WireRecord | null, s: KgSettings): Promise<ServiceRef> {
  return record?.service ?? serviceRef(s, null);
}

/** For messages: "sandbox x (http://...)" or "the main service (http://...)". */
export const named = (r: ServiceRef) => `${r.sandbox ? `sandbox ${r.sandbox}` : 'the main service'} (${r.url})`;

const snapshot = async (repo: Repo) =>
  (await run('git', ['status', '--porcelain', '--untracked-files=all'], repo.root)).stdout;

async function tracked(repo: Repo, p: string): Promise<boolean> {
  return (await run('git', ['ls-files', p], repo.root)).stdout.trim() !== '';
}

async function ourSkill(repo: Repo, o: Ours, skill: (typeof SKILLS)[number]): Promise<boolean> {
  const dir = path.join(repo.root, '.claude', 'skills', skill);
  const entries = await fs.readdir(dir).catch(() => null);
  return (
    entries !== null &&
    entries.length === 1 &&
    entries[0] === 'SKILL.md' &&
    (await readText(path.join(dir, 'SKILL.md'))) === o.skills[skill]
  );
}

async function exists(p: string): Promise<boolean> {
  return fs.lstat(p).then(
    () => true,
    () => false,
  );
}

type Settings = Record<string, any>;

function parseSettings(text: string | null): Settings {
  if (text === null) return {};
  let s: unknown;
  try {
    s = JSON.parse(text);
  } catch {
    s = null;
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new KgError(`${SETTINGS} isn't valid JSON; fix it first.`);
  return s as Settings;
}

const isStop = (o: Ours) => (e: HookEntry) => isDeepStrictEqual(e, o.stopEntry);

/** Merges ours into the settings; returns them and what was added. */
function merge(s: Settings, o: Ours): { settings: Settings; added: WireRecord['added'] } {
  const allow: string[] = s.permissions?.allow ?? [];
  const servers: string[] = s.enabledMcpjsonServers ?? [];
  const added = {
    permissions: o.permissions.filter(p => !allow.includes(p)),
    servers: o.servers.filter(x => !servers.includes(x)),
    stop: !(s.hooks?.Stop ?? []).some(isStop(o)),
    env: s.env?.KG_SERVICE_URL !== o.serviceUrl,
  };
  const out: Settings = { ...s, permissions: { ...s.permissions, allow: [...allow, ...added.permissions] } };
  out.enabledMcpjsonServers = [...servers, ...added.servers];
  if (added.stop) out.hooks = { ...s.hooks, Stop: [...(s.hooks?.Stop ?? []), o.stopEntry] };
  out.env = { ...s.env, KG_SERVICE_URL: o.serviceUrl };
  return { settings: out, added };
}

/** Removes what wire added (all of ours, when there is no record) and the containers left empty. */
function unmerge(s: Settings, o: Ours, added: WireRecord['added'] | null): Settings {
  const out: Settings = JSON.parse(JSON.stringify(s));
  const perms = added?.permissions ?? o.permissions;
  const servers = added?.servers ?? o.servers;
  if (Array.isArray(out.permissions?.allow)) out.permissions.allow = out.permissions.allow.filter((p: string) => !perms.includes(p));
  if (Array.isArray(out.enabledMcpjsonServers)) out.enabledMcpjsonServers = out.enabledMcpjsonServers.filter((x: string) => !servers.includes(x));
  if ((added?.stop ?? true) && Array.isArray(out.hooks?.Stop)) out.hooks.Stop = out.hooks.Stop.filter((e: HookEntry) => !isStop(o)(e));
  if ((added?.env ?? true) && out.env?.KG_SERVICE_URL === o.serviceUrl) delete out.env.KG_SERVICE_URL;
  const empty = (v: unknown) =>
    Array.isArray(v) ? v.length === 0 : !!v && typeof v === 'object' && Object.keys(v as object).length === 0;
  for (const parent of [out.permissions, out.hooks, out]) {
    for (const k of ['allow', 'Stop', 'permissions', 'enabledMcpjsonServers', 'hooks', 'env']) {
      if (parent && empty(parent[k])) delete parent[k];
    }
  }
  return out;
}

const settingsText = (s: Settings) => JSON.stringify(s, null, 2) + '\n';

function withoutBlock(exclude: string): string {
  const lines = exclude.split('\n');
  const b = lines.indexOf(BEGIN);
  const e = lines.indexOf(END, b);
  if (b < 0 || e < 0) return exclude;
  lines.splice(b, e - b + 1);
  return lines.join('\n');
}

/** Removes what wire added. `say` reports each step. */
async function unwireRepo(repo: Repo, o: Ours, mcp: LocalMcp, say: (line: string) => void): Promise<void> {
  const record = await readRecord(repo);
  for (const skill of SKILLS) {
    const dir = path.join(repo.root, '.claude', 'skills', skill);
    if (await ourSkill(repo, o, skill)) {
      await fs.rm(dir, { recursive: true });
      say(`removed .claude/skills/${skill}`);
    } else if (await exists(dir)) say(`left .claude/skills/${skill}: it differs from ours`);
  }
  if (await removeCommitHook(repo.root)) say('removed the block from the post-commit hook');
  const mcpJson = path.join(repo.root, '.mcp.json');
  if ((await readText(mcpJson)) === o.mcpJson && !(await tracked(repo, '.mcp.json'))) {
    await fs.rm(mcpJson);
    say('removed .mcp.json');
  }
  if ((record ? record.mcp === 'local' : true) && (await mcp.has(repo.root))) {
    await mcp.remove(repo.root);
    say('removed the local-scope MCP entry');
  }

  const exclude = await readText(repo.excludeFile);
  if (exclude !== null && exclude.split('\n').includes(BEGIN)) {
    const restored = record && withoutBlock(exclude) === withoutBlock(record.excludeBefore) ? record.excludeBefore : withoutBlock(exclude);
    await fs.writeFile(repo.excludeFile, restored);
    say('removed the block from .git/info/exclude');
  }

  const settingsFile = path.join(repo.root, SETTINGS);
  const current = await readText(settingsFile);
  if (current !== null) {
    let next: string | null;
    if (record && current === record.settingsAfter) next = record.settingsBefore;
    else {
      const left = unmerge(parseSettings(current), o, record?.added ?? null);
      next = Object.keys(left).length === 0 && (record ? record.settingsBefore === null : true) ? null : settingsText(left);
    }
    if (next === null) {
      await fs.rm(settingsFile);
      say(`removed ${SETTINGS} (nothing of yours was in it)`);
    } else if (next !== current) {
      await fs.writeFile(settingsFile, next);
      say(`removed our entries from ${SETTINGS}; yours are kept`);
    }
  }
  for (const dir of [path.join(repo.root, '.claude', 'skills'), path.join(repo.root, '.claude')]) {
    await fs.rmdir(dir).catch(() => {});
  }
  await fs.rm(repo.recordFile, { force: true });
}

function parseArgs(args: string[]): { yes: boolean; status: boolean; repo?: string } | null {
  const out = { yes: false, status: false, repo: undefined as string | undefined };
  for (const a of args) {
    if (a === '-y') out.yes = true;
    else if (a === '--status') out.status = true;
    else if (a.startsWith('-') || out.repo !== undefined) return null;
    else out.repo = a;
  }
  return out;
}

async function status(repo: Repo, o: Ours, mcp: LocalMcp, io: KgIo): Promise<number> {
  const say = (line: string) => io.out(`  ${line}\n`);
  io.out(`${repo.root}:\n`);
  if (await readRecord(repo)) say(`service: ${named(o.service)}`);
  for (const skill of SKILLS) {
    const there = await exists(path.join(repo.root, '.claude', 'skills', skill));
    say(`skill ${skill}: ${(await ourSkill(repo, o, skill)) ? 'ours' : there ? 'present, not ours' : 'missing'}`);
  }
  if ((await readText(path.join(repo.root, '.mcp.json'))) === o.mcpJson) say('MCP: .mcp.json (ours)');
  else if (await mcp.has(repo.root)) say('MCP: local scope');
  else say('MCP: not wired');
  const { stop, commits: plan } = await hooksOf(repo.root, o);
  say(`Stop hook: ${stop ? `in ${path.basename(SETTINGS)}` : 'missing'}`);
  say(`post-commit hook: ${{ current: 'ours', update: 'ours, out of date (run kg wire)', skip: `not wired (${plan.kind === 'skip' ? plan.why : ''})`, create: 'missing', add: 'missing' }[plan.kind]}`);
  say(`exclude block: ${((await readText(repo.excludeFile)) ?? '').split('\n').includes(BEGIN) ? 'present' : 'missing'}`);
  return 0;
}

function describeCommitHook(plan: CommitHookPlan): string {
  switch (plan.kind) {
    case 'skip':
      return `no post-commit hook: ${plan.why}. Commits aren't captured; Claude's turns are`;
    case 'add':
      return '.git/hooks/post-commit: a block on top of the hook there, capturing each commit';
    default:
      return '.git/hooks/post-commit: captures each commit';
  }
}

async function replaceLocalMcp(mcp: LocalMcp, repo: Repo, serviceUrl: string): Promise<void> {
  if (await mcp.has(repo.root)) await mcp.remove(repo.root);
  await mcp.add(repo.root, serviceUrl);
}

export async function wireCommand(args: string[], io: KgIo, settings: () => Promise<KgSettings>, deps: WireDeps = {}): Promise<number> {
  const a = parseArgs(args);
  if (!a || (a.status && a.yes)) {
    io.err(WIRE_USAGE);
    return 2;
  }
  const s = await settings();
  const mcp = deps.localMcp ?? claudeLocalMcp;
  const repo = await resolveRepo(a.repo, io.cwd);
  const previous = await readRecord(repo);
  const wired = await wiredService(previous, s);
  if (a.status) return status(repo, await ours(wired), mcp, io);

  // A repository wired to a sandbox stays with it: leaving KG_SANDBOX out must not send its notes to the main vault.
  const o = await ours(await serviceRef(s, io.env.KG_SANDBOX || wired.sandbox));
  /** What an earlier wire to another service (or another address) left, to take out first. */
  const old = previous && !isDeepStrictEqual(wired, o.service) ? await ours(wired) : null;

  // 1. Checks. Nothing is written until they all pass.
  const running = deps.serviceRunning ?? (() => serviceRunning(o.service));
  if (!(await running(o.serviceUrl))) {
    throw new KgError(`the knowledge-graph service isn't running at ${o.serviceUrl} (${startCommand(o.service)}).`);
  }
  for (const f of [SETTINGS, '.claude/skills/recall', '.claude/skills/remember']) {
    if (await tracked(repo, f)) throw new KgError(`${f} is committed in the repository; not touching it.`);
  }
  for (const skill of SKILLS) {
    if ((await exists(path.join(repo.root, '.claude', 'skills', skill))) && !(await ourSkill(repo, o, skill))) {
      throw new KgError(`.claude/skills/${skill} exists and isn't ours; the name is taken.`);
    }
  }
  const settingsFile = path.join(repo.root, SETTINGS);
  const settingsNow = await readText(settingsFile);
  const base = old ? unmerge(parseSettings(settingsNow), old, previous!.added) : parseSettings(settingsNow);
  const merged = merge(base, o);
  const mcpJson = await readText(path.join(repo.root, '.mcp.json'));
  const mcpMode: WireRecord['mcp'] = mcpJson === null || mcpJson === o.mcpJson || mcpJson === old?.mcpJson ? 'file' : 'local';
  const commitHook = await planCommitHook(repo.root, o.commitBlock);

  io.out(`Wire knowledge-graph into ${repo.root}, to ${named(o.service)}${old ? ` instead of ${named(old.service)}` : ''}:\n`);
  io.out(`  ${SETTINGS}: merge in the Stop hook, recall permissions, MCP switch, KG_SERVICE_URL\n`);
  io.out('  .claude/skills/recall and remember\n');
  io.out(
    mcpMode === 'file'
      ? '  .mcp.json (the repository has none)\n'
      : '  the MCP server in local scope (the repository has its own .mcp.json, left alone)\n',
  );
  io.out('  .git/info/exclude: a block hiding these from git\n');
  io.out(`  ${describeCommitHook(commitHook)}\n`);
  if (!(await confirmed(io, a.yes))) {
    io.err('kg wire: nothing changed.\n');
    return 1;
  }

  // 2. The record first, so whatever happens next can be undone.
  const exclude = (await readText(repo.excludeFile)) ?? '';
  const settingsAfter = settingsText(merged.settings);
  const union = (x: string[], y: string[]) => [...x, ...y.filter(v => !x.includes(v))];
  const record: WireRecord = {
    service: o.service,
    settingsBefore: previous ? previous.settingsBefore : settingsNow,
    settingsAfter,
    excludeBefore: previous ? previous.excludeBefore : exclude,
    mcp: mcpMode,
    added: previous && !old
      ? {
          permissions: union(previous.added.permissions, merged.added.permissions),
          servers: union(previous.added.servers, merged.added.servers),
          stop: previous.added.stop || merged.added.stop,
          env: previous.added.env || merged.added.env,
        }
      : merged.added,
  };
  const before = await snapshot(repo);
  // Wired before: a failure puts it back as it was. Else it takes out everything.
  const files = [repo.recordFile, repo.excludeFile, settingsFile, path.join(repo.root, '.mcp.json')];
  const texts = await Promise.all(files.map(readText));
  // Left alone when nothing changes: its time tells kg check which sessions started before the wiring.
  const recordText = JSON.stringify(record, null, 2) + '\n';
  if (texts[0] !== recordText) await fs.writeFile(repo.recordFile, recordText);
  const undo = async (why: string) => {
    io.err(`kg wire: ${why}; undoing.\n`);
    if (!previous) await unwireRepo(repo, o, mcp, () => {});
    else {
      for (const [i, file] of files.entries()) {
        if (texts[i] === null) await fs.rm(file, { force: true });
        else await fs.writeFile(file, texts[i]!);
      }
      if (old && mcpMode === 'local') await replaceLocalMcp(mcp, repo, old.serviceUrl);
    }
    return 1;
  };

  try {
    // 3. Hide the files from git before they exist.
    if (!exclude.split('\n').includes(BEGIN)) {
      const ignored = (await run('git', ['check-ignore', '-q', SETTINGS], repo.root)).ok;
      const block = [
        BEGIN,
        ...(mcpMode === 'file' ? ['/.mcp.json'] : []),
        '/.claude/skills/recall/',
        '/.claude/skills/remember/',
        ...(ignored ? [] : [`/${SETTINGS}`]),
        END,
      ];
      await fs.mkdir(path.dirname(repo.excludeFile), { recursive: true });
      await fs.writeFile(repo.excludeFile, `${exclude}${exclude && !exclude.endsWith('\n') ? '\n' : ''}${block.join('\n')}\n`);
    }
    // 4. The MCP server.
    if (mcpMode === 'file') {
      if (mcpJson !== o.mcpJson) await fs.writeFile(path.join(repo.root, '.mcp.json'), o.mcpJson);
    } else if (old || !(await mcp.has(repo.root))) {
      await replaceLocalMcp(mcp, repo, o.serviceUrl);
    }
    // 5. The skills.
    for (const skill of SKILLS) {
      const file = path.join(repo.root, '.claude', 'skills', skill, 'SKILL.md');
      await fs.mkdir(path.dirname(file), { recursive: true });
      if ((await readText(file)) !== o.skills[skill]) await fs.writeFile(file, o.skills[skill]);
    }
    // 6. The settings.
    if (settingsNow !== settingsAfter) await fs.writeFile(settingsFile, settingsAfter);
  } catch (err) {
    return undo(`couldn't write the files (${err instanceof Error ? err.message : String(err)})`);
  }

  // 7. Nothing new for git.
  if ((await snapshot(repo)) !== before) return undo('git status changed, so something would be committed');

  // 8. The post-commit hook, last: git status never sees it, and nothing after it can fail.
  try {
    await applyCommitHook(commitHook);
  } catch (err) {
    return undo(`couldn't write the post-commit hook (${err instanceof Error ? err.message : String(err)})`);
  }

  io.out('Wired. git status is unchanged.\n\n');
  io.out('Next: start a new session there, or /exit one and resume it:\n');
  io.out(`  cd ${word(repo.root)} && claude\n`);
  io.out('  trust the folder and approve the knowledge-graph MCP server if asked\n');
  io.out('  /mcp shows knowledge-graph connected; /hooks lists Stop\n');
  return 0;
}

export async function unwireCommand(args: string[], io: KgIo, settings: () => Promise<KgSettings>, deps: WireDeps = {}): Promise<number> {
  const a = parseArgs(args);
  if (!a || a.status) {
    io.err(UNWIRE_USAGE);
    return 2;
  }
  const s = await settings();
  const repo = await resolveRepo(a.repo, io.cwd);
  const o = await ours(await wiredService(await readRecord(repo), s));
  io.out(`Unwire knowledge-graph from ${repo.root}?\n`);
  if (!(await confirmed(io, a.yes))) {
    io.err('kg unwire: nothing changed.\n');
    return 1;
  }
  const before = await snapshot(repo);
  await unwireRepo(repo, o, deps.localMcp ?? claudeLocalMcp, line => io.out(`  ${line}\n`));
  io.out(
    (await snapshot(repo)) === before
      ? 'Done. git status is unchanged.\n'
      : `Done, but git status changed: check git -C ${word(repo.root)} status.\n`,
  );
  io.out(`Restart the repository's sessions. Its notes stay in ${o.service.vault}.\n`);
  return 0;
}
