import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { startEgressProxy, EgressProxy } from '../src/kg/proxy';
import { close, listen } from './helpers/mock-ollama';

/** Sends `CONNECT target` to the proxy and resolves with the status line and the open socket. */
function connect(proxyPort: number, target: string): Promise<{ status: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let head = '';
    const onData = (chunk: Buffer) => {
      head += chunk.toString('latin1');
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.off('data', onData);
      resolve({ status: head.split('\r\n')[0], socket });
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

/** A plain HTTP request through the proxy, the way a client honouring HTTP_PROXY sends it. */
function viaProxy(proxyPort: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: url, headers: { Host: new URL(url).host } }, res => {
      let body = '';
      res.on('data', c => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('kg local egress proxy', () => {
  let logFile: string;
  let upstream: http.Server;
  let upstreamPort: number;
  let echo: net.Server;
  let echoPort: number;
  let proxy: EgressProxy | undefined;

  beforeAll(async () => {
    upstream = http.createServer((_req, res) => res.end('hello from upstream'));
    upstreamPort = await listen(upstream);
    echo = net.createServer(s => s.pipe(s));
    await new Promise<void>(r => echo.listen(0, '127.0.0.1', r));
    echoPort = (echo.address() as net.AddressInfo).port;
  });
  afterAll(async () => {
    await close(upstream);
    await new Promise(r => echo.close(r));
  });

  beforeEach(async () => {
    logFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'kg-proxy-')), 'egress.log');
  });
  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
  });

  const logLines = async () => (await fs.readFile(logFile, 'utf8')).trim().split('\n');

  test('it listens on loopback, on a free port by default', async () => {
    proxy = await startEgressProxy({ port: 0, logFile, allow: false });
    expect(proxy.port).toBeGreaterThan(0);
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
  });

  test('by default it refuses a CONNECT and logs the host', async () => {
    proxy = await startEgressProxy({ port: 0, logFile, allow: false });
    const { status, socket } = await connect(proxy.port, 'api.example.com:443');
    socket.destroy();
    expect(status).toBe('HTTP/1.1 403 Forbidden');
    expect(await logLines()).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\dT\S+ blocked api\.example\.com:443$/)]);
  });

  test('by default it refuses a plain HTTP request and logs the host', async () => {
    proxy = await startEgressProxy({ port: 0, logFile, allow: false });
    const res = await viaProxy(proxy.port, `http://127.0.0.1:${upstreamPort}/x`);
    expect(res.status).toBe(403);
    expect(res.body).toBe('blocked by kg local\n');
    expect(await logLines()).toEqual([expect.stringMatching(new RegExp(` blocked 127\\.0\\.0\\.1:${upstreamPort}$`))]);
  });

  test('with the option it lets a plain HTTP request through, still logged', async () => {
    proxy = await startEgressProxy({ port: 0, logFile, allow: true });
    const res = await viaProxy(proxy.port, `http://127.0.0.1:${upstreamPort}/x`);
    expect(res).toEqual({ status: 200, body: 'hello from upstream' });
    expect(await logLines()).toEqual([expect.stringMatching(new RegExp(` allowed 127\\.0\\.0\\.1:${upstreamPort}$`))]);
  });

  test('a site that breaks off in the middle of a reply ends that request, not the proxy', async () => {
    const breaksOff = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '1000' });
      res.write('the first part', () => res.destroy());
    });
    const port = await listen(breaksOff);
    proxy = await startEgressProxy({ port: 0, logFile, allow: true });
    await expect(viaProxy(proxy.port, `http://127.0.0.1:${port}/x`)).rejects.toThrow();
    await close(breaksOff);
    expect(await viaProxy(proxy.port, `http://127.0.0.1:${upstreamPort}/x`)).toEqual({ status: 200, body: 'hello from upstream' });
  });

  test('with the option it tunnels a CONNECT, still logged', async () => {
    proxy = await startEgressProxy({ port: 0, logFile, allow: true });
    const { status, socket } = await connect(proxy.port, `127.0.0.1:${echoPort}`);
    expect(status).toBe('HTTP/1.1 200 Connection Established');
    const echoed = await new Promise<string>(resolve => {
      socket.once('data', d => resolve(d.toString()));
      socket.write('ping');
    });
    socket.destroy();
    expect(echoed).toBe('ping');
    expect(await logLines()).toEqual([expect.stringMatching(new RegExp(` allowed 127\\.0\\.0\\.1:${echoPort}$`))]);
  });

  test('a fixed port that is taken is an error', async () => {
    proxy = await startEgressProxy({ port: 0, logFile, allow: false });
    await expect(startEgressProxy({ port: proxy.port, logFile, allow: false })).rejects.toThrow(`port ${proxy.port} is in use`);
  });
});
