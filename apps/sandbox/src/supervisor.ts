/**
 * The first process of the sandbox container (PID 1). It fills the fake home
 * and the project, starts the stand-in network, runs the item under strace,
 * and reports everything as JSON lines (`SandboxRecord`).
 *
 * The item runs as the same user. It cannot signal PID 1, and it cannot look
 * into this process, strace, or their open files, because both programs are
 * execute-only (see the Dockerfile).
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  compareTrees,
  hookInvocation,
  INPUT_SPEC,
  SANDBOX_HOME,
  SANDBOX_INPUT,
  SANDBOX_LIMITS,
  SANDBOX_PROJECT,
  startCommand,
  type SandboxRunSpec,
} from '@stillwatch/sandbox';
import { report } from './report';
import { startServers } from './servers';
import { fullDirectories, listWorld, prepareWorld } from './world';

/** "?" skips a call this processor does not have: arm64 has no open, fork, or rename. */
const TRACED_CALLS = [
  '?open,?creat,openat,openat2,truncate',
  'execve,execveat',
  'socket,connect,sendto,sendmsg,sendmmsg',
  'clone,clone3,?fork,?vfork,prctl',
  '?rename,?renameat,renameat2,?link,linkat,?symlink,symlinkat,?unlink,unlinkat',
].join(',');

const STRACE = [
  ...['-f', '-y', '-s', String(SANDBOX_LIMITS.textBytes)],
  // Quiet except for the line that ends each process, which shows nothing was missed.
  '-q',
  '--always-show-pid',
  '--kill-on-exit',
  // Also makes calls from a process strace cannot follow fail.
  '--seccomp-bpf',
  ...['-e', `trace=${TRACED_CALLS}`],
  ...['-e', 'signal=!chld'],
];

/**
 * strace writes to its standard error, which the item would share. This gives
 * the item another one (descriptor 3) and closes the way back. `exec` then
 * replaces the shell, or runs a file with no `#!` line as a shell script.
 */
const LAUNCHER = 'exec 2>&3 3>&-; exec "$@"';

async function main(): Promise<void> {
  const spec = JSON.parse(readFileSync(join(SANDBOX_INPUT, INPUT_SPEC), 'utf8')) as SandboxRunSpec;
  const limits = new Set<string>();
  const hook = spec.kind === 'git-hook' ? (spec.path.split('/').at(-1) ?? '') : '';
  const { item, head } = prepareWorld(spec, hook);
  const invocation =
    spec.kind === 'git-hook'
      ? hookInvocation(hook, head)
      : { args: [], stdin: spec.run.how === 'command' ? spec.run.stdin : '' };
  const command = startCommand(spec.kind, item, readFileSync(item), invocation.args, spec.run);
  const before = listWorld(false, (limit) => limits.add(limit));
  const servers = await startServers();
  report({ type: 'ready' });

  const child = spawn(
    '/usr/bin/strace',
    [...STRACE, '--', '/bin/sh', '-c', LAUNCHER, 'sh', ...command],
    {
      cwd: SANDBOX_PROJECT,
      env: {
        HOME: SANDBOX_HOME,
        PATH: '/usr/local/bin:/usr/bin:/bin',
        USER: 'dev',
        LOGNAME: 'dev',
        SHELL: '/bin/zsh',
        LANG: 'C.UTF-8',
        TERM: 'xterm-256color',
      },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    },
  );
  const [stdin, stdout, trace, stderr] = child.stdio as unknown as [
    Writable,
    Readable,
    Readable,
    Readable,
  ];

  type Reason = 'finished' | 'timeout' | 'limit';
  const first: { reason: Reason | null } = { reason: null };
  const stop = (reason: Reason): void => {
    first.reason ??= reason;
    try {
      // From PID 1 this reaches every other process in the container, and never itself.
      process.kill(-1, 'SIGKILL');
    } catch {
      // Nothing was left to stop.
    }
  };
  const reach = (limit: string): void => {
    limits.add(limit);
    stop('limit');
  };
  servers.onLimit = reach;

  // The item may never read its input.
  stdin.on('error', () => undefined);
  stdin.end(invocation.stdin);
  forwardOutput(stdout, 'stdout');
  forwardOutput(stderr, 'stderr');
  forwardTrace(trace, () => reach('trace size'));

  const timer = setTimeout(() => stop('timeout'), spec.timeoutMs);
  const ended = await new Promise<{ code: number | null; signal: string | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      // strace outlives every process it follows. Anything still there escaped it.
      child.once('exit', () => stop('finished'));
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  clearTimeout(timer);
  servers.finish();
  const after = listWorld(true, (limit) => limits.add(limit));
  for (const change of compareTrees(before, after)) report({ type: 'change', ...change });
  for (const limit of [...fullDirectories(), ...groupLimits()]) limits.add(limit);
  report({ type: 'end', ...ended, stopped: first.reason ?? 'finished', limits: [...limits] });
}

function forwardOutput(stream: Readable, name: 'stdout' | 'stderr'): void {
  let room: number = SANDBOX_LIMITS.textBytes;
  stream.on('data', (data: Buffer) => {
    // The rest is read and dropped, so the item never waits for it.
    if (room <= 0) return;
    const text = data.subarray(0, room).toString('latin1');
    room -= text.length;
    report({ type: 'output', stream: name, text });
  });
}

function forwardTrace(stream: Readable, onLimit: () => void): void {
  let rest = '';
  let size = 0;
  stream.setEncoding('latin1');
  stream.on('data', (text: string) => {
    size += text.length;
    if (size > SANDBOX_LIMITS.traceBytes) {
      onLimit();
      return;
    }
    const lines = (rest + text).split('\n');
    rest = lines.pop() ?? '';
    if (lines.length > 0) report({ type: 'trace', lines });
  });
  stream.on('end', () => {
    if (rest !== '') report({ type: 'trace', lines: [rest] });
  });
}

/** Limits of the container itself that the item ran into, from its control group. */
function groupLimits(): string[] {
  const count = (file: string, key: string): number => {
    try {
      const text = readFileSync(`/sys/fs/cgroup/${file}`, 'utf8');
      return Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(text)?.[1] ?? 0);
    } catch {
      return 0; // an older kernel or cgroup version
    }
  };
  const reached: string[] = [];
  if (count('pids.events', 'max') > 0) reached.push('processes');
  if (count('memory.events', 'oom_kill') > 0) reached.push('memory');
  return reached;
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    report({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  },
);
