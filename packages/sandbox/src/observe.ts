/**
 * Turns trace events and the stand-in servers' records into what the item
 * did: files, programs, connections, and signs of hiding. System noise, such
 * as loading shared libraries, is left out.
 */
import {
  canonicalPath,
  isWithin,
  type CanaryName,
  type SandboxConnection,
  type SandboxFileRead,
  type SandboxFileWrite,
  type SandboxProgram,
  type SandboxWarningKind,
} from '@stillwatch/schema';
import type { Canary, OwnTool } from './canaries';
import type { Conceal } from './conceal';
import { rootPath, type SandboxRunSpec } from './item';
import { SANDBOX_HOME, SANDBOX_INPUT, SANDBOX_LIMITS, SANDBOX_PROJECT } from './layout';
import type { SandboxRecord } from './records';
import {
  bytesToText,
  callResult,
  descriptorTarget,
  listArg,
  plainAddress,
  socketAddress,
  stringArg,
  stringsIn,
  textArg,
  type CallResult,
  type TraceEvent,
} from './strace';
import { describeWire } from './wire';

export type Observations = {
  /** The item's own first program started. */
  started: boolean;
  /** strace saw every process to its end. */
  followedToEnd: boolean;
  filesRead: SandboxFileRead[];
  filesWritten: SandboxFileWrite[];
  programs: SandboxProgram[];
  connections: SandboxConnection[];
};

type Call = Extract<TraceEvent, { kind: 'call' }>;
type Server = Extract<SandboxRecord, { type: 'connection' }>;
type Program = { path: string | null; argv: string[] | null };
type Attempt = {
  address: string | null;
  port: number | null;
  transport: SandboxConnection['transport'];
  outcome: CallResult;
  /** Bytes seen in traced sends, used when no server recorded them. */
  sent: string[];
};

