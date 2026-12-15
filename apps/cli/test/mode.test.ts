import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type CliDeps } from '../src/main';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stillwatch-mode-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function makeFile(path: string, text: string, mode = 0o644): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  await chmod(path, mode);
  return path;
}

function paths() {
  const home = join(root, 'home');
  const swHome = join(home, '.stillwatch');
  return {
    home,
    swHome,
    bin: join(root, 'bin'),
    config: join(swHome, 'config.json'),
    settings: join(home, '.claude', 'settings.json'),
    backups: join(swHome, 'backups'),
  };
}

/** A stand-in `claude` on PATH that reports `version`. */
async function fakeClaude(version: string): Promise<void> {
  await makeFile(
    join(paths().bin, 'claude'),
    `#!/bin/sh\necho "${version} (Claude Code)"\n`,
    0o755,
  );
}

type Run = { code: number; out: string; err: string; prompts: string[] };

async function run(args: string[], options: { tty?: boolean; answer?: string } = {}): Promise<Run> {
  const p = paths();
  await mkdir(p.home, { recursive: true });
  let out = '';
  let err = '';
  const prompts: string[] = [];
  const cliPath = join(root, 'dist', 'stillwatch.mjs');
  await makeFile(join(root, 'dist', 'web', 'index.html'), '<!doctype html>');
  await makeFile(cliPath, '// stillwatch\n', 0o755);
  const overrides: Partial<CliDeps> = {
    stdout: { write: (text) => (out += text), isTTY: false },
    stderr: { write: (text) => (err += text), isTTY: false },
    stdinIsTTY: options.tty === true,
    prompt: (question) => {
      prompts.push(question);
      return Promise.resolve(options.answer ?? '');
    },
    env: { HOME: p.home, STILLWATCH_HOME: p.swHome, PATH: p.bin },
    home: p.home,
    cwd: p.home,
    execPath: process.execPath,
    cliPath,
  };
  const code = await main(args, overrides);
  return { code, out, err, prompts };
}

type Handler = { type: string; url?: string; timeout?: number; onFailure?: string };
type Settings = { hooks: Record<string, { matcher?: string; hooks: Handler[] }[]> };

async function settings(): Promise<Settings> {
  return JSON.parse(await readFile(paths().settings, 'utf8')) as Settings;
}

async function guardHandlers(): Promise<Handler[]> {
  const pre = (await settings()).hooks.PreToolUse ?? [];
  return pre.flatMap((g) => g.hooks).filter((h) => h.type === 'http');
}

async function configMode(): Promise<string> {
  return (JSON.parse(await readFile(paths().config, 'utf8')) as { mode: string }).mode;
}

/** The modes in config.json's history, oldest first, and whether their times only go forward. */
async function modeHistory(): Promise<{ modes: string[]; ordered: boolean }> {
  const config = JSON.parse(await readFile(paths().config, 'utf8')) as {
    modeHistory: { mode: string; at: number }[];
  };
  const times = config.modeHistory.map((c) => c.at);
  return {
    modes: config.modeHistory.map((c) => c.mode),
    ordered: times.every((t, i) => i === 0 || t >= (times[i - 1] ?? 0)),
  };
}

async function install(): Promise<void> {
  const result = await run(['install', '--no-start']);
  expect(result.code, result.err).toBe(0);
}

describe('stillwatch mode', () => {
  it('shows watch mode on a fresh install, with no guard hook', async () => {
    await install();
    const result = await run(['mode']);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Mode\s+watch/);
    expect(result.out).toContain('never asks about or stops a call');
    expect(result.out).toContain('No guard hook in ~/.claude/settings.json.');
    expect(await guardHandlers()).toEqual([]);
  });

  it('switches to guard: adds the hook with a backup, and records the mode', async () => {
    await install();
    const before = await readFile(paths().settings, 'utf8');
    const result = await run(['mode', 'guard']);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('Stillwatch is now in guard mode.');
    expect(result.out).toMatch(/Settings\s+added the guard hook in ~\/\.claude\/settings\.json/);
    expect(result.err).toContain(
      'The collector is not running, so the guard lets every call through',
    );
    expect(await configMode()).toBe('guard');
    const port = (JSON.parse(await readFile(paths().config, 'utf8')) as { port: number }).port;
    expect(await guardHandlers()).toEqual([
      { type: 'http', url: `http://127.0.0.1:${String(port)}/hook/pre-tool-use`, timeout: 2 },
    ]);
    const backups = await readdir(paths().backups);
    const contents = await Promise.all(
      backups.map((name) => readFile(join(paths().backups, name), 'utf8')),
    );
    expect(contents).toContain(before);
    expect((await run(['mode'])).out).toContain('Guard hook installed in ~/.claude/settings.json.');
  });

  it('is idempotent: setting the same mode again changes nothing', async () => {
    await install();
    await run(['mode', 'guard']);
    const text = await readFile(paths().settings, 'utf8');
    const backups = await readdir(paths().backups);
    const again = await run(['mode', 'guard']);
    expect(again.out).toContain('Stillwatch is already in guard mode.');
    expect(await readFile(paths().settings, 'utf8')).toBe(text);
    expect(await readdir(paths().backups)).toEqual(backups);
  });

  it('goes back to watch, removing the hook and leaving the capture hooks', async () => {
    await install();
    const installed = await readFile(paths().settings, 'utf8');
    await run(['mode', 'guard']);
    const result = await run(['mode', 'watch']);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Settings\s+removed the guard hook/);
    expect(await readFile(paths().settings, 'utf8')).toBe(installed);
    expect(await configMode()).toBe('watch');
    // Each change is kept with its time, so analysis knows the mode of every call.
    await run(['mode', 'watch']);
    expect(await modeHistory()).toEqual({ modes: ['watch', 'guard', 'watch'], ordered: true });
  });

  it('refuses an unknown mode and extra arguments', async () => {
    await install();
    const unknown = await run(['mode', 'off']);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("unknown mode 'off'; use watch, guard, or strict");
    expect((await run(['mode', 'guard', 'strict'])).code).toBe(2);
    expect(await configMode()).toBe('watch');
  });

  it('refuses to guard when Stillwatch is not installed', async () => {
    const result = await run(['mode', 'guard']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Stillwatch is not installed, so there is nothing to guard.');
  });

  it('warns when the hook in settings does not match the mode', async () => {
    await install();
    await run(['mode', 'guard']);
    const text = await readFile(paths().settings, 'utf8');
    const s = JSON.parse(text) as Settings;
    s.hooks.PreToolUse = (s.hooks.PreToolUse ?? []).filter((g) =>
      g.hooks.every((h) => h.type !== 'http'),
    );
    await writeFile(paths().settings, JSON.stringify(s, null, 2));
    const shown = await run(['mode']);
    expect(shown.err).toContain('does not match guard mode (found: none)');
    const status = await run(['status']);
    expect(status.out).toMatch(/Mode\s+guard, but the guard hook does not match \(found: none\)/);
    expect(status.out).toContain("Run 'stillwatch mode guard' to fix it.");
    await run(['mode', 'guard']);
    expect(await guardHandlers()).toHaveLength(1);
  });

  it('refuses to edit settings it cannot read, and changes nothing', async () => {
    await install();
    await writeFile(paths().settings, '{ "hooks": ');
    const result = await run(['mode', 'guard']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Nothing was changed.');
    expect(await readFile(paths().settings, 'utf8')).toBe('{ "hooks": ');
    expect(await configMode()).toBe('watch');
  });
});

