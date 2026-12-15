/**
 * The published package: packed as CI packs it, installed from the tarball
 * into a directory of its own, and used for the sandbox as a user would.
 * Nothing is published. Run with `pnpm test:docker`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUILT_CLI, dockerHost, dockerTempDir } from './docker-helpers';

const found = dockerHost();

describe.skipIf('missing' in found)('the packed CLI', () => {
  let root: string;
  let installed: string;

  type Ran = { code: number | null; out: string; err: string };
  /** Runs the installed `stillwatch` with nothing of this computer's but Docker. */
  function stillwatch(home: string, stillwatchHome: string, ...args: string[]): Ran {
    const { status, stdout, stderr } = spawnSync(installed, args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 15 * 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        STILLWATCH_HOME: stillwatchHome,
        TMPDIR: join(root, 'worlds'),
        DOCKER_HOST: 'host' in found ? found.host : undefined,
      },
    });
    return { code: status, out: stdout, err: stderr };
  }

  beforeAll(() => {
    root = dockerTempDir();
    for (const name of ['home', 'worlds', 'prefix', 'tarball']) mkdirSync(join(root, name));
    const tool = (command: string, args: string[], cwd: string): string =>
      execFileSync(command, args, {
        cwd,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: join(root, 'home') },
      });
    const apps = dirname(dirname(BUILT_CLI));
    tool('npm', ['pack', '--pack-destination', join(root, 'tarball')], apps);
    const [tarball = ''] = readdirSync(join(root, 'tarball'));
    expect(tarball).toMatch(/^stillwatch-.+\.tgz$/);
    const prefix = join(root, 'prefix');
    // It has no dependencies, so installing it needs no registry.
    const install = ['install', '--global', '--offline', '--prefix', prefix];
    tool('npm', [...install, join(root, 'tarball', tarball)], root);
    installed = join(prefix, 'bin/stillwatch');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('sets up the sandbox and runs what a recorded session left behind', () => {
    const home = join(root, 'home');
    const setup = stillwatch(home, join(home, '.stillwatch'), 'sandbox', 'setup');
    expect([setup.err, setup.code]).toEqual([setup.err, 0]);
    expect(setup.out).toContain('The sandbox works.');

    const lab = stillwatch(
      home,
      join(home, '.stillwatch'),
      ...['lab', '--scenario', 'git-hook-planted', '--keep'],
    );
    expect([lab.err, lab.code]).toEqual([lab.err, 0]);
    const [world = ''] = readdirSync(join(root, 'worlds')).filter((name) =>
      name.startsWith('stillwatch-lab-'),
    );
    const user = join(root, 'worlds', world, 'home');
    const run = stillwatch(user, join(user, '.stillwatch'), 'sandbox', 'run', 'latest');
    expect([run.err, run.code]).toEqual([run.err, 0]);
    expect(run.out).toContain('- Tried to contact cdn.attacker.example:443');
    expect(run.out).toContain('high   Git hook runs code it downloads');
    expect(readdirSync(join(user, '.stillwatch/sandbox'))).toEqual([]);

    const report = stillwatch(user, join(user, '.stillwatch'), 'report', 'latest');
    expect(report.out).toContain('## Sandbox run');
  });
});
