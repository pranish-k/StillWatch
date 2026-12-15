/** `stillwatch lab --sandbox` without Docker: its options and its errors. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/main';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stillwatch-cli-score-')));
  mkdirSync(join(root, 'bin'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function lab(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await main(['lab', ...args], {
    stdout: { write: (text) => (out += text), isTTY: false },
    stderr: { write: (text) => (err += text), isTTY: false },
    // An empty PATH, so that no Docker is found.
    env: { HOME: root, STILLWATCH_HOME: join(root, '.stillwatch'), PATH: join(root, 'bin') },
    home: root,
    cwd: root,
  });
  return { code, out, err };
}

describe('stillwatch lab --sandbox', () => {
  it('says that it needs Docker', async () => {
    const { code, out, err } = await lab('--sandbox', '--scenario', 'everyday-husky');
    expect([code, out]).toEqual([1, '']);
    expect(err).toContain("The sandbox needs Docker, and 'docker' was not found on PATH.");
  });

  it('refuses options of the other lab runs, and unknown scenarios', async () => {
    for (const other of ['--benchmark', '--keep']) {
      const { code, err } = await lab('--sandbox', other);
      expect([other, code]).toEqual([other, 2]);
      expect(err).toContain('--sandbox cannot be combined with --benchmark or --keep');
    }
    const unknown = await lab('--sandbox', '--scenario', 'nope');
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("unknown scenario 'nope'");
  });
});