describe('stillwatch mode strict', () => {
  it('needs --yes when there is no terminal to ask on', async () => {
    await install();
    await fakeClaude('2.1.347');
    const result = await run(['mode', 'strict']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Rerun with --yes. The mode was not changed.');
    expect(await configMode()).toBe('watch');
  });

  it('switches with --yes, adding a hook that blocks when the collector cannot answer', async () => {
    await install();
    await fakeClaude('2.1.347');
    const result = await run(['mode', 'strict', '--yes']);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('Stillwatch is now in strict mode.');
    expect(result.err).toContain('guarded calls are blocked until it starts');
    expect(await configMode()).toBe('strict');
    expect((await guardHandlers())[0]).toMatchObject({ onFailure: 'block', timeout: 2 });
  });

  it("asks the user to type 'strict' on a terminal, and cancels on anything else", async () => {
    await install();
    await fakeClaude('2.1.347');
    const no = await run(['mode', 'strict'], { tty: true, answer: 'yes' });
    expect(no.code).toBe(1);
    expect(no.prompts).toEqual(["Type 'strict' to switch to strict mode: "]);
    expect(no.out).toContain('Cancelled. The mode was not changed.');
    expect(await configMode()).toBe('watch');
    expect(await guardHandlers()).toEqual([]);

    const yes = await run(['mode', 'strict'], { tty: true, answer: 'strict\n' });
    expect(yes.code).toBe(0);
    expect(await configMode()).toBe('strict');
  });

  it('refuses when Claude Code is older than 2.1.295, and says why', async () => {
    await install();
    await fakeClaude('2.1.294');
    const result = await run(['mode', 'strict', '--yes']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Claude Code 2.1.294 is older than 2.1.295.');
    expect(result.err).toContain('older versions let a call through when the guard cannot answer');
    expect(await configMode()).toBe('watch');
    expect(await guardHandlers()).toEqual([]);
  });

  it('refuses when Claude Code is not on PATH', async () => {
    await install();
    const result = await run(['mode', 'strict', '--yes']);
    expect(result.code).toBe(1);
    expect(result.err).toContain('Claude Code was not found on PATH');
  });

  it('steps down from strict to guard, dropping the block-on-failure setting', async () => {
    await install();
    await fakeClaude('2.1.400');
    await run(['mode', 'strict', '--yes']);
    expect((await run(['mode', 'guard'])).code).toBe(0);
    expect(await guardHandlers()).toEqual([
      expect.not.objectContaining({ onFailure: expect.anything() as unknown }),
    ]);
  });
});

describe('install and uninstall with a mode', () => {
  it('install keeps the mode and its hook', async () => {
    await install();
    await run(['mode', 'guard']);
    const again = await run(['install', '--no-start']);
    expect(again.code).toBe(0);
    expect(again.out).toMatch(/Mode\s+guard/);
    expect(await configMode()).toBe('guard');
    expect(await guardHandlers()).toHaveLength(1);
  });

  it('install restores a guard hook removed by hand', async () => {
    await install();
    await run(['mode', 'guard']);
    const s = await settings();
    s.hooks.PreToolUse = (s.hooks.PreToolUse ?? []).filter((g) =>
      g.hooks.every((h) => h.type !== 'http'),
    );
    await writeFile(paths().settings, JSON.stringify(s));
    await run(['install', '--no-start']);
    expect(await guardHandlers()).toHaveLength(1);
  });

  it('uninstall removes the guard hook and goes back to watch', async () => {
    await makeFile(paths().settings, JSON.stringify({ model: 'opus' }));
    await install();
    await fakeClaude('2.1.347');
    await run(['mode', 'strict', '--yes']);
    const result = await run(['uninstall']);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain('guard hook');
    expect(JSON.parse(await readFile(paths().settings, 'utf8'))).toEqual({ model: 'opus' });
    expect(await configMode()).toBe('watch');
    expect((await modeHistory()).modes).toEqual(['watch', 'strict', 'watch']);
  });
});
