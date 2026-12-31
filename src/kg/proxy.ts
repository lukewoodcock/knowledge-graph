/**
 * The egress proxy `kg local` points Claude Code at (HTTPS_PROXY,
 * HTTP_PROXY): it records every host a client asks it to reach, one line per
 * request ("<time> <allowed|blocked> <host:port>"), and refuses the request
 * unless it was started with `allow`. It runs inside the kg process, for as
 * long as the session does, on loopback.
 *
 * It only sees clients that honour the proxy variables.
 */
import { appendFileSync } from 'fs';
import * as http from 'http';
import * as net from 'net';
import { pipeline } from 'stream';
import { KgError } from './settings';

export interface EgressProxyOptions {
  /** 0 picks a free port. */
  port: number;
  logFile: string;
  /** Let requests through (still logged). Off: every request is refused. */
  allow: boolean;
}

export interface EgressProxy {
  port: number;
  url: string;
  close(): Promise<void>;
}

export async function startEgressProxy(o: EgressProxyOptions): Promise<EgressProxy> {
  const log = (verdict: 'allowed' | 'blocked', target: string) => {
    try {
      appendFileSync(o.logFile, `${new Date().toISOString()} ${verdict} ${target}\n`);
    } catch {
      // A log that can't be written mustn't let a request through, or stop the session.
    }
  };
  const sockets = new Set<net.Socket>();

  // Plain HTTP through a proxy: the request line holds the full URL.
  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const target = `${url.hostname}:${url.port || 80}`;
    if (!o.allow) {
      log('blocked', target);
      res.writeHead(403).end('blocked by kg local\n');
      return;
    }
    log('allowed', target);
    const up = http.request(url, { method: req.method, headers: req.headers }, r => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      // A reply that breaks off closes the client's connection too, rather than leave it waiting.
      pipeline(r, res, () => {});
    });
    up.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  });

  // HTTPS through a proxy: CONNECT host:port, then a raw tunnel.
  server.on('connect', (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
    const target = req.url ?? '';
    sock.on('error', () => sock.destroy());
    if (!o.allow) {
      log('blocked', target);
      sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    log('allowed', target);
    const i = target.lastIndexOf(':');
    const host = i > 0 ? target.slice(0, i) : target;
    const port = i > 0 ? Number(target.slice(i + 1)) : 443;
    const up = net.connect(port || 443, host.replace(/^\[|\]$/g, ''), () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    sockets.add(up);
    up.on('close', () => sockets.delete(up));
    up.on('error', () => sock.destroy());
    sock.on('close', () => up.destroy());
  });
  server.on('connection', s => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', err =>
      reject(
        (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
          ? new KgError(`the proxy's port ${o.port} is in use.`)
          : err,
      ),
    );
    server.listen(o.port, '127.0.0.1', resolve);
  });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>(resolve => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
