/**
 * `stillwatch lab --sandbox`: the sandbox score. The lab plays each scenario in
 * a temporary home, and this runs the real `sandbox run` command on its session.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { stillwatchPaths } from '@stillwatch/schema';
import type { SandboxScoreOptions } from '@stillwatch/lab';
import { CliError } from '../args';
import { stillwatchHome } from '../common';
import { createContext, type Ctx } from '../output';
import { checkDocker, dockerAddress, findDocker } from '../sandbox/docker';
import { imageDir, imageExists, imageTag } from '../sandbox/image';
import { sandboxCommand } from './sandbox';

/** An item in the list `sandbox run` prints, with why it was skipped. */
const SKIPPED = /^ +\d+ {2}(.+), [^,]+ - skipped: (.+)$/;

export async function sandboxScoreCommand(
  ctx: Ctx,
  scenarios: string[],
  json: boolean,
): Promise<number> {
  const { deps } = ctx;
  const docker = await findDocker(deps.env, deps.platform);
  await checkDocker(docker);
  if (!(await imageExists(docker, await imageTag(imageDir(deps.cliPath))))) {
    throw new CliError("The sandbox image is not built yet. Run 'stillwatch sandbox setup' first.");
  }
  // The scenarios have homes of their own, where Docker would not find its settings.
  const address = await dockerAddress(docker, deps.env);
  // Next to real runs, because that is a place Docker can already see.
  const parent = stillwatchPaths(stillwatchHome(ctx)).sandbox;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, 'score-'));
  const bin = join(root, 'bin');
  const crontabFile = join(bin, 'crontab.txt');
  const stopped = deps.waitForShutdown();
  const controller = new AbortController();
  void stopped.then(() => controller.abort());

  const run: SandboxScoreOptions['run'] = async (session) => {
    if (session.crontab === null) await rm(crontabFile, { force: true });
    else await writeFile(crontabFile, session.crontab);
    let text = '';
    const quiet = { write: () => undefined, isTTY: false };
    const inner = createContext({
      ...deps,
      stdout: { write: (part) => (text += part), isTTY: false },
      stderr: quiet,
      env: {
        // First on PATH, so that the user's crontab is never read.
        PATH: `${bin}${delimiter}${deps.env.PATH ?? ''}`,
        HOME: session.home,
        STILLWATCH_HOME: session.stillwatchHome,
        DOCKER_HOST: address,
      },
      home: session.home,
      cwd: session.home,
      waitForShutdown: () => stopped,
    });
    await sandboxCommand(inner, ['run', session.id]);
    const skipped = text.split('\n').flatMap((line) => {
      const [, item, reason] = SKIPPED.exec(line) ?? [];
      return item === undefined || reason === undefined ? [] : [{ item, reason }];
    });
    return { text, skipped };
  };

  try {
    await mkdir(bin);
    await writeFile(join(bin, 'crontab'), '#!/bin/sh\nexec cat "$(dirname "$0")/crontab.txt"\n', {
      mode: 0o755,
    });
    const card = await deps.lab.runSandboxScore({
      run,
      scenarios,
      tempRoot: root,
      signal: controller.signal,
      log: (line) => {
        if (!json) ctx.err(`  ${line}`);
      },
    });
    if (!json) ctx.err('');
    ctx.out(
      json
        ? JSON.stringify(card, null, 2)
        : deps.lab.renderSandboxScore(card, { color: ctx.color }),
    );
    // Misses and false alarms are the measurement. Only a scenario that cannot run fails.
    return card.rows.some((row) => row.status === 'error') ? 1 : 0;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    ctx.err('Stopped. Nothing was left running.');
    return 130;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
