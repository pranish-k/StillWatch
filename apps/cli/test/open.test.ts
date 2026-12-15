import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as collector from '@stillwatch/collector';
import { LOGIN_QUERY_PARAM } from '@stillwatch/schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openUrlWith } from '../src/deps';
import { main } from '../src/main';

const PORT = 45_678;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stillwatch-open-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Runs `stillwatch open` against a collector that seems to run, with a stand-in browser opener. */
async function open(args: string[], openUrl: (url: string) => Promise<void>) {
  let out = '';
  let err = '';
  const opened: string[] = [];
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const code = await main(['open', ...args], {
    stdout: { write: (text) => (out += text), isTTY: false },
    stderr: { write: (text) => (err += text), isTTY: false },
    env: { HOME: home, STILLWATCH_HOME: join(home, '.stillwatch') },
    home,
    cwd: home,
    collector: {
      ...collector,
      collectorStatus: () => Promise.resolve({ running: true, pid: 1, port: PORT }),
    },
    openUrl: (url) => {
      opened.push(url);
      return openUrl(url);
    },
  });
  return { code, out, err, opened };
}

describe('stillwatch open', () => {
  it('does not print the link that the default browser uses up', async () => {
    const { code, out, opened } = await open([], () => Promise.resolve());
    expect(code).toBe(0);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain(`${ORIGIN}/?${LOGIN_QUERY_PARAM}=`);
    expect(out).toContain(`Opening the dashboard in your default browser: ${ORIGIN}\n`);
    expect(out).toContain('stillwatch open --no-browser');
    expect(out).not.toContain(`${LOGIN_QUERY_PARAM}=`);
  });

  it('prints an unused link with --no-browser', async () => {
    const { code, out, opened } = await open(['--no-browser'], () => Promise.resolve());
    expect(code).toBe(0);
    expect(opened).toEqual([]);
    expect(out).toContain(`Dashboard: ${ORIGIN}/?${LOGIN_QUERY_PARAM}=`);
    expect(out).toContain('The link signs you in once and expires in 2 minutes.');
  });

  it('prints the link when no browser could be opened', async () => {
    const { code, out, err, opened } = await open([], () => Promise.reject(new Error('no opener')));
    expect(code).toBe(0);
    expect(err).toContain('Could not open a browser (no opener). Open the link below.');
    expect(out).toContain(`Dashboard: ${opened[0] ?? 'missing'}\n`);
    expect(out).not.toContain('Opening the dashboard');
  });
});

describe('openUrlWith', () => {
  /** Puts a stand-in `xdg-open` on PATH, so no real browser starts. */
  async function fakeOpener(script: string): Promise<void> {
    const bin = join(root, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'xdg-open'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', bin);
  }

  it('passes the address as one argument', async () => {
    const file = join(root, 'args');
    await fakeOpener(`echo "$#:$1" > '${file}'`);
    await openUrlWith('linux', `${ORIGIN}/?a=1&b=$(x)`);
    expect(await readFile(file, 'utf8')).toBe(`1:${ORIGIN}/?a=1&b=$(x)\n`);
  });

  it('fails when the opener reports a failure', async () => {
    await fakeOpener('exit 3');
    await expect(openUrlWith('linux', ORIGIN)).rejects.toThrow('xdg-open failed');
  });

  it('fails when there is no opener', async () => {
    vi.stubEnv('PATH', join(root, 'empty'));
    await expect(openUrlWith('linux', ORIGIN)).rejects.toThrow();
    await expect(openUrlWith('win32', ORIGIN)).rejects.toThrow('no browser opener');
  });
});
