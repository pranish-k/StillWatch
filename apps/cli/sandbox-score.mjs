// `pnpm benchmark:sandbox`: builds the sandbox image if needed and prints the
// sandbox score, with a data directory inside the repository, so that the
// user's own ~/.stillwatch is never touched. Arguments go to `stillwatch lab`.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./dist/stillwatch.mjs', import.meta.url));
const STILLWATCH_HOME = fileURLToPath(new URL('../../tmp/sandbox-home', import.meta.url));

for (const args of [
  ['sandbox', 'setup'],
  ['lab', '--sandbox', ...process.argv.slice(2)],
]) {
  // Standard output is for the score alone, so that it can be sent to a file.
  const stdout = args[0] === 'lab' ? 'inherit' : process.stderr.fd;
  const { status } = spawnSync(process.execPath, [cli, ...args], {
    stdio: ['ignore', stdout, 'inherit'],
    env: { ...process.env, STILLWATCH_HOME },
  });
  if (status !== 0) process.exit(status ?? 1);
}