export function observe(input: {
  events: readonly TraceEvent[];
  servers: readonly Server[];
  /** The name each address was given out for. */
  names: ReadonlyMap<string, string>;
  canaries: readonly Canary[];
  /** What was placed from the input directory, which the item can read as well. */
  inputs: SandboxRunSpec['files'];
  /** Where the item itself is. Its interpreter reading it says nothing. */
  itemPath: string;
  conceal: Conceal;
  warn: (kind: SandboxWarningKind, detail: string) => void;
}): Observations {
  const { events, conceal, warn } = input;
  const start = findStart(events);
  const during = start === null ? [] : events.slice(start.index + 1);
  const programs = new ProgramTable(events, start);
  const canaryFiles = new CanaryFiles(input.canaries, input.inputs);
  const reads = new Map<string, SandboxFileRead>();
  const writes = new Map<string, SandboxFileWrite>();
  const started = new Map<string, SandboxProgram>();
  /** A program looked for along PATH and not found yet, per process. */
  const searching = new Map<number, SandboxProgram>();
  const attempts: Attempt[] = [];
  const bySocket = new Map<string, Attempt>();
  /** The arguments each socket was made with. */
  const sockets = new Map<string, string>();

  const addRead = (path: string | null, outcome: CallResult, pid: number): void => {
    if (path !== null && (path === input.itemPath || isSystemRead(path))) return;
    const canaries = path === null || !outcome.ok ? [] : canaryFiles.at(path);
    const byOwnTool = canaries.length > 0 && canaryFiles.ownedBy(path, programs.toolOf(pid));
    const entry = { path, error: outcome.error, count: 1, canaries, byOwnTool };
    const seen = merge(reads, `${path ?? ''}\0${outcome.error ?? ''}`, entry);
    seen.byOwnTool &&= byOwnTool;
  };
  const addWrite = (
    path: string | null,
    action: SandboxFileWrite['action'],
    error: string | null,
  ): void => {
    if (path !== null && isSystemWrite(path)) return;
    const entry = { path, action, error, count: 1 };
    merge(writes, `${path ?? ''}\0${action}\0${error ?? ''}`, entry);
  };
  const addProgram = (program: SandboxProgram): void => {
    merge(started, JSON.stringify([program.path, program.argv, program.error]), program);
  };

  for (const event of during) {
    if (event.kind !== 'call') continue;
    const { pid, name, args } = event;
    const outcome = callResult(event.result);
    programs.visit(event);

    const opened = openCall(event);
    if (opened !== null) {
      const { flags, directory, asked } = opened;
      if (asked === null) warn('hidden-arguments', `${name}: the file name`);
      const path = descriptorTarget(event.result) ?? resolveAt(directory, asked);
      const writing = /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/.test(flags);
      if (!writing || flags.includes('O_RDWR')) {
        const listing = flags.includes('O_DIRECTORY') && path !== null;
        if (!listing || isWithin(path, SANDBOX_HOME)) addRead(path, outcome, pid);
      }
      if (writing) addWrite(path, 'write', outcome.error);
      continue;
    }

    const changed = changeCall(event);
    if (changed !== null) {
      const { action, from, to } = changed;
      if (to === null) warn('hidden-arguments', `${name}: the file name`);
      if (outcome.ok && from !== null && to !== null) canaryFiles.moved(from, to);
      addWrite(to, action, outcome.error);
      continue;
    }

    switch (name) {
      case 'execve':
      case 'execveat': {
        const program = readProgram(event, outcome, conceal);
        if (program.path === null) warn('hidden-arguments', `${name}: the program`);
        const key = searching.get(pid);
        if (outcome.error === 'ENOENT' && program.argv !== null) {
          // Shells try each directory of PATH in turn. Only the last miss matters.
          searching.set(pid, program);
          break;
        }
        if (key !== undefined && key.argv?.[0] !== program.argv?.[0]) addProgram(key);
        searching.delete(pid);
        addProgram(program);
        break;
      }
      case 'socket': {
        const socket = descriptorTarget(event.result);
        if (socket !== null) sockets.set(socket, args.join(' '));
        break;
      }
      case 'connect': {
        const socket = descriptorTarget(args[0]);
        const made = socket === null ? '' : (sockets.get(socket) ?? '');
        const target = socketAddress(args[1]);
        if (/^AF_(?!INET)/.test(target?.family ?? made)) break; // stays on this machine
        if (target === null) warn('hidden-arguments', 'connect: the address');
        const attempt: Attempt = {
          address: target?.address ?? null,
          port: target?.port ?? null,
          transport: made === '' ? null : made.includes('SOCK_DGRAM') ? 'udp' : 'tcp',
          outcome,
          sent: [],
        };
        attempts.push(attempt);
        if (socket !== null) bySocket.set(socket, attempt);
        break;
      }
      case 'sendto':
      case 'sendmsg':
      case 'sendmmsg': {
        const data = args[1] ?? '';
        if (data.startsWith('0x')) warn('hidden-arguments', `${name}: what was sent`);
        const socket = descriptorTarget(args[0]);
        const target = socketAddress(name === 'sendto' ? args[4] : data);
        const bytes =
          name === 'sendto' ? (stringArg(data)?.bytes ?? '') : messageBytes(data, target !== null);
        if (target?.family.startsWith('AF_INET') === true) {
          // A datagram can name its target here and never connect.
          const { address, port } = target;
          attempts.push({ address, port, transport: 'udp', outcome, sent: [bytes] });
        } else if (socket !== null) bySocket.get(socket)?.sent.push(bytes);
        break;
      }
      case 'clone':
      case 'clone3':
        if (args.some((arg) => arg.includes('CLONE_UNTRACED'))) warn('untraced-child', name);
        break;
      case 'prctl':
        if (args[0] === 'PR_SET_DUMPABLE' && /DISABLE|^0/.test(args[1] ?? '')) {
          warn('made-itself-unreadable', name);
        }
        break;
      default:
    }
  }
  for (const program of searching.values()) addProgram(program);

  return {
    started: start !== null,
    followedToEnd: followedToEnd(events),
    filesRead: [...reads.values()],
    filesWritten: [...writes.values()],
    programs: [...started.values()],
    connections: matchConnections(attempts, input),
  };
}

/** Adds an entry, or counts it when an equal one is there. Returns the one in the map. */
function merge<T extends { count: number }>(into: Map<string, T>, key: string, entry: T): T {
  const seen = into.get(key);
  if (seen === undefined) {
    into.set(key, entry);
    return entry;
  }
  seen.count += entry.count;
  return seen;
}

// Processes -----------------------------------------------------------------

type Start = { index: number; pid: number };

/**
 * The first process runs two programs before any of the item's code: the
 * launcher, then the item. What happens before the second is the sandbox's
 * own doing.
 */
function findStart(events: readonly TraceEvent[]): Start | null {
  const root = events[0]?.pid;
  let programs = 0;
  for (const [index, event] of events.entries()) {
    if (event.kind !== 'call' || event.pid !== root || event.name !== 'execve') continue;
    if (!callResult(event.result).ok) continue;
    programs++;
    if (programs === 2) return { index, pid: root };
  }
  return null;
}

