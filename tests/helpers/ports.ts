import * as net from 'net';

/** A port that was free on 127.0.0.1 a moment ago (the kernel's pick, never one of the user's fixed ports). */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

/** Holds a port on 127.0.0.1 until the returned function is called. */
export async function holdPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  // Accepts connections and never answers, like a service that isn't knowledge-graph.
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    release: () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
