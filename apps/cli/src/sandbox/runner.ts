/**
 * Runs one item in the sandbox: writes its private input directory, starts
 * the container that holds the empty network and the container that runs the
 * item, and turns what comes back into a result. Whatever happens, both
 * containers and the directory are gone afterwards.
 */
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Redactor } from '@stillwatch/redaction';
import {
  buildResult,
  makeCanaries,
  NETWORK_READY,
  planInput,
  placedPath,
  planRun,
  readRecords,
  SANDBOX_LIMITS,
  type ScriptContext,
  type SandboxFile,
  type SandboxInput,
  type SandboxItem,
} from '@stillwatch/sandbox';
import { stillwatchPaths, type SandboxRunResult } from '@stillwatch/schema';
import { CliError } from '../args';
import { collect, lastLines, type Docker, type DockerOutput } from './docker';

const NETWORK_START_MS = 30_000;
/** A run directory this old belongs to a run that was killed before it could clean up. */
const STALE_MS = 60 * 60_000;

export type SandboxRunOptions = {
  docker: Docker;
  /** Tag of a built image. */
  image: string;
  stillwatchHome: string;
  item: SandboxItem;
  /** The project's files. Its `.env` and `.git` are replaced by the sandbox's own. */
  project: readonly SandboxFile[];
  /** Scripts in the home directory that the item starts. */
  home?: readonly SandboxFile[];
  /** This computer's home and project directories, for scripts that name them in full. */
  paths?: ScriptContext;
  /** Removes real secrets the item itself may contain from the result. */
  redactor: Redactor;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
};

/** Rejects with a CliError when the sandbox itself fails. What the item does is in the result. */
export async function runInSandbox(options: SandboxRunOptions): Promise<SandboxRunResult> {
  const { docker, image, item, signal, now = Date.now } = options;
  const timeoutMs = options.timeoutMs ?? SANDBOX_LIMITS.timeoutMs;
  const canaries = makeCanaries(randomBytes);
  const input = planOrFail({
    item,
    project: options.project,
    home: options.home ?? [],
    canaries,
    ...(options.paths === undefined ? {} : { paths: options.paths }),
    timeoutMs,
  });
  const id = randomBytes(8).toString('hex');
  const parent = stillwatchPaths(options.stillwatchHome).sandbox;
  const runDir = join(parent, `run-${id}`);
  const inputDir = join(runDir, 'input');
  const plan = planRun({ id, image, inputDir, timeoutMs });

  signal?.throwIfAborted();
  await removeStaleRuns(parent, now());
  let network: Network | null = null;
  try {
    await writeInput(runDir, inputDir, input);
    network = await startNetwork(docker, plan.network, signal);
    const startedAt = now();
    const started = performance.now();
    const run = await runItem(docker, plan.item, timeoutMs, signal);
    signal?.throwIfAborted();
    failIfNeverRan(run.output, inputDir);
    const result = buildResult({
      item: {
        kind: item.kind,
        root: item.root,
        path: item.path,
        entry: item.entry,
        sha256: createHash('sha256').update(item.content).digest('hex'),
      },
      itemPath: placedPath(item),
      image,
      startedAt,
      durationMs: Math.round(performance.now() - started),
      canaries,
      inputs: input.spec.files,
      output: run.output.stdout,
      hostStopped: run.hostStopped,
    });
    return options.redactor.redactJson(result).value;
  } finally {
    await network?.stop();
    await rm(runDir, { recursive: true, force: true });
  }
}

function planOrFail(options: Parameters<typeof planInput>[0]): SandboxInput {
  try {
    return planInput(options);
  } catch (error) {
    if (error instanceof TypeError) throw new CliError(error.message);
    throw error;
  }
}

/**
 * The run directory is private to the user. The directory inside it that is
 * mounted is readable by everyone, because the container's user is not the
 * user on the host, and nobody else can reach it through the private one.
 */