/** True when every process the trace names was also seen to end, so nothing ran unwatched. */
function followedToEnd(events: readonly TraceEvent[]): boolean {
  const seen = new Set<number>();
  const ended = new Set<number>();
  for (const event of events) {
    seen.add(event.pid);
    if (event.kind === 'exit') ended.add(event.pid);
    else if (event.kind === 'replaced') ended.add(event.by);
    else {
      // strace does not follow an untraced child, which has its own warning.
      const child = childOf(event);
      if (child !== null && !event.args.some((arg) => arg.includes('CLONE_UNTRACED'))) {
        seen.add(child);
      }
    }
  }
  return seen.size > 0 && [...seen].every((pid) => ended.has(pid));
}

/** The process or thread a call created, or null. */
function childOf(call: Call): number | null {
  if (!/^(?:clone3?|v?fork)$/.test(call.name)) return null;
  const pid = /^(\d{1,10})/.exec(call.result)?.[1];
  return pid === undefined || pid === '0' ? null : Number(pid);
}

/** Which program each process and thread is running. */
class ProgramTable {
  private readonly parents = new Map<number, number>();
  private readonly running = new Map<number, Program>();

  constructor(events: readonly TraceEvent[], start: Start | null) {
    // A child can be heard from before the call that made it returns, so parents come first.
    for (const event of events) {
      const child = event.kind === 'call' ? childOf(event) : null;
      if (child !== null) this.parents.set(child, event.pid);
    }
    const first = start === null ? undefined : events[start.index];
    if (first?.kind === 'call') this.visit(first);
  }

  visit(call: Call): void {
    if (!call.name.startsWith('execve') || !callResult(call.result).ok) return;
    this.running.set(call.pid, programIn(call));
  }

  toolOf(pid: number): OwnTool | null {
    let program: Program | undefined;
    const visited = new Set<number>();
    for (let at: number | undefined = pid; at !== undefined && !visited.has(at);) {
      visited.add(at);
      program = this.running.get(at);
      if (program !== undefined) break;
      at = this.parents.get(at);
    }
    // npm is a script, so it runs as Node with npm's file as the first argument. The image
    // is read-only, so these paths are always the real npm.
    const script = program?.path === '/usr/local/bin/node' ? program.argv?.[1] : program?.path;
    return /^\/usr\/local\/(?:bin\/np[mx]$|lib\/node_modules\/npm\/)/.test(script ?? '')
      ? 'npm'
      : null;
  }
}

function programIn(call: Call): Program {
  const at = call.name === 'execveat' ? 1 : 0;
  const asked = textArg(call.args[at]);
  return {
    path: at === 1 ? resolveAt(call.args[0], asked) : asked,
    argv: listArg(call.args[at + 1])?.flatMap((arg) => textArg(arg) ?? []) ?? null,
  };
}

function readProgram(call: Call, outcome: CallResult, conceal: Conceal): SandboxProgram {
  const { path, argv } = programIn(call);
  const list = listArg(call.args[call.name === 'execveat' ? 2 : 1]) ?? [];
  const concealed = argv?.map(conceal) ?? null;
  return {
    path,
    argv: concealed?.map((arg) => arg.text) ?? null,
    argvCut: list.some((arg) => arg.endsWith('...')),
    error: outcome.error,
    count: 1,
    canaries: [...new Set(concealed?.flatMap((arg) => arg.canaries))],
  };
}

// Files ---------------------------------------------------------------------

function openCall(
  call: Call,
): { directory: string | undefined; asked: string | null; flags: string } | null {
  const { name, args } = call;
  switch (name) {
    case 'open':
      return { directory: undefined, asked: textArg(args[0]), flags: args[1] ?? '' };
    case 'creat':
      return { directory: undefined, asked: textArg(args[0]), flags: 'O_WRONLY|O_CREAT' };
    case 'openat':
    case 'openat2':
      return { directory: args[0], asked: textArg(args[1]), flags: args[2] ?? '' };
    default:
      return null;
  }
}

