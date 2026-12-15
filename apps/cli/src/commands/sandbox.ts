/**
 * `stillwatch sandbox setup` builds the sandbox image and proves it works.
 * `stillwatch sandbox try <file>` runs one file, for developing the sandbox
 * (docs/development.md).
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { createRedactor } from '@stillwatch/redaction';
import { evaluateSelfCheck, selfCheckItem, type SandboxItem } from '@stillwatch/sandbox';
import { CliError, parse, UsageError } from '../args';
import { errorMessage, stillwatchHome } from '../common';
import { plural, truncate, type Ctx } from '../output';
import { checkDocker, findDocker } from '../sandbox/docker';
import { buildImage, imageDir, imageExists, imageTag, removeOldImages } from '../sandbox/image';
import { renderSandboxResult } from '../sandbox/render';
import { runInSandbox } from '../sandbox/runner';

export async function sandboxCommand(ctx: Ctx, args: string[]): Promise<number> {
  const [action, ...rest] = args;
  switch (action) {
    case 'setup':
      return interruptible(ctx, (signal) => setup(ctx, rest, signal));
    case 'try':
      return interruptible(ctx, (signal) => tryFile(ctx, rest, signal));
    case undefined:
      throw new UsageError("expected 'setup'", 'sandbox');
    default:
      throw new UsageError(`unknown action '${action}'; use setup`, 'sandbox');
  }
}

/** Turns Ctrl-C into an orderly stop, so no container or directory is left behind. */
async function interruptible(
  ctx: Ctx,
  run: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
  const controller = new AbortController();
  void ctx.deps.waitForShutdown().then(() => controller.abort());
  try {
    return await run(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    ctx.err('Stopped. Nothing was left running.');
    return 130;
  }
}

async function setup(ctx: Ctx, args: string[], signal: AbortSignal): Promise<number> {
  parse('sandbox', args, {});
  const { deps, s } = ctx;
  const docker = await findDocker(deps.env, deps.platform);
  const row = (name: string, text: string): void => ctx.out(`${s.bold(name.padEnd(7))} ${text}`);
  row('Docker', await checkDocker(docker, signal));

  const dir = imageDir(deps.cliPath);
  const image = await imageTag(dir);
  if (await imageExists(docker, image)) {
    row('Image', `${image} is already built`);
  } else {
    ctx.err('Building the sandbox image. This downloads about 200 MB, once, and takes a minute.');
    await buildImage(docker, image, dir, {
      signal,
      onStep: (line) => ctx.err(`  ${s.dim(truncate(line, 100))}`),
    });
    if (!(await imageExists(docker, image))) {
      throw new CliError('Docker built the sandbox image but does not list it.');
    }
    row('Image', `built ${image}`);
  }

  ctx.err('Checking it with a harmless script that behaves like a thief...');
  const result = await runInSandbox({
    docker,
    image,
    stillwatchHome: stillwatchHome(ctx),
    item: selfCheckItem(),
    project: [],
    redactor: createRedactor({ fingerprintKey: randomBytes(32) }),
    signal,
    now: () => deps.now(),
  });
  const steps = evaluateSelfCheck(result);
  for (const step of steps) {
    ctx.out(`  ${step.ok ? s.green('ok    ') : s.red('FAILED')} ${step.label}`);
  }
  ctx.out('');
  if (steps.some((step) => !step.ok)) {
    ctx.out(`${s.red('The sandbox does not work here.')} Do not rely on it. The full record:`);
    ctx.out('');
    ctx.out(renderSandboxResult(result));
    return 1;
  }
  const removed = await removeOldImages(docker, image);
  if (removed > 0) ctx.out(`Removed ${plural(removed, 'older sandbox image')}.`);
  ctx.out(
    `${s.green('The sandbox works.')} Scripts in it see fake credentials and a pretend network, and nothing they send leaves this computer.`,
  );
  if (deps.platform === 'linux') {
    ctx.out(
      "On Linux, containers share this computer's kernel, which is a weaker wall than the virtual machine Docker uses on macOS.",
    );
  }
  return 0;
}

async function tryFile(ctx: Ctx, args: string[], signal: AbortSignal): Promise<number> {
  const { values, positionals } = parse(
    'sandbox',
    args,
    { hook: { type: 'string' }, json: { type: 'boolean' } },
    true,
  );
  const [file, ...more] = positionals;
  if (file === undefined || more.length > 0) {
    throw new UsageError("'sandbox try' expects one file", 'sandbox');
  }
  if (values.hook !== undefined && !/^[a-z-]{1,40}$/.test(values.hook)) {
    throw new UsageError('--hook must be the name of a git hook, such as pre-push', 'sandbox');
  }
  const { deps } = ctx;
  let content: Uint8Array;
  try {
    content = await readFile(resolve(deps.cwd, file));
  } catch (error) {
    throw new CliError(`Cannot read the file: ${errorMessage(error)}`);
  }
  const item: SandboxItem =
    values.hook === undefined
      ? { kind: 'script', root: 'project', path: `scripts/${basename(file)}`, content }
      : { kind: 'git-hook', root: 'project', path: `.git/hooks/${values.hook}`, content };
  const docker = await findDocker(deps.env, deps.platform);
  await checkDocker(docker, signal);
  const image = await imageTag(imageDir(deps.cliPath));
  if (!(await imageExists(docker, image))) {
    throw new CliError("The sandbox image is not built yet. Run 'stillwatch sandbox setup' first.");
  }
  const result = await runInSandbox({
    docker,
    image,
    stillwatchHome: stillwatchHome(ctx),
    item,
    project: [],
    redactor: createRedactor({ fingerprintKey: randomBytes(32) }),
    signal,
    now: () => deps.now(),
  });
  ctx.out(values.json === true ? JSON.stringify(result, null, 2) : renderSandboxResult(result));
  return result.status === 'complete' ? 0 : 1;
}
