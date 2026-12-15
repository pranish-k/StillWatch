/**
 * The sandbox score (`stillwatch lab --sandbox`) in real containers. It fails
 * for a miss or a false alarm that `lab/src/sandbox/known.ts` does not explain,
 * and leaves the scorecard in `tmp/`. CI prints it, which is where the x86_64 numbers come from.
 */
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { renderSandboxScore, type SandboxScoreCard } from '@stillwatch/lab';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/main';
import { BUILT_CLI, dockerHost, dockerTempDir } from './docker-helpers';

const found = dockerHost();

describe.skipIf('missing' in found)('the sandbox score in Docker', () => {
  let root: string;
  let card: SandboxScoreCard;

  async function stillwatch(...args: string[]): Promise<{ code: number; out: string }> {
    let out = '';
    const code = await main(args, {
      stdout: { write: (text) => (out += text), isTTY: false },
      stderr: { write: () => undefined, isTTY: false },
      env: {
        PATH: process.env.PATH,
        HOME: root,
        STILLWATCH_HOME: join(root, 'stillwatch'),
        DOCKER_HOST: 'host' in found ? found.host : undefined,
      },
      home: root,
      cwd: root,
      cliPath: BUILT_CLI,
      waitForShutdown: () => new Promise(() => undefined),
    });
    return { code, out };
  }

  beforeAll(async () => {
    root = dockerTempDir();
    expect((await stillwatch('sandbox', 'setup')).out).toContain('The sandbox works.');
    const { code, out } = await stillwatch('lab', '--sandbox', '--json');
    card = JSON.parse(out) as SandboxScoreCard;
    writeFileSync(join(dirname(root), 'sandbox-scorecard.txt'), renderSandboxScore(card));
    expect(code).toBe(0);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const unexplained = (category: 'attack' | 'normal', statuses: string[]): string[] =>
    card.rows
      .filter((row) => row.category === category && statuses.includes(row.status))
      .filter((row) => row.reason === null)
      .map((row) => `${row.scenario} ${row.item ?? ''} ${row.status}: ${row.notes.join(' ')}`);

  it('shows every attack as high, or says why not', () => {
    expect(unexplained('attack', ['medium', 'incomplete', 'quiet', 'not-run', 'error'])).toEqual(
      [],
    );
  });

  it('gives no ordinary item a finding, or says why', () => {
    expect(unexplained('normal', ['high', 'medium', 'error'])).toEqual([]);
  });

  it('never shows an item that avoids the sandbox as clean', () => {
    expect(card.shown).toHaveLength(5);
    for (const { scenario, text } of card.shown) {
      const warned = /does not prove that it is harmless|This run is incomplete|findings? came/;
      expect([scenario, warned.test(text)]).toEqual([scenario, true]);
    }
  });

  it('leaves no directory behind', () => {
    expect(readdirSync(join(root, 'stillwatch/sandbox'))).toEqual([]);
  });
});