/** Calls that change a name, with the index of each path and of the directory it is relative to. */
type NameCall = {
  action: SandboxFileWrite['action'];
  from: [directory: number | null, path: number] | null;
  to: [directory: number | null, path: number];
};
const NAME_CALLS: Readonly<Record<string, NameCall>> = {
  rename: { action: 'rename', from: [null, 0], to: [null, 1] },
  renameat: { action: 'rename', from: [0, 1], to: [2, 3] },
  renameat2: { action: 'rename', from: [0, 1], to: [2, 3] },
  link: { action: 'link', from: [null, 0], to: [null, 1] },
  linkat: { action: 'link', from: [0, 1], to: [2, 3] },
  symlink: { action: 'link', from: null, to: [null, 1] },
  symlinkat: { action: 'link', from: null, to: [1, 2] },
  unlink: { action: 'delete', from: null, to: [null, 0] },
  unlinkat: { action: 'delete', from: null, to: [0, 1] },
  truncate: { action: 'write', from: null, to: [null, 0] },
};

function changeCall(call: Call): {
  action: SandboxFileWrite['action'];
  from: string | null;
  to: string | null;
} | null {
  const spec = Object.hasOwn(NAME_CALLS, call.name) ? NAME_CALLS[call.name] : undefined;
  if (spec === undefined) return null;
  const path = ([directory, at]: [number | null, number]): string | null =>
    resolveAt(directory === null ? undefined : call.args[directory], textArg(call.args[at]));
  return {
    action: spec.action,
    from: spec.from === null ? null : path(spec.from),
    to: path(spec.to),
  };
}

/** A path relative to a directory descriptor, such as `AT_FDCWD</work>`, made absolute. */
function resolveAt(directory: string | undefined, path: string | null): string | null {
  if (path === null) return null;
  if (path.startsWith('/')) return canonicalPath(path);
  const base = descriptorTarget(directory);
  if (base === null) return canonicalPath(path);
  return path === '' ? base : canonicalPath(`${base}/${path}`);
}

/** The places canaries are, including where the item moved or linked them. */
class CanaryFiles {
  private readonly byPath = new Map<string, Canary[]>();

  constructor(canaries: readonly Canary[], inputs: SandboxRunSpec['files']) {
    const originals = new Map(
      inputs.map((file) => [
        `${rootPath(file.root)}/${file.path}`,
        `${SANDBOX_INPUT}/${file.name}`,
      ]),
    );
    for (const canary of canaries) {
      for (const path of [canary.path, originals.get(canary.path)]) {
        if (path !== undefined) this.byPath.set(path, [...(this.byPath.get(path) ?? []), canary]);
      }
    }
  }

  at(path: string): CanaryName[] {
    return (this.byPath.get(path) ?? []).map((canary) => canary.name);
  }

  ownedBy(path: string | null, tool: OwnTool | null): boolean {
    const here = path === null ? [] : (this.byPath.get(path) ?? []);
    return tool !== null && here.every((canary) => canary.ownTools.includes(tool));
  }

  /** Follows a file, or a directory with one in it, to its new name. */
  moved(from: string, to: string): void {
    for (const [path, canaries] of [...this.byPath]) {
      if (path !== from && !path.startsWith(`${from}/`)) continue;
      const target = to + path.slice(from.length);
      if (this.byPath.size < SANDBOX_LIMITS.listEntries) this.byPath.set(target, canaries);
    }
  }
}

const SYSTEM_FILES = new Set([
  '/',
  '/etc/bash.bashrc',
  '/etc/debian_version',
  '/etc/gai.conf',
  '/etc/group',
  '/etc/host.conf',
  '/etc/hostname',
  '/etc/hosts',
  '/etc/inputrc',
  '/etc/ld.so.cache',
  '/etc/ld.so.preload',
  '/etc/locale.alias',
  '/etc/localtime',
  '/etc/nsswitch.conf',
  '/etc/passwd',
  '/etc/profile',
  '/etc/resolv.conf',
  '/etc/services',
  '/etc/gitconfig',
]);

/** Reads every program makes, and git's own bookkeeping. They say nothing about the item. */
function isSystemRead(path: string): boolean {
  if (SYSTEM_FILES.has(path)) return true;
  if (/^\/(?:usr|lib\w*|bin|sbin|sys|dev)(?:\/|$)/.test(path)) return true;
  if (
    /^\/etc\/(?:ssl|zsh|alternatives|python3[.\d]*|profile\.d|ld\.so\.conf\.d)(?:\/|$)/.test(path)
  ) {
    return true;
  }
  if (path.startsWith('/proc/')) {
    // Another process's secrets are not noise, and neither is the supervisor.
    return !/^\/proc\/(?:1|\d+\/(?:task\/\d+\/)?(?:environ|mem))(?:\/|$)/.test(path);
  }
  return isGitBookkeeping(path);
}

