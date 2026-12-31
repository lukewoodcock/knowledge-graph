import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { ChildProcess, spawn } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isLoopbackAddress, sessionProcesses, socketsIn, startEgressWatch } from '../src/kg/egress-watch';

const LSOF = [
  'p501', 'cclaude', 'f12', 'PTCP', 'n127.0.0.1:52100->127.0.0.1:11434', 'f13', 'PTCP', 'n192.168.1.20:52101->203.0.113.7:443',
  'p502', 'cnode', 'f20', 'PTCP', 'n*:8080', 'f21', 'PTCP', 'n[::1]:52102->[::1]:5678', 'f22', 'PUDP', 'n[fe80::1]:52103->[2001:db8::7]:443', '',
].join('\n');

describe('what the watcher reads', () => {
  /** ps lines from [pid, parent, group]. */
  const ps = (...rows: number[][]) => rows.map(r => r.map(n => String(n).padStart(6)).join(' ')).join('\n');
  const members = (text: string, before?: number[]) => [...sessionProcesses(text, 100, new Set(before))].sort((a, b) => a - b);

  test("the session's processes: the root and everything under it, whatever order ps lists them in", () => {
    expect(members(ps([300, 200, 100], [200, 100, 100], [100, 1, 100], [400, 1, 400], [301, 300, 301], [401, 400, 400]))).toEqual([100, 200, 300, 301]);
  });

  test('a process that was seen in the session still counts once its parent is gone, with what it starts', () => {
    const later = ps([100, 1, 100], [300, 1, 300], [310, 300, 300], [400, 1, 400]);
    expect(members(later)).toEqual([100]);
    expect(members(later, [100, 200, 300])).toEqual([100, 300, 310]);
  });

  test("so does one only ever seen without its parent, in a process group the session started", () => {
    // 200 was the shell; it ran "tool &" and ended before the next sample, which finds the tool, 250, on its own.
    const orphan = ps([100, 1, 100], [250, 1, 200], [400, 1, 400]);
    const next = members(orphan, [100, 200]);
    expect(next).toEqual([100, 200, 250]);
    expect(members(orphan, next)).toContain(250);
  });

  test("the group kg itself was started in isn't the session's, unless kg leads it", () => {
    expect(members(ps([90, 1, 90], [95, 90, 90], [100, 90, 90], [200, 100, 90]))).toEqual([100, 200]);
  });

  test("is empty when ps doesn't list the root, since such an answer can't be right", () => {
    expect(members('')).toEqual([]);
    expect(members(ps([400, 1, 400]), [100, 400])).toEqual([]);
  });

  test("lsof's connections, with the process each belongs to; a listening TCP socket isn't one", () => {
    expect(socketsIn(LSOF)).toEqual([
      { pid: 501, name: 'claude', kind: 'direct', address: '127.0.0.1:11434' },
      { pid: 501, name: 'claude', kind: 'direct', address: '203.0.113.7:443' },
      { pid: 502, name: 'node', kind: 'direct', address: '[::1]:5678' },
      { pid: 502, name: 'node', kind: 'direct', address: '[2001:db8::7]:443' },
    ]);
  });

  test('a UDP socket that is not connected, with where it is bound', () => {
    expect(socketsIn('p7\ncdig\nf5\nPUDP\nn*:5353\nf6\nPTCP\nn*:80\n')).toEqual([{ pid: 7, name: 'dig', kind: 'udp', address: '*:5353' }]);
  });

  test('loopback, in every way lsof writes it', () => {
    for (const r of ['127.0.0.1:80', '127.0.0.53:53', '[::1]:80', 'localhost:80', '[::ffff:127.0.0.1]:80']) {
      expect([r, isLoopbackAddress(r)]).toEqual([r, true]);
    }
    for (const r of ['192.168.1.4:80', '[2001:db8::7]:443', '1.127.0.0:1', '[::ffff:10.0.0.1]:80', 'localhost.example.com:80', '*:5353']) {
      expect([r, isLoopbackAddress(r)]).toEqual([r, false]);
    }
  });
});

