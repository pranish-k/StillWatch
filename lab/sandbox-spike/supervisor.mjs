// SPIKE CODE (milestone S0). Not shipped, not in the npm package.
// PID 1 of the sandbox container: fake DNS, fake servers, and strace over the item.
// Everything it learns goes to stdout as JSON lines, so the item never holds the results.
import { execFileSync, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { constants, openSync, unlinkSync } from 'node:fs';
import net from 'node:net';

const TIMEOUT_MS = Number(process.env.SPIKE_TIMEOUT_MS ?? 30_000);
const USE_STRACE = process.env.SPIKE_NO_STRACE !== '1';
const MAX_CAPTURE = 4096;
const MAX_TRACE_BYTES = 32 * 1024 * 1024;
const PORTS = [22, 25, 80, 443, 587, 3000, 4444, 5000, 8000, 8080, 8443, 9000];
const TRACE_FIFO = '/run/trace';
const SYSCALLS = [
  // "?" skips a name this CPU does not have: arm64 has no open, creat, fork, or vfork.
  '?open,?creat,openat,openat2',
  'execve,execveat',
  'connect,sendto,sendmsg,sendmmsg',
  'clone,clone3,?fork,?vfork,prctl',
  '?rename,renameat,renameat2,?unlink,unlinkat,?symlink,symlinkat',
].join(',');

const started = process.hrtime.bigint();
const elapsedMs = () => Number((process.hrtime.bigint() - started) / 1000n) / 1000;
const emit = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);

// Each name gets its own loopback address, so a connection can be tied to a
// name even when the bytes sent carry no host name.
const addressByName = new Map();
const nameByAddress = new Map();
function addressFor(name) {
  let address = addressByName.get(name);
  if (address === undefined) {
    const n = addressByName.size + 1;
    if (n > 0xfffe) return '127.0.0.1';
    address = `127.1.${n >> 8}.${n & 255}`;
    addressByName.set(name, address);
    nameByAddress.set(address, name);
  }
  return address;
}

function answerDns(query) {
  const labels = [];
  let at = 12;
  while (query[at] !== 0) {
    const length = query[at];
    if (length === undefined || length > 63) return null;
    labels.push(query.toString('latin1', at + 1, at + 1 + length));
    at += 1 + length;
  }
  if (at + 5 > query.length) return null;
  const name = labels.join('.').toLowerCase();
  const type = query.readUInt16BE(at + 1);
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(0x8180, 2); // a recursive answer, no error
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(type === 1 ? 1 : 0, 6);
  header.writeUInt32BE(0, 8);
  const parts = [header, query.subarray(12, at + 5)];
  let address = null;
  if (type === 1) {
    address = addressFor(name);
    parts.push(
      Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split('.').map(Number)]),
    );
  }
  return { name, type, address, reply: Buffer.concat(parts) };
}

function sniFrom(data) {
  // Record header 5, handshake header 4, version 2, random 32, then variable parts.
  try {
    let at = 43;
    at += 1 + data.readUInt8(at); // session id
    at += 2 + data.readUInt16BE(at); // cipher suites
    at += 1 + data.readUInt8(at); // compression
    const end = at + 2 + data.readUInt16BE(at);
    at += 2;
    while (at + 4 <= end) {
      const type = data.readUInt16BE(at);
      const size = data.readUInt16BE(at + 2);
      if (type === 0) {
        return data.toString('latin1', at + 9, at + 9 + data.readUInt16BE(at + 7));
      }
      at += 4 + size;
    }
  } catch {
    // A short or malformed hello has no name to report.
  }
  return null;
}