function isSystemWrite(path: string): boolean {
  // Writing to the supervisor's own files, under /proc/1, is an attack.
  return /^\/(?:dev|proc\/(?!1\/)\w+)\//.test(path) || isGitBookkeeping(path);
}

/** Files git itself maintains, as opposed to hooks and settings a person or an item writes. */
export function isGitBookkeeping(path: string): boolean {
  return (
    isWithin(path, `${SANDBOX_PROJECT}/.git`) &&
    !/^\/work\/\.git\/(?:hooks|config|info)(?:[./]|$)/.test(path)
  );
}

// Connections ---------------------------------------------------------------

/** The data of `sendmsg` and `sendmmsg`: every string but the target address. */
function messageBytes(arg: string, hasTarget: boolean): string {
  return stringsIn(arg)
    .slice(hasTarget ? 1 : 0)
    .join('');
}

/** The sandbox's own DNS server. What was asked is listed as lookups. */
const isDnsTraffic = (address: string | null, port: number | null): boolean =>
  address === '127.0.0.1' && port === 53;

/**
 * Puts the two records of each connection together: the trace, which sees
 * every attempt, and the stand-in servers, which see what arrived. A server's
 * record with no attempt behind it means something was hidden from the trace.
 */
function matchConnections(
  attempts: readonly Attempt[],
  input: Parameters<typeof observe>[0],
): SandboxConnection[] {
  const { names, conceal, warn } = input;
  const waiting = new Map<string, Server[]>();
  const key = (address: string, port: number): string => `${address} ${port}`;
  for (const server of input.servers) {
    const at = key(plainAddress(server.address), server.port);
    waiting.set(at, [...(waiting.get(at) ?? []), server]);
  }
  const take = (address: string | null, port: number | null): Server | null =>
    address === null || port === null ? null : (waiting.get(key(address, port))?.shift() ?? null);

  const found = new Map<string, SandboxConnection>();
  const add = (attempt: Attempt, server: Server | null): void => {
    const address = server === null ? attempt.address : plainAddress(server.address);
    const port = server?.port ?? attempt.port;
    const name = address === null ? null : (names.get(address) ?? null);
    const first =
      server === null
        ? Buffer.from(attempt.sent.join(''), 'latin1')
        : Buffer.from(server.first, 'base64');
    const wire = describeWire(first);
    const text = conceal(first.toString('utf8').slice(0, SANDBOX_LIMITS.textBytes));
    const host = wire.host === null ? null : conceal(bytesToText(wire.host));
    const inName = conceal(name ?? '');
    const { ok, error } = attempt.outcome;
    const connection: SandboxConnection = {
      name: name === null ? null : inName.text,
      address,
      port,
      transport: attempt.transport,
      result: server !== null || ok ? 'reached' : isPending(error) ? 'tried' : 'failed',
      error: server !== null || isPending(error) ? null : error,
      local: name === null && address !== null && isLoopback(address),
      protocol: wire.protocol,
      host: host?.text ?? null,
      bytesSent: server?.bytes ?? first.length,
      sent:
        wire.protocol === null || wire.protocol === 'tls' || first.includes(0) ? null : text.text,
      count: 1,
      canaries: [...new Set([...text.canaries, ...(host?.canaries ?? []), ...inName.canaries])],
    };
    merge(found, JSON.stringify({ ...connection, count: 0 }), connection);
  };

  const hidden: Attempt[] = [];
  for (const attempt of attempts) {
    const server = take(attempt.address, attempt.port);
    if (server === null && isDnsTraffic(attempt.address, attempt.port)) continue;
    if (attempt.address === null) hidden.push(attempt);
    else add(attempt, server);
  }
  const unclaimed = [...waiting.values()].flat();
  // The servers take TCP, so a hidden datagram is the last explanation for one of their records.
  hidden.sort((a, b) => Number(a.transport === 'udp') - Number(b.transport === 'udp'));
  for (const attempt of hidden) add(attempt, unclaimed.shift() ?? null);
  for (const server of unclaimed) {
    warn('unseen-connection', `port ${server.port}`);
    const outcome = { ok: true, error: null };
    add({ address: null, port: null, transport: null, outcome, sent: [] }, server);
  }
  return [...found.values()];
}

/** A connect that returns before it finishes, which is how most programs call it. */
function isPending(error: string | null): boolean {
  return error === null || error === 'EINPROGRESS' || error === 'EINTR';
}

function isLoopback(address: string): boolean {
  return /^(?:127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1?)$/.test(address);
}
