/**
 * Reads the text strace writes, one character per byte. Every file name,
 * argument, and address in it was chosen by the item, so nothing here trusts
 * the text: strings are skipped as units, each scan moves forward only, and
 * what cannot be understood is counted and never throws.
 */

export type TraceEvent =
  | { kind: 'call'; pid: number; name: string; args: string[]; result: string }
  | { kind: 'exit'; pid: number; killedBy: string | null }
  /** Another thread of `pid` started a program and took over its id. */
  | { kind: 'replaced'; pid: number; by: number };

const UNFINISHED = ' <unfinished ...>';
/** What strace prints for a call that was cut off by the death of its process. */
const CUT_OFF = ' <unfinished ...>) = ?';

export function readTrace(lines: Iterable<string>): { events: TraceEvent[]; unreadable: number } {
  const events: TraceEvent[] = [];
  const unfinished = new Map<number, string>();
  let unreadable = 0;

  const addCall = (pid: number, text: string): void => {
    const call = readCall(text);
    if (call === null) unreadable++;
    else events.push({ kind: 'call', pid, ...call });
  };

  for (const line of lines) {
    if (line === '') continue;
    const prefix = /^(\d{1,10})\s+/.exec(line);
    if (prefix === null) {
      unreadable++;
      continue;
    }
    const pid = Number(prefix[1]);
    let text = line.slice(prefix[0].length);
    if (text.startsWith('--- ')) continue; // a signal arrived
    if (text.startsWith('+++ ')) {
      const replaced = /^\+\+\+ superseded by execve in pid (\d{1,10}) \+\+\+$/.exec(text);
      const ended = /^\+\+\+ (?:exited with \d+|killed by (\w+)(?: \(core dumped\))?) \+\+\+$/.exec(
        text,
      );
      if (replaced !== null) {
        const by = Number(replaced[1]);
        events.push({ kind: 'replaced', pid, by });
        // The call that did it was begun by the other thread and ends under this id.
        const call = unfinished.get(by);
        unfinished.delete(by);
        if (call !== undefined) unfinished.set(pid, call);
      } else if (ended !== null) {
        events.push({ kind: 'exit', pid, killedBy: ended[1] ?? null });
      } else unreadable++;
      continue;
    }
    const resumed = /^<\.\.\. \w+ resumed>/.exec(text);
    if (resumed !== null) {
      const start = unfinished.get(pid);
      unfinished.delete(pid);
      if (start === undefined) {
        unreadable++;
        continue;
      }
      text = start + text.slice(resumed[0].length);
    }
    if (text.endsWith(CUT_OFF)) text = `${text.slice(0, -CUT_OFF.length)}) = ?`;
    else if (text.endsWith(UNFINISHED)) {
      unfinished.set(pid, text.slice(0, -UNFINISHED.length));
      continue;
    }
    addCall(pid, text);
  }
  // A process stopped in the middle of a call still tried it.
  for (const [pid, text] of unfinished) addCall(pid, `${text}) = ?`);
  return { events, unreadable };
}

function readCall(text: string): { name: string; args: string[]; result: string } | null {
  const name = /^(\w{1,40})\(/.exec(text)?.[1];
  if (name === undefined) return null;
  const { parts, end } = splitList(text, name.length + 1);
  if (text[end] !== ')') return null;
  const result = /^\)\s*= /.exec(text.slice(end, end + 200));
  if (result === null) return null;
  return { name, args: parts, result: text.slice(end + result[0].length) };
}

/**
 * Splits the comma-separated list that starts at `from`, leaving strings and
 * nested brackets whole. `end` is the index of the bracket that closes it, or
 * the length of the text when nothing does.
 */