describe('the watcher', () => {
  let dir: string;
  let logFile: string;
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-watch-'));
    logFile = path.join(dir, 'local-bypass.log');
  });
  afterEach(async () => {
    for (const c of children.splice(0)) c.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  });

  const lines = async () => (await fs.readFile(logFile, 'utf8')).trim().split('\n');

  /** Stand-ins for ps and lsof, for what a real process tree can't show on every machine. */
  const fakes = (lsof: () => string | null, ps: () => string | null = () => '100 1 100\n501 100 100\n502 501 100\n') => ({
    ps: async () => ps(),
    lsof: async () => lsof(),
  });

  test('logs each connection that leaves the machine once, between a start and a stop line', async () => {
    const asked: number[][] = [];
    const watch = await startEgressWatch({
      root: 100, logFile, intervalMs: 5,
      tools: { ps: async () => '100 1 100\n501 100 100\n502 501 100\n999 1 999\n', lsof: async pids => (asked.push(pids), LSOF) },
    });
    await new Promise(r => setTimeout(r, 60));
    expect(await watch.stop()).toEqual({ direct: 2, udp: 0, blind: false });
    const log = await lines();
    expect(log).toHaveLength(4);
    expect(log[0]).toMatch(/^\d{4}-\S+Z watching pid 100$/);
    expect(log[1]).toMatch(/Z direct claude \(pid 501\) -> 203\.0\.113\.7:443$/);
    expect(log[2]).toMatch(/Z direct node \(pid 502\) -> \[2001:db8::7\]:443$/);
    expect(log[3]).toMatch(/Z stopped$/);
    expect(asked[0].sort()).toEqual([100, 501, 502]);
  });

  test("leaves out the proxy's own process when it lets the web through", async () => {
    const watch = await startEgressWatch({ root: 100, skip: 501, logFile, intervalMs: 5, tools: fakes(() => LSOF) });
    expect(await watch.stop()).toEqual({ direct: 1, udp: 0, blind: false });
    expect((await lines()).join('\n')).not.toContain('claude');
  });

  test('logs a UDP socket that could send anywhere, once, and not one that is bound to loopback', async () => {
    const lsof = 'p501\ncdig\nPUDP\nn*:5353\nPUDP\nn127.0.0.1:62184\nPUDP\nn[::1]:62185\n';
    const watch = await startEgressWatch({ root: 100, logFile, intervalMs: 5, tools: fakes(() => lsof) });
    await new Promise(r => setTimeout(r, 30));
    expect(await watch.stop()).toEqual({ direct: 0, udp: 1, blind: false });
    expect((await lines()).filter(l => l.includes(' udp '))).toEqual([expect.stringMatching(/Z udp dig \(pid 501\) on \*:5353, destination unknown$/)]);
  });

  test('stopping takes a last look', async () => {
    let open = '';
    const watch = await startEgressWatch({ root: 100, logFile, intervalMs: 60_000, tools: fakes(() => open) });
    open = LSOF;
    expect((await watch.stop()).direct).toBe(2);
  });

  test('says it is not watching when ps or lsof is missing, rather than look quiet', async () => {
    await expect(startEgressWatch({ root: 100, logFile, intervalMs: 5, tools: fakes(() => null) })).rejects.toThrow('ps and lsof');
    expect((await lines()).at(-1)).toMatch(/Z not watching: /);
  });

  test("doesn't trust an lsof that can't show the proxy's own listening socket", async () => {
    const start = (lsof: string) => startEgressWatch({ root: 100, listener: 8118, logFile, intervalMs: 5, tools: fakes(() => lsof) });
    await expect(start('')).rejects.toThrow('ps and lsof');
    await expect(start('p100\ncnode\nn127.0.0.1:81180\n')).rejects.toThrow('ps and lsof');
    const watch = await start('p100\ncnode\nn127.0.0.1:8118\n');
    expect(await watch.stop()).toEqual({ direct: 0, udp: 0, blind: false });
  });

  test('says so when it goes blind for a while, once each time', async () => {
    let ps: string | null = '100 1 100\n';
    const watch = await startEgressWatch({ root: 100, logFile, intervalMs: 5, tools: fakes(() => '', () => ps) });
    ps = '1 0 1\n';
    await new Promise(r => setTimeout(r, 40));
    ps = '100 1 100\n';
    await new Promise(r => setTimeout(r, 40));
    expect(await watch.stop()).toEqual({ direct: 0, udp: 0, blind: true });
    expect((await lines()).map(l => l.slice(l.indexOf(' ') + 1))).toEqual([
      'watching pid 100',
      "couldn't look: ps or lsof failed",
      'looking again',
      'stopped',
    ]);
  });

  // A LAN address of this machine, so the connection isn't loopback and still leaves nothing.
  const lan = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)?.address;
  const haveLsof = ['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof'].some(p => require('fs').existsSync(p));

  test.skipIf(!haveLsof)('a real UDP socket that is not connected is logged', async () => {
    const child = spawn(process.execPath, ['-e', "require('dgram').createSocket('udp4').bind(0, () => console.log('up')); setTimeout(() => process.exit(), 8000)"]);
    children.push(child);
    await new Promise(resolve => child.stdout.once('data', resolve));
    const watch = await startEgressWatch({ root: child.pid!, logFile, intervalMs: 50 });
    expect(await watch.stop()).toEqual({ direct: 0, udp: 1, blind: false });
  });

  test.skipIf(!lan || !haveLsof)('a real process that outlives the one that started it is still watched', async () => {
    // Each step waits for a file, so a busy machine only makes this slower.
    const file = (name: string) => path.join(dir, name);
    const until = async (done: () => Promise<boolean>) => {
      while (!(await done())) await new Promise(r => setTimeout(r, 20));
    };
    const there = (name: string) => () => fs.stat(file(name)).then(() => true, () => false);
    const tool = `
      const fs = require('fs'), net = require('net');
      const server = net.createServer(() => {}).listen(0, ${JSON.stringify(lan)}, () => fs.writeFileSync(${JSON.stringify(file('tool'))}, String(process.pid)));
      const wait = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(file('connect'))})) return;
        clearInterval(wait);
        net.connect(server.address().port, ${JSON.stringify(lan)});
      }, 20);`;
    const shell = `"$0" -e "$1" & echo $$ > '${file('shell')}'; while [ ! -e '${file('end')}' ]; do sleep 0.05; done`;
    const root = spawn(
      process.execPath,
      ['-e', `require('child_process').spawn('/bin/sh', ['-c', ${JSON.stringify(shell)}, process.execPath, ${JSON.stringify(tool)}], { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1000)`],
      { stdio: 'ignore' },
    );
    children.push(root);
    await until(there('tool'));
    const toolPid = Number(await fs.readFile(file('tool'), 'utf8'));
    try {
      const watch = await startEgressWatch({ root: root.pid!, logFile, intervalMs: 50 });
      await fs.writeFile(file('end'), '');
      const shellPid = Number(await fs.readFile(file('shell'), 'utf8'));
      await until(async () => {
        try {
          process.kill(shellPid, 0);
          return false;
        } catch {
          return true;
        }
      });
      await fs.writeFile(file('connect'), '');
      await until(async () => (await lines()).some(l => l.includes(' direct ')));
      expect((await watch.stop()).direct).toBeGreaterThanOrEqual(1);
      expect((await lines()).join('\n')).toContain(`(pid ${toolPid}) -> ${lan}:`);
    } finally {
      process.kill(toolPid, 'SIGKILL');
    }
  }, 20_000);

  test.skipIf(!lan || !haveLsof)('a real process under the root with a loopback and a LAN connection: only the LAN one is logged, once', async () => {
    // The connections belong to a grandchild, as a tool's would.
    const holder = `
      const net = require('net');
      const hold = host => new Promise(done => {
        const server = net.createServer(() => {}).listen(0, host, () => net.connect(server.address().port, host, done));
      });
      Promise.all([hold('127.0.0.1'), hold(${JSON.stringify(lan)})]).then(() => console.log('up'));`;
    const parent = spawn(
      process.execPath,
      ['-e', `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], { stdio: 'inherit' }); setInterval(() => {}, 1000)`],
      { stdio: ['ignore', 'pipe', 'inherit'], detached: true },
    );
    children.push(parent);
    try {
      await new Promise(resolve => parent.stdout!.once('data', resolve));
      const watch = await startEgressWatch({ root: parent.pid!, logFile, intervalMs: 50 });
      await new Promise(r => setTimeout(r, 400));
      await watch.stop();
      const direct = (await lines()).filter(l => l.includes(' direct '));
      // lsof shows both ends of the connection, since both are in the tree: the client's and the server's.
      expect(direct.every(l => l.includes(`-> ${lan}:`))).toBe(true);
      expect(new Set(direct.map(l => l.split(' ').slice(1).join(' '))).size).toBe(direct.length);
      expect(direct.length).toBeGreaterThanOrEqual(1);
      expect(direct.length).toBeLessThanOrEqual(2);
    } finally {
      process.kill(-parent.pid!, 'SIGKILL');
    }
  });
});
