/**
 * The sandbox image. Its tag is a hash of the files it is built from, which
 * ship in the npm package, so any change to them means a new image and an
 * old one is never used by mistake.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DOCKER_LABEL, IMAGE_REPOSITORY } from '@stillwatch/sandbox';
import { CliError } from '../args';
import { lastLines, type Docker } from './docker';

const IMAGE_FILES = ['Dockerfile', 'supervisor.mjs'] as const;
const BUILD_TIMEOUT_MS = 20 * 60_000;

/** The image's build context, next to the bundled CLI. */
export function imageDir(cliPath: string): string {
  return join(dirname(cliPath), 'sandbox');
}

export async function imageTag(dir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const name of IMAGE_FILES) {
    try {
      const content = await readFile(join(dir, name));
      hash.update(`${name} ${content.length}\n`).update(content);
    } catch {
      throw new CliError(
        'This build of Stillwatch is missing its sandbox image files. Reinstall it.',
      );
    }
  }
  return `${IMAGE_REPOSITORY}:${hash.digest('hex').slice(0, 12)}`;
}

export async function imageExists(docker: Docker, image: string): Promise<boolean> {
  return (await docker.run(['image', 'inspect', '--format', '{{.Id}}', image])).code === 0;
}

export async function buildImage(
  docker: Docker,
  image: string,
  dir: string,
  options: { signal?: AbortSignal; onStep: (line: string) => void },
): Promise<void> {
  const { signal, onStep } = options;
  // Docker is replacing its first builder with the buildx plugin. Either one will do.
  const hasBuildx = (await docker.run(['buildx', 'version'])).code === 0;
  const { code, stderr } = await docker.run(
    [
      ...(hasBuildx ? ['buildx', 'build', '--load', '--progress', 'plain'] : ['build']),
      ...['--tag', image],
      ...['--label', `${DOCKER_LABEL}=image`],
      ...['--file', join(dir, 'Dockerfile')],
      dir,
    ],
    {
      timeoutMs: BUILD_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
      onLine: (line) => {
        if (/^(?:Step \d+\/\d+ |#\d+ \[)/.test(line)) onStep(line);
      },
    },
  );
  if (code === 0) return;
  if (!hasBuildx && /buildx|buildkit|unknown command/i.test(stderr)) {
    throw new CliError(
      `This Docker cannot build images, because its builder, the buildx plugin, is missing. ${
        docker.platform === 'darwin'
          ? "Run 'brew install docker-buildx' and follow what it prints"
          : "Install your distribution's docker-buildx-plugin package"
      }, then run 'stillwatch sandbox setup' again.`,
    );
  }
  throw new CliError(
    `Docker could not build the sandbox image. Building needs the network once, for Docker Hub and snapshot.debian.org.\n${lastLines(stderr, 12)}`,
  );
}

/** Removes images built by earlier versions. Failing to is harmless. */
export async function removeOldImages(docker: Docker, current: string): Promise<number> {
  const { stdout } = await docker.run(['image', 'ls', '--format', '{{.Tag}}', IMAGE_REPOSITORY]);
  let removed = 0;
  for (const tag of stdout.split('\n')) {
    const image = `${IMAGE_REPOSITORY}:${tag}`;
    if (!/^[\w.-]+$/.test(tag) || tag === '<none>' || image === current) continue;
    if ((await docker.run(['image', 'rm', image])).code === 0) removed++;
  }
  return removed;
}