function splitList(text: string, from: number): { parts: string[]; end: number } {
  const parts: string[] = [];
  let depth = 0;
  let start = from;
  let i = from;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '"') i = skipString(text, i);
    else if (c === '<' && /[\dD]/.test(text[i - 1] ?? '')) {
      // What a descriptor refers to, as in 3</etc/hosts>. strace escapes ">" inside it.
      const close = text.indexOf('>', i);
      i = close < 0 ? text.length : close;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) break;
      depth--;
    } else if (c === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = text.slice(start, i).trim();
  if (last !== '' || parts.length > 0) parts.push(last);
  return { parts, end: Math.min(i, text.length) };
}

/** Index of the quote that closes the string starting at `at`, or the end of the text. */
function skipString(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return i;
}

const ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  t: '\t',
  r: '\r',
  v: '\v',
  f: '\f',
};

/** Undoes strace's escapes. The result still has one character per byte. */
function unescape(body: string): string {
  return body.replace(
    /\\(?:([0-7]{1,3})|x([0-9a-f]{2})|([^]))/g,
    (_, octal?: string, hex?: string, other?: string) => {
      if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8) & 0xff);
      if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
      return ESCAPES[other ?? ''] ?? other ?? '';
    },
  );
}

/** Bytes as text. Invalid UTF-8 becomes replacement characters. */
export function bytesToText(bytes: string): string {
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** The bytes of a string argument, and whether strace shortened it. Null for a pointer. */
export function stringArg(arg: string | undefined): { bytes: string; cut: boolean } | null {
  if (arg?.startsWith('"') !== true) return null;
  const end = skipString(arg, 0);
  return { bytes: unescape(arg.slice(1, end)), cut: arg.startsWith('...', end + 1) };
}

export function textArg(arg: string | undefined): string | null {
  const string = stringArg(arg);
  return string === null ? null : bytesToText(string.bytes);
}

/** What a descriptor refers to: "/etc/hosts" in `3</etc/hosts>`, or "socket:[12]". */
export function descriptorTarget(arg: string | undefined): string | null {
  const match = /^(?:AT_FDCWD|\d+)<([^>]*)>/.exec(arg ?? '');
  return match === null ? null : bytesToText(unescape(match[1] ?? ''));
}

/** The items of an array argument such as `["sh", "-c", ...]`, or null for a pointer. */
export function listArg(arg: string | undefined): string[] | null {
  if (arg?.startsWith('[') !== true) return null;
  return splitList(arg, 1).parts;
}

/** Every string in an argument, in order, such as the parts of a message. */
export function stringsIn(arg: string): string[] {
  const found: string[] = [];
  for (let i = arg.indexOf('"'); i >= 0;) {
    const end = skipString(arg, i);
    found.push(unescape(arg.slice(i + 1, end)));
    i = arg.indexOf('"', end + 1);
  }
  return found;
}

export type SocketAddress = { family: string; address: string | null; port: number | null };

/**
 * Reads `{sa_family=AF_INET, ...}`, alone or as a message's target. Anchored
 * at the start, so data in the message cannot pass for an address.
 */
export function socketAddress(arg: string | undefined): SocketAddress | null {
  const match = /^[[{(]*(?:msg_hdr=\{)?(?:msg_name=\{)?sa_family=(AF_\w+)/.exec(arg ?? '');
  if (arg === undefined || match === null) return null;
  const rest = arg.slice(match[0].length, match[0].length + 300);
  const port = /^, sin6?_port=htons\((\d+)\)/.exec(rest)?.[1];
  const address = /^[^"]*inet_(?:addr|pton)\((?:AF_INET6, )?"([^"]{1,64})"/.exec(rest)?.[1];
  return {
    family: match[1] ?? '',
    address: address === undefined ? null : plainAddress(address),
    port: port === undefined ? null : Number(port),
  };
}

/** Writes an IPv4 address inside IPv6 the usual way. */
export function plainAddress(address: string): string {
  return /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;
}

export type CallResult = { ok: boolean; error: string | null };

export function callResult(result: string): CallResult {
  const error = /^-1 (E[A-Z0-9]+)/.exec(result)?.[1] ?? null;
  return { ok: error === null && /^\d/.test(result), error };
}