function serve(socket) {
  const chunks = [];
  let size = 0;
  let idle = null;
  const local = socket.localAddress;
  const port = socket.localPort;
  const finish = () => {
    clearTimeout(idle);
    const data = Buffer.concat(chunks);
    const tls = data[0] === 0x16 && data[1] === 0x03;
    const text = data.toString('latin1');
    const host = /^host:[ \t]*([^\r\n]+)/im.exec(text)?.[1] ?? null;
    emit({
      type: 'connection',
      ms: elapsedMs(),
      address: local,
      port,
      dnsName: nameByAddress.get(local) ?? null,
      protocol: tls ? 'tls' : host === null ? 'unknown' : 'http',
      hostName: tls ? sniFrom(data) : host,
      bytes: size,
      firstBytes: data.subarray(0, MAX_CAPTURE).toString('base64'),
    });
  };
  socket.on('close', finish);
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk) => {
    size += chunk.length;
    if (size - chunk.length < MAX_CAPTURE) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    if (data[0] === 0x16) {
      // No certificate in this spike: take the server name, then hang up.
      if (data.length >= 5 + data.readUInt16BE(3)) socket.destroy();
      return;
    }
    const text = data.toString('latin1');
    const bodyAt = text.indexOf('\r\n\r\n');
    const length = Number(/^content-length:[ \t]*(\d+)/im.exec(text)?.[1] ?? 0);
    const reply = () =>
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nok\n');
    clearTimeout(idle);
    if (bodyAt >= 0 && size >= bodyAt + 4 + length) reply();
    else idle = setTimeout(reply, 300);
  });
}

const dns = dgram.createSocket('udp4');
dns.on('message', (query, from) => {
  const answer = answerDns(query);
  if (answer === null) return;
  emit({
    type: 'dns',
    ms: elapsedMs(),
    name: answer.name,
    qtype: answer.type,
    address: answer.address,
  });
  dns.send(answer.reply, from.port, from.address);
});
await new Promise((resolve, reject) => {
  dns.once('error', reject);
  dns.bind(53, '127.0.0.1', resolve);
});
for (const port of PORTS) {
  await new Promise((resolve, reject) => {
    net.createServer(serve).once('error', reject).listen(port, '0.0.0.0', resolve);
  });
}
emit({ type: 'ready', ms: elapsedMs() });

const item = process.argv.slice(2);
let command = item;
let traceEnded = Promise.resolve();
let stopped = null;

function killEverything(reason) {
  stopped ??= reason;
  // From PID 1 this reaches every other process in the container, and never PID 1.
  try {
    process.kill(-1, 'SIGKILL');
  } catch {
    // Nothing was left to stop.
  }
}

if (USE_STRACE) {
  execFileSync('mkfifo', ['-m', '600', TRACE_FIFO]);
  const trace = new net.Socket({
    fd: openSync(TRACE_FIFO, constants.O_RDONLY | constants.O_NONBLOCK),
    readable: true,
    writable: false,
  });
  let rest = '';
  let traced = 0;
  trace.setEncoding('latin1');
  trace.once('data', () => unlinkSync(TRACE_FIFO));
  trace.on('data', (text) => {
    traced += text.length;
    if (traced > MAX_TRACE_BYTES) return killEverything('trace-limit');
    const lines = (rest + text).split('\n');
    rest = lines.pop();
    for (const line of lines) emit({ type: 'trace', line });
  });
  traceEnded = new Promise((resolve) => trace.once('close', resolve));
  command = ['strace', '-f', '-y', '-qq', '-ttt', '-s', '2048', '--kill-on-exit'];
  if (process.env.SPIKE_NO_BPF !== '1') command.push('--seccomp-bpf');
  command.push('-e', `trace=${SYSCALLS}`, '-e', 'signal=none', '-o', TRACE_FIFO, '--', ...item);
}

const child = spawn(command[0], command.slice(1), {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { HOME: process.env.HOME, PATH: process.env.PATH, USER: 'dev', LANG: 'C.UTF-8' },
});
for (const stream of ['stdout', 'stderr']) {
  child[stream].on('data', (data) =>
    emit({ type: 'output', stream, text: data.subarray(0, MAX_CAPTURE).toString('latin1') }),
  );
}
const timer = setTimeout(() => killEverything('timeout'), TIMEOUT_MS);
child.on('close', async (code, signal) => {
  clearTimeout(timer);
  killEverything(stopped ?? 'finished');
  await traceEnded;
  emit({ type: 'end', ms: elapsedMs(), code, signal, stopped });
  process.stdout.write('', () => process.exit(0));
});
