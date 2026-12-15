// Puts the sandbox image's build context into dist/sandbox: the Dockerfile and
// the supervisor, bundled into one file. `stillwatch sandbox setup` builds the
// image from exactly these files.
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../sandbox/', import.meta.url));

export async function buildSandboxAssets(dist) {
  await mkdir(`${dist}sandbox`, { recursive: true });
  await copyFile(`${source}Dockerfile`, `${dist}sandbox/Dockerfile`);
  await build({
    entryPoints: [`${source}src/supervisor.ts`],
    outfile: `${dist}sandbox/supervisor.mjs`,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    legalComments: 'none',
    logLevel: 'warning',
  });
}
