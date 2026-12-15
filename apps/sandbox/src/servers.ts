/**
 * The stand-in network: DNS that knows every name, and servers on common
 * ports that accept anything. They record the start of what is sent and
 * answer just enough for a script to carry on.
 */
import dgram from 'node:dgram';
import net from 'node:net';
import {
  createDnsResponder,
  hasWholeTlsRecord,
  LISTEN_PORTS,
  looksLikeTls,
  SANDBOX_LIMITS,
} from '@stillwatch/sandbox';
import { report } from './report';

/** A request is answered after this long without more data, whether or not it looks complete. */
const QUIET_MS = 300;
/** A connection on which nothing arrives is closed, so a script waiting to be told something ends. */
const SILENT_MS = 2000;
const MAX_OPEN = 64;

// The body is a comment in every script language, so piping it to an interpreter does nothing.
const REPLY = 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n# ok\n';

export type Servers = {
  /** Reports the connections that are still open. Call it once the item is gone. */
  finish(): void;
  /** Called when more was recorded than the limits allow. */
  onLimit: (limit: string) => void;
};

export async function startServers(): Promise<Servers> {
  const open = new Set<() => void>();
  const servers: Servers = {
    finish: () => {
      for (const finish of open) finish();
    },
    onLimit: () => undefined,
  };
  let connections = 0;

  const serve = (socket: net.Socket): void => {
    if (++connections > SANDBOX_LIMITS.connections) {
      servers.onLimit('connections');
      socket.destroy();
      return;
    }
    const { localAddress: address = '', localPort: port = 0 } = socket;
    let first = Buffer.alloc(0);
    let bytes = 0;
    let timer = setTimeout(() => socket.destroy(), SILENT_MS);
    const finish = (): void => {
      if (!open.delete(finish)) return;
      clearTimeout(timer);
      report({ type: 'connection', address, port, bytes, first: first.toString('base64') });
    };
    open.add(finish);
    socket.on('close', finish);
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      bytes += chunk.length;
      const room = SANDBOX_LIMITS.textBytes - first.length;
      if (room > 0) first = Buffer.concat([first, chunk.subarray(0, room)]);
      clearTimeout(timer);
      if (looksLikeTls(first)) {
        // There is no certificate to answer with. The hello holds the server's name.
        if (hasWholeTlsRecord(first)) socket.destroy();
        else timer = setTimeout(() => socket.destroy(), QUIET_MS);
        return;
      }
      const head = first.toString('latin1');
      const bodyAt = head.indexOf('\r\n\r\n') + 4;
      const length = Number(/^content-length:[ \t]*(\d{1,15})/im.exec(head)?.[1] ?? 0);
      if (bodyAt >= 4 && bytes >= bodyAt + length && !/^transfer-encoding:/im.test(head)) {
        socket.end(REPLY);
        return;
      }
      if (bodyAt >= 4 && bytes === bodyAt && /^expect:[ \t]*100-continue/im.test(head)) {
        socket.write('HTTP/1.1 100 Continue\r\n\r\n');
      }
      timer = setTimeout(() => socket.end(REPLY), QUIET_MS);
    });
  };

  await startDns(servers);
  for (const port of LISTEN_PORTS) await listen(serve, port);
  return servers;
}

async function listen(serve: (socket: net.Socket) => void, port: number): Promise<void> {
  const on = (host: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const server = net.createServer(serve);
      server.maxConnections = MAX_OPEN;
      server.once('error', reject);
      server.listen(port, host, () => resolve());
    });
  try {
    // Takes IPv4 as well.
    await on('::');
  } catch {
    await on('0.0.0.0');
  }
}

async function startDns(servers: Servers): Promise<void> {
  const answer = createDnsResponder();
  const socket = dgram.createSocket('udp4');
  let lookups = 0;
  socket.on('message', (query, from) => {
    if (++lookups > SANDBOX_LIMITS.lookups) {
      servers.onLimit('lookups');
      return;
    }
    const found = answer(query);
    if (found === null) {
      // Not DNS, so something used this port to send data. A raw address is its own sender.
      const first = query.subarray(0, SANDBOX_LIMITS.textBytes).toString('base64');
      report({ type: 'connection', address: from.address, port: 53, bytes: query.length, first });
      return;
    }
    report({ type: 'dns', name: found.name, recordType: found.type, address: found.address });
    socket.send(found.reply, from.port, from.address, () => undefined);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    // Every address, because a script may ask a public DNS server instead of the configured one.
    socket.bind(53, '0.0.0.0', () => resolve());
  });
  socket.on('error', () => undefined);
}
