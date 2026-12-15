import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureDataDirs,
  loadOrCreateConfig,
  readConfig,
  resolveStillwatchHome,
  saveConfig,
} from '../src/config';
import { LiveConfig } from '../src/live-config';
import { memoryLogger } from './fakes';

describe('config', () => {
  let home: string;

  beforeEach(async () => {
    home = join(await mkdtemp(join(tmpdir(), 'sw-config-')), 'home');
  });

  afterEach(async () => {
    await rm(join(home, '..'), { recursive: true, force: true });
  });

  it('resolves the home from the environment or the user home', () => {
    expect(resolveStillwatchHome({ STILLWATCH_HOME: '/tmp/x/../y' })).toBe('/tmp/y');
    expect(resolveStillwatchHome({ STILLWATCH_HOME: '' })).toBe(join(homedir(), '.stillwatch'));
    expect(resolveStillwatchHome({})).toBe(join(homedir(), '.stillwatch'));
  });

  it('creates data directories with mode 0700 and tightens loose ones', async () => {
    await mkdir(join(home, 'logs'), { recursive: true });
    await chmod(join(home, 'logs'), 0o755);
    await chmod(home, 0o755);
    await ensureDataDirs(home);
    for (const dir of ['', 'spool', 'spool/tmp', 'spool/new', 'bin', 'backups', 'run', 'logs']) {
      expect((await stat(join(home, dir))).mode & 0o777).toBe(0o700);
    }
    await ensureDataDirs(home);
  });

  it('creates, reads, and saves config with mode 0600', async () => {
    expect(await readConfig(home)).toBeNull();
    const created = await loadOrCreateConfig(home, 1234);
    expect(created).toMatchObject({ v: 1, port: 7391, retentionDays: 30, createdAt: 1234 });
    expect((await stat(join(home, 'config.json'))).mode & 0o777).toBe(0o600);
    expect(await loadOrCreateConfig(home)).toEqual(created);
    const next = { ...created, port: 8000, retentionDays: 7 };
    await saveConfig(home, next);
    expect(await readConfig(home)).toEqual(next);
    expect((await stat(join(home, 'config.json'))).mode & 0o777).toBe(0o600);
  });

  it('repairs invalid fields and keeps valid ones', async () => {
    const created = await loadOrCreateConfig(home, 1);
    await writeFile(
      join(home, 'config.json'),
      JSON.stringify({ ...created, port: 'x', retentionDays: -3, authSecret: 'short' }),
    );
    const repaired = await loadOrCreateConfig(home);
    expect(repaired.port).toBe(7391);
    expect(repaired.retentionDays).toBe(30);
    expect(repaired.authSecret).not.toBe('short');
    expect(repaired.fingerprintKey).toBe(created.fingerprintKey);
    expect(await readConfig(home)).toEqual(repaired);
  });

  it('starts in watch mode, keeps a valid mode, and repairs an unknown or missing one', async () => {
    const created = await loadOrCreateConfig(home, 1);
    expect(created.mode).toBe('watch');
    await saveConfig(home, { ...created, mode: 'strict' });
    expect((await loadOrCreateConfig(home)).mode).toBe('strict');
    await writeFile(join(home, 'config.json'), JSON.stringify({ ...created, mode: 'off' }));
    expect((await loadOrCreateConfig(home)).mode).toBe('watch');
    const { mode: _dropped, ...older } = created;
    await writeFile(join(home, 'config.json'), JSON.stringify(older));
    expect((await loadOrCreateConfig(home)).mode).toBe('watch');
  });

  it('keeps the mode history, and starts one from now when it is missing or does not end in the mode', async () => {
    const created = await loadOrCreateConfig(home, 1_000);
    expect(created.modeHistory).toEqual([{ mode: 'watch', at: 1_000 }]);
    const history = [
      { mode: 'watch', at: 1_000 },
      { mode: 'guard', at: 2_000 },
    ] as const;
    await saveConfig(home, { ...created, mode: 'guard', modeHistory: [...history] });
    expect((await loadOrCreateConfig(home, 9_000)).modeHistory).toEqual(history);

    // Written before the history existed: earlier calls are not judged by a guessed mode.
    const { modeHistory: _dropped, ...older } = { ...created, mode: 'guard' as const };
    await writeFile(join(home, 'config.json'), JSON.stringify(older));
    expect((await loadOrCreateConfig(home, 5_000)).modeHistory).toEqual([
      { mode: 'guard', at: 5_000 },
    ]);
    // Repaired on disk, so the start of the history stays put.
    expect((await loadOrCreateConfig(home, 7_000)).modeHistory).toEqual([
      { mode: 'guard', at: 5_000 },
    ]);

    // Bad entries are dropped; a mode edited by hand starts from now.
    await writeFile(
      join(home, 'config.json'),
      JSON.stringify({
        ...created,
        mode: 'strict',
        modeHistory: [{ mode: 'guard', at: 2_000 }, { mode: 'off', at: 3_000 }, 'x', { at: -1 }],
      }),
    );
    expect((await loadOrCreateConfig(home, 8_000)).modeHistory).toEqual([
      { mode: 'guard', at: 2_000 },
      { mode: 'strict', at: 8_000 },
    ]);
  });

  it('throws on a corrupt file and never overwrites it', async () => {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'config.json'), '{not json');
    await expect(readConfig(home)).rejects.toThrow(/not valid JSON/);
    await expect(loadOrCreateConfig(home)).rejects.toThrow(/not valid JSON/);
    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe('{not json');
  });

  it('creates one config under concurrent first use', async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => loadOrCreateConfig(home)));
    for (const r of results) expect(r.authSecret).toBe(results[0]?.authSecret);
  });
});

describe('LiveConfig', () => {
  let home: string;

  beforeEach(async () => {
    home = join(await mkdtemp(join(tmpdir(), 'sw-live-')), 'home');
  });

  afterEach(async () => {
    await rm(join(home, '..'), { recursive: true, force: true });
  });

  it('follows changes to config.json and keeps the last good config when it breaks', async () => {
    const created = await loadOrCreateConfig(home, 1);
    const logger = memoryLogger();
    const live = new LiveConfig(home, created, logger);
    expect((await live.current()).mode).toBe('watch');
    await saveConfig(home, { ...created, mode: 'guard' });
    expect((await live.current()).mode).toBe('guard');
    await writeFile(join(home, 'config.json'), '{ "mode": ');
    expect((await live.current()).mode).toBe('guard');
    expect(logger.lines.some((l) => l.message.startsWith('config could not be read'))).toBe(true);
    await saveConfig(home, { ...created, mode: 'strict' });
    expect((await live.current()).mode).toBe('strict');
    await rm(join(home, 'config.json'));
    expect((await live.current()).mode).toBe('strict');
  });

  it('reads the file again only when it changed', async () => {
    const created = await loadOrCreateConfig(home, 1);
    const live = new LiveConfig(home, created, memoryLogger());
    const first = await live.current();
    expect(await live.current()).toBe(first);
  });
});
