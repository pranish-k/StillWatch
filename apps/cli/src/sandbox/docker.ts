/**
 * Every `docker` process the CLI starts. Arguments are arrays, never a shell
 * line, and no part of an item is in them. Docker's own messages are
 * cleaned, because they can repeat text from a container.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { CliError } from '../args';
import { findExecutable } from '../fsutil';
import { clean } from '../output';

export type DockerOutput = {
  code: number | null;
  stdout: string;
  /** The end of standard error, safe to print. */
  stderr: string;
};

export type Docker = {
  readonly platform: NodeJS.Platform;
  start(args: readonly string[]): ChildProcess;
  /** Runs a short command to its end. Never rejects for a failing command, only for an abort. */
  run(
    args: readonly string[],
    options?: { timeoutMs?: number; signal?: AbortSignal; onLine?: (line: string) => void },
  ): Promise<DockerOutput>;
};

const INSTALL_HINT: Partial<Record<NodeJS.Platform, string>> = {
  darwin:
    "Install Docker Desktop (https://docs.docker.com/desktop), or run 'brew install colima docker' and then 'colima start'.",
  linux: 'Install Docker Engine: https://docs.docker.com/engine/install',
};

/** The `docker` found on PATH, or a CliError that says how to get one. */
export async function findDocker(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): Promise<Docker> {
  const binary = await findExecutable('docker', env.PATH);
  if (binary === null) {
    throw new CliError(
      `The sandbox needs Docker, and 'docker' was not found on PATH. ${INSTALL_HINT[platform] ?? ''}`.trim(),
    );
  }
  const start = (args: readonly string[]): ChildProcess =>
    spawn(binary, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so Ctrl-C reaches Stillwatch only, which then cleans up.
      detached: true,
    });
  return {
    platform,
    start,
    run: async (args, { timeoutMs = 60_000, signal, onLine } = {}) => {
      signal?.throwIfAborted();
      const child = start(args);
      child.stdin?.on('error', () => undefined);
      child.stdin?.end();
      const stop = (): void => {
        child.kill('SIGTERM');
      };
      const timer = setTimeout(stop, timeoutMs);
      signal?.addEventListener('abort', stop, { once: true });
      try {
        const output = await collect(child, 1024 * 1024, () => undefined, onLine);
        signal?.throwIfAborted();
        return { ...output, stdout: output.stdout.trim() };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
    },
  };
}

const MAX_STDERR = 8000;

/** Reads a process to its end. Standard output past `maxBytes` is dropped and `onLimit` called. */
export function collect(
  child: ChildProcess,
  maxBytes: number,
  onLimit: () => void,
  onLine?: (line: string) => void,
): Promise<DockerOutput> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    const rest = { stdout: '', stderr: '' };
    const lines = (stream: 'stdout' | 'stderr', text: string): void => {
      if (onLine === undefined) return;
      const parts = (rest[stream] + text).split('\n');
      rest[stream] = parts.pop() ?? '';
      for (const line of parts) onLine(clean(line));
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
      else onLimit();
      lines('stdout', chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR);
      lines('stderr', chunk.toString('utf8'));
    });
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(chunks).toString('utf8'),
        stderr: stderr.trim().split('\n').map(clean).join('\n'),
      });
    });
  });
}

/** Fails with a clear message unless Docker runs and can run Linux containers. */
export async function checkDocker(docker: Docker, signal?: AbortSignal): Promise<string> {
  const { code, stdout, stderr } = await docker.run(
    ['version', '--format', '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}'],
    { timeoutMs: 20_000, ...(signal === undefined ? {} : { signal }) },
  );
  if (code !== 0) {
    const start =
      docker.platform === 'darwin'
        ? "Start Docker Desktop, or run 'colima start'"
        : "Start it, for example with 'sudo systemctl start docker', and check that you may use it";
    throw new CliError(
      `Docker is installed but does not answer. ${start}, then try again.\n${lastLines(stderr, 3)}`.trim(),
    );
  }
  if (!stdout.includes(' linux/')) {
    throw new CliError(
      `The sandbox needs Docker with Linux containers, and this one is ${clean(stdout)}.`,
    );
  }
  return clean(stdout);
}

/** Where this Docker listens, for a run whose home directory has none of Docker's own settings. */
export async function dockerAddress(
  docker: Docker,
  env: Record<string, string | undefined>,
): Promise<string> {
  if (env.DOCKER_HOST !== undefined && env.DOCKER_HOST !== '') return env.DOCKER_HOST;
  const format = '{{.Endpoints.docker.Host}}';
  const { code, stdout, stderr } = await docker.run(['context', 'inspect', '--format', format]);
  if (code !== 0 || stdout === '') {
    throw new CliError(`Docker does not say where it listens.\n${lastLines(stderr, 3)}`.trim());
  }
  return stdout;
}

export function lastLines(text: string, count: number): string {
  return text
    .split('\n')
    .slice(-count)
    .map((line) => `  ${line}`)
    .join('\n');
}
