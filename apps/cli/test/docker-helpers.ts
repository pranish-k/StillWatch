/** Finds Docker for the integration tests without giving them the real home directory. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
/** The built CLI. The image is made from the files next to it, the ones that are published. */
export const BUILT_CLI = join(REPO, 'apps/cli/dist/stillwatch.mjs');

/** The address of a Docker that answers, or why there is none. */
export function dockerHost(): { host: string } | { missing: string } {
  const docker = (...args: string[]): string =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  try {
    docker('version', '--format', '{{.Server.Version}}');
    const host =
      process.env.DOCKER_HOST ??
      docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
    return existsSync(join(REPO, 'apps/cli/dist/sandbox/Dockerfile'))
      ? { host }
      : { missing: "the CLI is not built; run 'pnpm test:docker'" };
  } catch {
    return { missing: 'Docker was not found or does not answer' };
  }
}

/**
 * A temporary directory inside the repository (and ignored by git), because
 * Docker's virtual machine on macOS usually cannot see the system's own one.
 */
export function dockerTempDir(): string {
  const parent = join(REPO, 'tmp');
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, 'docker-test-'));
}
