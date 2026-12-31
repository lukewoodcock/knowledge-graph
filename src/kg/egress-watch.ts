/**
 * Watches a `kg local` session for traffic that skips the egress proxy. The
 * proxy only sees programs that use it; this looks at the network connections
 * of every process in the session's tree, and logs each one that isn't to a
 * loopback address:
 *
 *   <time> watching pid <pid>
 *   <time> direct <process> (pid <pid>) -> <remote address>
 *   <time> udp <process> (pid <pid>) on <local address>, destination unknown
 *   <time> stopped
 *
 * The udp line is for a socket that isn't connected to one address: it can send
 * anywhere, and nothing shows where. One bound to loopback can't leave, so it
 * isn't logged.
 *
 * The first and last lines show that it ran, so a quiet log means nothing was
 * seen. When it can't look, it says so in the log and in what stop() returns:
 * a watcher that sees nothing because it is blind must not look like a quiet
 * session.
 *
 * It takes samples, so it misses a connection that opens and closes between two
 * of them, and a process that starts and leaves both its parent and its process
 * group between two of them. Name lookups are made by the system's resolver,
 * outside the session's processes, so they don't show.
 */
import { execFile } from 'child_process';
import { appendFileSync } from 'fs';
import { isLoopback } from '../env';
import { KgError } from './settings';

/** What the watcher asks the system; null when the tool isn't there, or failed. */
export interface WatchTools {
  /** "<pid> <parent pid> <process group>" lines for every process. */
  ps(): Promise<string | null>;
  /** The network sockets of these processes, as `lsof -F pcPn` prints them. */
  lsof(pids: number[]): Promise<string | null>;
}

export interface EgressWatchOptions {
  /** The process whose tree is watched, itself included. */
  root: number;
  /** A process whose connections aren't logged: the proxy's, when it lets requests through and logs them itself. */
  skip?: number;
  /** The port the proxy listens on, in the root process. lsof must show it every time, or it can't be trusted to show the rest. */
  listener?: number;
  logFile: string;
  intervalMs: number;
  tools?: WatchTools;
}

export interface EgressWatch {
  /** Takes a last look and stops; resolves with how many of each it logged, and whether it ever couldn't look. */
  stop(): Promise<{ direct: number; udp: number; blind: boolean }>;
}

/** A socket that traffic can leave through. */
export interface OpenSocket {
  pid: number;
  name: string;
  /** direct: connected to `address`. udp: not connected, and bound to `address` here. */
  kind: 'direct' | 'udp';
  /** "host:port", with an IPv6 host in brackets. */
  address: string;
}

const systemTools: WatchTools = {
  ps: () =>
    new Promise(resolve =>
      execFile('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid='], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
        resolve(err ? null : stdout),
      ),
    ),
  lsof: pids =>
    new Promise(resolve =>
      // -w: no warnings, so anything on stderr is a failure. Exit 1 without one means that it found
      // nothing for some process, such as one that has just ended.
      execFile('lsof', ['-w', '-nP', '-i', '-a', '-p', pids.join(','), '-F', 'pcPn'], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
        resolve(err && (err.code !== 1 || stderr.trim()) ? null : stdout),
      ),
    ),
};

/**
 * The session's processes: `root`, everything under it, and what has left the
 * tree since. A process whose parent ends is handed to init, so one that was
 * in `before` (the last sample's result) still counts while it lives, and so
 * does one whose process group was started by a process of the session. A pid
 * isn't used again while its group exists, nor, in practice, between samples.
 * Empty when ps doesn't list `root`, so it can't be right.
 */
