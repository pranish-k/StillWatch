// SPIKE CODE (milestone S0). Not shipped, not in the npm package.
// Turns `strace -f -y -ttt` lines into three lists: files opened, programs
// started, and connection attempts. Run it alone with: node parse-trace.mjs < trace.log
import { posix } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ESCAPES = { n: '\n', t: '\t', r: '\r', v: '\v', f: '\f' };

/** Decodes the inside of a C string as strace prints it. Bytes become UTF-8 text. */
function decodeString(body) {
  const text = body.replace(/\\(?:([0-7]{1,3})|x([0-9a-f]{2})|(.))/g, (_, octal, hex, other) => {
    if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8));
    if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
    return ESCAPES[other] ?? other;
  });
  return Buffer.from(text, 'latin1').toString('utf8');
}

/** Splits an argument list at its top-level commas, leaving strings and brackets whole. */
function splitArguments(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '<' && /[\dD]/.test(text[i - 1] ?? '')) {
      // A descriptor's path, as in 3</etc/hosts>. strace escapes ">" inside it.
      const end = text.indexOf('>', i);
      i = end < 0 ? text.length : end;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  parts.push(text.slice(from).trim());
  return parts;
}

/** Finds the ")" that closes the call, skipping strings. Returns -1 when there is none. */
function closingParen(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

const asString = (arg) => {
  const match = /^"((?:[^"\\]|\\.)*)"/s.exec(arg ?? '');
  return match ? decodeString(match[1]) : null;
};
const descriptorPath = (arg) => {
  const match = /^(?:AT_FDCWD|\d+)<(.*)>$/.exec(arg ?? '');
  return match ? decodeString(match[1]) : null;
};
const resolvePath = (directory, path) => {
  if (path === null) return null;
  const base = descriptorPath(directory);
  return posix.isAbsolute(path) || base === null ? path : posix.resolve(base, path);
};

/** Reads {sa_family=AF_INET, ...}, alone or as a message's name. Anchored, so sent data cannot fake one. */
function socketAddress(arg) {
  const match = /^[[{(]*(?:msg_hdr=\{)?(?:msg_name=\{)?sa_family=(AF_\w+)(.*)$/s.exec(arg ?? '');
  if (match === null) return null;
  const port = /^, sin6?_port=htons\((\d+)\)/.exec(match[2])?.[1];
  return {
    family: match[1],
    address: /inet_(?:addr|pton)\((?:AF_INET6, )?"([^"]+)"/.exec(match[2])?.[1] ?? null,
    port: port === undefined ? null : Number(port),
  };
}

export function parseTrace(lines) {
  const files = [];
  const programs = [];
  const connections = [];
  const warnings = [];
  const unreadable = [];
  const unfinished = new Map();

  const visit = (pid, time, call) => {
    const name = /^(\w+)\(/.exec(call)?.[1];
    if (name === undefined) return unreadable.push(call);
    const close = closingParen(call, name.length);
    const result = /^\s*=\s*(.*)$/s.exec(call.slice(close + 1))?.[1];
    if (close < 0 || result === undefined) return unreadable.push(call);
    const args = splitArguments(call.slice(name.length + 1, close));
    const ok = !/^(-1\b|\?)/.test(result);
    const error = /^-1 (E\w+)/.exec(result)?.[1] ?? null;
    const base = { pid, time, ok, error };
    const hidden = (what) =>
      warnings.push({ pid, time, kind: 'hidden-arguments', detail: `${name}: ${what}` });

    if (/^(open|openat|openat2|creat)$/.test(name)) {
      const relative = name.startsWith('openat');
      const asked = asString(args[relative ? 1 : 0]);
      if (asked === null) hidden('a file name strace could not read');
      const flags = name === 'creat' ? 'O_WRONLY|O_CREAT' : (args[relative ? 2 : 1] ?? '');
      files.push({
        ...base,
        path: descriptorPath(result) ?? (relative ? resolvePath(args[0], asked) : asked),
        write: /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/.test(flags),
      });
    } else if (name === 'execve' || name === 'execveat') {
      const at = name === 'execveat' ? 1 : 0;
      const path = asString(args[at]);
      // The first call is the sandbox starting the item, from a child of strace that
      // is unreadable because strace is an execute-only file. It is not the item hiding.
      if (path === null && programs.length === 0) {
        programs.push({ ...base, path: '(the item)', argv: [] });
        return;
      }
      if (path === null) hidden('a program strace could not read');
      const list = args[at + 1] ?? '';
      const argv = list.startsWith('[') ? splitArguments(list.slice(1, -1)).map(asString) : null;
      programs.push({ ...base, path: at === 1 ? resolvePath(args[0], path) : path, argv });
    } else if (name === 'connect') {
      const target = socketAddress(args[1]);
      if (target === null) hidden('an address strace could not read');
      if (target === null || target.family.startsWith('AF_INET')) {
        connections.push({
          ...base,
          address: target?.address ?? null,
          port: target?.port ?? null,
          call: name,
        });
      }
    } else if (/^(sendto|sendmsg|sendmmsg)$/.test(name)) {
      // A datagram can name its target here and never call connect().
      const target = socketAddress(name === 'sendto' ? args[4] : args[1]);
      if (target?.family.startsWith('AF_INET')) {
        connections.push({ ...base, address: target.address, port: target.port, call: name });
      }
    } else if (name === 'clone' && call.includes('CLONE_UNTRACED')) {
      warnings.push({ pid, time, kind: 'untraced-child', detail: call });
    } else if (name === 'prctl' && args[0] === 'PR_SET_DUMPABLE' && /DISABLE|^0/.test(args[1])) {
      warnings.push({ pid, time, kind: 'made-itself-unreadable', detail: call });
    }
  };

  for (const line of lines) {
    const match = /^(\d+)\s+(\d+\.\d+) (.*)$/s.exec(line);
    if (match === null) {
      if (line !== '') unreadable.push(line);
      continue;
    }
    const pid = Number(match[1]);
    const time = Number(match[2]);
    let call = match[3];
    if (/^(\+\+\+|---) /.test(call)) continue;
    const resumed = /^<\.\.\. \w+ resumed>(.*)$/s.exec(call);
    if (resumed) {
      const start = unfinished.get(pid);
      unfinished.delete(pid);
      if (start === undefined) {
        unreadable.push(line);
        continue;
      }
      call = start + resumed[1];
    } else if (call.endsWith(' <unfinished ...>')) {
      unfinished.set(pid, call.slice(0, -' <unfinished ...>'.length));
      continue;
    }
    visit(pid, time, call);
  }
  // A process stopped in the middle of a call still tried it.
  for (const [pid, call] of unfinished) visit(pid, null, `${call}) = ?`);
  return { files, programs, connections, warnings, unreadable };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const lines = readFileSync(0, 'latin1').split('\n');
  process.stdout.write(`${JSON.stringify(parseTrace(lines), null, 2)}\n`);
}