async function writeInput(runDir: string, inputDir: string, input: SandboxInput): Promise<void> {
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await mkdir(inputDir);
  for (const { name, content } of input.files) {
    const path = join(inputDir, name);
    await writeFile(path, content, { flag: 'wx' });
    await chmod(path, 0o444);
  }
  await chmod(inputDir, 0o755);
}

async function removeStaleRuns(parent: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(parent);
  } catch {
    return; // no run yet
  }
  for (const name of names) {
    if (!/^run-[0-9a-f]{16}$/.test(name)) continue;
    const path = join(parent, name);
    const info = await stat(path).catch(() => null);
    if (info !== null && now - info.mtimeMs > STALE_MS) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

type Container = { name: string; args: string[] };
type Network = { stop(): Promise<void> };

async function kill(docker: Docker, name: string): Promise<void> {
  await docker.run(['kill', name], { timeoutMs: 20_000 });
}

async function startNetwork(
  docker: Docker,
  container: Container,
  signal: AbortSignal | undefined,
): Promise<Network> {
  const child = docker.start(container.args);
  child.stdin?.on('error', () => undefined);
  let ready: () => void = () => undefined;
  const isReady = new Promise<'ready'>((resolve) => {
    ready = () => resolve('ready');
  });
  const ended = collect(
    child,
    4096,
    () => undefined,
    (line) => {
      if (line === NETWORK_READY) ready();
    },
  );
  // It is awaited below, but a failure before then must not count as unhandled.
  ended.catch(() => undefined);
  const stop = async (): Promise<void> => {
    // Closing its input ends it. The second way is for a container that hangs.
    child.stdin?.end();
    if (!(await settlesWithin(ended, 10_000))) {
      await kill(docker, container.name);
      await settlesWithin(ended, 10_000);
    }
  };
  const first = await Promise.race([isReady, ended, delay(NETWORK_START_MS), aborted(signal)]);
  if (first === 'ready') return { stop };
  await stop();
  signal?.throwIfAborted();
  const why = first === null ? 'it did not start in time' : lastLines(first.stderr, 5);
  throw new CliError(`Docker could not start the sandbox's network.\n${why}`);
}

async function runItem(
  docker: Docker,
  container: Container,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ output: DockerOutput; hostStopped: 'timeout' | 'limit' | null }> {
  const child: ChildProcess = docker.start(container.args);
  child.stdin?.on('error', () => undefined);
  child.stdin?.end();
  let hostStopped: 'timeout' | 'limit' | null = null;
  const stop = (reason: 'timeout' | 'limit'): void => {
    if (hostStopped !== null) return;
    hostStopped = reason;
    void kill(docker, container.name);
  };
  // The supervisor has its own timer. This one is for when the supervisor is what hangs.
  const timer = setTimeout(() => stop('timeout'), timeoutMs + SANDBOX_LIMITS.hostGraceMs);
  const onAbort = (): void => void kill(docker, container.name);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const output = await collect(child, SANDBOX_LIMITS.reportBytes, () => stop('limit'));
    return { output, hostStopped };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Docker's own failures, such as a missing image, say nothing about the item. */
function failIfNeverRan(output: DockerOutput, inputDir: string): void {
  if (output.code === 0 || readRecords(output.stdout.slice(0, 4096)).records.length > 0) return;
  if (output.code !== null && output.code < 125) return;
  if (output.stderr === '') return;
  const hint = /bind source path does not exist|mounts denied|is not shared/i.test(output.stderr)
    ? ` It cannot see ${inputDir}, so share that folder with Docker's virtual machine, or set STILLWATCH_HOME to a folder that is shared.`
    : '';
  throw new CliError(`Docker could not start the sandbox.${hint}\n${lastLines(output.stderr, 5)}`);
}

function delay(ms: number): Promise<null> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });
}

function aborted(signal: AbortSignal | undefined): Promise<null> {
  return new Promise((resolve) => {
    signal?.addEventListener('abort', () => resolve(null), { once: true });
  });
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const settled = promise.then(
    () => true,
    () => true,
  );
  return (await Promise.race([settled, delay(ms)])) === true;
}