export function sessionProcesses(ps: string, root: number, before: ReadonlySet<number> = new Set()): Set<number> {
  const all = ps
    .split('\n')
    .map(l => l.trim().split(/\s+/).map(Number))
    .filter(p => p.length === 3 && p.every(Number.isFinite))
    .map(([pid, parent, group]) => ({ pid, parent, group }));
  if (!all.some(p => p.pid === root)) return new Set();
  const found = new Set([root]);
  const belongs = (id: number) => found.has(id) || before.has(id);
  for (let size = 0; size !== found.size; ) {
    size = found.size;
    for (const p of all) if (belongs(p.pid) || found.has(p.parent) || belongs(p.group)) found.add(p.pid);
  }
  // A group outlives the process that started it: keep its number for the next sample.
  for (const p of all) if (belongs(p.group)) found.add(p.group);
  return found;
}

/**
 * The sockets in lsof's -F output that are connected, or are UDP and can send
 * without being. One field a line: p the pid, c the process, P the protocol of
 * the socket whose n ("local->remote", or "local") follows.
 */
export function socketsIn(lsof: string): OpenSocket[] {
  const found: OpenSocket[] = [];
  let pid = 0;
  let name = '';
  let protocol = '';
  for (const line of lsof.split('\n')) {
    const value = line.slice(1);
    if (line.startsWith('p')) pid = Number(value);
    else if (line.startsWith('c')) name = value;
    else if (line.startsWith('P')) protocol = value;
    else if (line.startsWith('n')) {
      const arrow = value.indexOf('->');
      if (arrow >= 0) found.push({ pid, name, kind: 'direct', address: value.slice(arrow + 2) });
      else if (protocol === 'UDP') found.push({ pid, name, kind: 'udp', address: value });
    }
  }
  return found;
}

/** Whether a "host:port" is on this machine's loopback, an IPv4 address written as IPv6 included. */
export function isLoopbackAddress(address: string): boolean {
  return isLoopback(`http://${address.replace(/^\[::ffff:([\d.]+)\]/, '$1')}`);
}

export async function startEgressWatch(o: EgressWatchOptions): Promise<EgressWatch> {
  const tools = o.tools ?? systemTools;
  const log = (what: string) => {
    try {
      appendFileSync(o.logFile, `${new Date().toISOString()} ${what}\n`);
    } catch {
      // As for the proxy's log: a log that can't be written mustn't stop the session.
    }
  };
  /** Sockets already logged, so a long-lived one is one line. */
  const seen = new Set<string>();
  const count = { direct: 0, udp: 0 };

  let session: ReadonlySet<number> = new Set([o.root]);

  /** Looks once; false when it couldn't, or when what it got can't be right. */
  const look = async (): Promise<boolean> => {
    const ps = await tools.ps();
    const now = ps === null ? new Set<number>() : sessionProcesses(ps, o.root, session);
    if (now.size === 0) return false;
    session = now;
    const lsof = await tools.lsof([...session]);
    if (lsof === null) return false;
    for (const c of socketsIn(lsof)) {
      const key = `${c.pid} ${c.kind} ${c.address}`;
      if (c.pid === o.skip || isLoopbackAddress(c.address) || seen.has(key)) continue;
      seen.add(key);
      count[c.kind]++;
      log(`${c.kind} ${c.name} (pid ${c.pid}) ${c.kind === 'direct' ? `-> ${c.address}` : `on ${c.address}, destination unknown`}`);
    }
    return o.listener === undefined || lsof.split('\n').includes(`n127.0.0.1:${o.listener}`);
  };

  log(`watching pid ${o.root}`);
  if (!(await look())) {
    log("not watching: ps or lsof couldn't be run, or don't show the session");
    throw new KgError('ps and lsof are needed to watch for traffic that skips the proxy.');
  }

  let blind = false;
  let everBlind = false;
  let stopped = false;
  let wake = () => {};
  const loop = (async () => {
    while (!stopped) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, o.intervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      // Also after stop(): the last look.
      const could = await look();
      if (could === blind) log(could ? 'looking again' : "couldn't look: ps or lsof failed");
      blind = !could;
      everBlind ||= blind;
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      wake();
      await loop;
      log('stopped');
      return { ...count, blind: everBlind };
    },
  };
}
