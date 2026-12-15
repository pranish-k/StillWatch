import { expect, it } from 'vitest';
import { isolateGit, makeRepo, snapshot, write } from './helpers';

isolateGit();

it('snapshots a 5,000-file repository with 50 dirty files in under a second', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 5000; i += 1) files[`d${i % 50}/f${i}.txt`] = `line ${i}\n`;
  const root = makeRepo(files);
  for (let i = 0; i < 50; i += 1) write(root, `d${i}/f${i}.txt`, `dirty ${i}\n`);
  await snapshot(root); // warm the git version cache and file system caches
  const snap = await snapshot(root);
  expect(Object.keys(snap.repos[0]!.overlay)).toHaveLength(50);
  console.info(`[git-tracker] 5,000-file snapshot: ${snap.durationMs} ms`);
  expect(snap.durationMs).toBeLessThan(1000);
});
