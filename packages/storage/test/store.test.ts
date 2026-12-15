import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  copyDatabase,
  DB_SCHEMA_VERSION,
  installSqliteWarningFilter,
  openStore,
} from '../src/index';
import { loadSqlite } from '../src/sqlite';
import { MIGRATIONS } from '../src/migrations';
import { ev, item, openTemp, tempDir } from './helpers';

function rawDb(path: string) {
  const { DatabaseSync } = loadSqlite();
  return new DatabaseSync(path);
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

describe('openStore', () => {
  it('creates the schema with the required pragmas', () => {
    const store = openTemp();
    const db = rawDb(store.path);
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: DB_SCHEMA_VERSION });
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('PRAGMA auto_vacuum').get()).toEqual({ auto_vacuum: 2 });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => r.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        'agents',
        'artifacts',
        'domains',
        'mcp_servers',
        'events',
        'file_changes',
        'findings',
        'gaps',
        'links',
        'meta',
        'projects',
        'sessions',
        'snapshots',
      ]),
    );
    db.close();
    expect(MIGRATIONS[MIGRATIONS.length - 1]?.version).toBe(DB_SCHEMA_VERSION);
  });

  it('reopens an existing database without re-running migrations and keeps data', () => {
    const path = join(tempDir(), 'db.sqlite');
    const first = openStore({ path });
    first.insertEvents([
      item(ev('session.start', { source: 'startup', model: null, sessionTitle: null })),
    ]);
    first.close();
    const second = openStore({ path });
    expect(second.counts().events).toBe(1);
    second.close();
  });

  it('upgrades a version 1 database and keeps its sessions', () => {
    const path = join(tempDir(), 'db.sqlite');
    const old = openStore({ path });
    const id = 'before-mcp';
    old.insertEvents([
      item(
        ev(
          'session.start',
          { source: 'startup', model: null, sessionTitle: null },
          { sessionId: id },
        ),
      ),
    ]);
    old.close();
    // Take the file back to what version 1 left behind.
    const raw = rawDb(path);
    raw.exec('DROP TABLE mcp_servers');
    raw.exec('DROP TABLE guard_decisions');
    raw.exec('DROP TABLE guard_checks');
    raw.exec('DROP TABLE session_modes');
    raw.exec('DROP TABLE sandbox_runs');
    raw.exec('PRAGMA user_version = 1');
    raw.close();
    // A reader cannot migrate, so it says what is wrong instead of failing on a missing table.
    expect(() => openStore({ path, readonly: true })).toThrow(/older than/);
    const upgraded = openStore({ path });
    expect(upgraded.counts().events).toBe(1);
    expect(upgraded.getSessionDetail(id)?.mcpServers).toEqual([]);
    expect(upgraded.getSessionDetail(id)?.guard).toEqual({ modes: [], decisions: [] });
    expect(upgraded.getPriorContext(id).knownMcpServers).toEqual([]);
    upgraded.close();
    openStore({ path, readonly: true }).close();
  });

  it('creates the database and its WAL files with mode 0600', () => {
    const dir = tempDir();
    const path = join(dir, 'db.sqlite');
    const store = openStore({ path });
    store.insertEvents([
      item(ev('session.start', { source: null, model: null, sessionTitle: null })),
    ]);
    expect(mode(path)).toBe(0o600);
    for (const suffix of ['-wal', '-shm']) {
      expect(existsSync(path + suffix)).toBe(true);
      expect(mode(path + suffix)).toBe(0o600);
    }
    store.close();
  });

  it('refuses a database newer than this code', () => {
    const path = join(tempDir(), 'db.sqlite');
    openStore({ path }).close();
    const db = rawDb(path);
    db.exec(`PRAGMA user_version = ${String(DB_SCHEMA_VERSION + 1)}`);
    db.close();
    expect(() => openStore({ path })).toThrow(/newer than this Stillwatch supports/);
    expect(() => openStore({ path, readonly: true })).toThrow(/newer/);
  });

  it('opens read-only without migrating and rejects writes', () => {
    const path = join(tempDir(), 'db.sqlite');
    const writer = openStore({ path });
    writer.insertEvents([
      item(ev('session.start', { source: null, model: null, sessionTitle: null })),
    ]);
    writer.close();
    const reader = openStore({ path, readonly: true });
    expect(reader.counts().sessions).toBe(1);
    expect(() =>
      reader.insertEvents([
        item(ev('session.start', { source: null, model: null, sessionTitle: null })),
      ]),
    ).toThrow();
    reader.close();
  });

  it('errors clearly when a read-only open finds an unmigrated database', () => {
    const path = join(tempDir(), 'empty.sqlite');
    rawDb(path).close();
    expect(() => openStore({ path, readonly: true })).toThrow(/older than/);
  });

  it('lets two connections share the database in WAL mode', () => {
    const path = join(tempDir(), 'db.sqlite');
    const a = openStore({ path });
    const b = openStore({ path });
    const reader = openStore({ path, readonly: true });
    a.insertEvents([
      item(
        ev('session.start', { source: null, model: null, sessionTitle: null }, { sessionId: 'a' }),
      ),
    ]);
    b.insertEvents([
      item(
        ev('session.start', { source: null, model: null, sessionTitle: null }, { sessionId: 'b' }),
      ),
    ]);
    expect(a.counts().sessions).toBe(2);
    expect(reader.getSession('b')?.id).toBe('b');
    reader.close();
    a.close();
    b.close();
  });

  it('is safe to close twice', () => {
    const store = openTemp();
    store.close();
    expect(() => {
      store.close();
    }).not.toThrow();
  });
});

describe('installSqliteWarningFilter', () => {
  it('drops only the SQLite ExperimentalWarning and is idempotent', () => {
    const emitWarning = (): unknown => Reflect.get(process, 'emitWarning');
    const original = emitWarning();
    const spy = vi.fn();
    Reflect.set(process, 'emitWarning', spy);
    try {
      installSqliteWarningFilter();
      const once = emitWarning();
      installSqliteWarningFilter();
      expect(emitWarning()).toBe(once);
      process.emitWarning(
        'SQLite is an experimental feature and might change at any time',
        'ExperimentalWarning',
      );
      process.emitWarning('SQLite is an experimental feature', { type: 'ExperimentalWarning' });
      expect(spy).not.toHaveBeenCalled();
      process.emitWarning('Something else is experimental', 'ExperimentalWarning');
      process.emitWarning('SQLite thing', 'DeprecationWarning');
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.set(process, 'emitWarning', original);
    }
  });
});

describe('copyDatabase', () => {
  it('copies a database without writing to it, and the copy can be upgraded', () => {
    const dir = tempDir();
    const path = join(dir, 'db.sqlite');
    const writer = openStore({ path });
    const id = 'copied';
    writer.insertEvents([
      item(
        ev('session.start', { source: null, model: null, sessionTitle: null }, { sessionId: id }),
      ),
    ]);
    writer.close();
    const raw = rawDb(path);
    raw.exec('DROP TABLE mcp_servers');
    raw.exec('DROP TABLE guard_decisions');
    raw.exec('DROP TABLE guard_checks');
    raw.exec('DROP TABLE session_modes');
    raw.exec('DROP TABLE sandbox_runs');
    raw.exec('PRAGMA user_version = 1');
    raw.close();
    const before = readFileSync(path);

    const target = join(dir, 'copy.sqlite');
    copyDatabase(path, target);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(mode(target)).toBe(0o600);
    const copy = openStore({ path: target });
    expect(copy.counts().events).toBe(1);
    expect(copy.getPriorContext(id).knownMcpServers).toEqual([]);
    copy.close();
  });

  it('fails clearly for a missing source and never replaces an existing target', () => {
    const dir = tempDir();
    expect(() => {
      copyDatabase(join(dir, 'missing.sqlite'), join(dir, 'copy.sqlite'));
    }).toThrow(/does not exist/);
    expect(existsSync(join(dir, 'copy.sqlite'))).toBe(false);
    const path = join(dir, 'db.sqlite');
    openStore({ path }).close();
    const target = join(dir, 'taken.sqlite');
    writeFileSync(target, 'keep');
    expect(() => {
      copyDatabase(path, target);
    }).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('keep');
  });

  it('fails for a file that is not a database', () => {
    const dir = tempDir();
    const path = join(dir, 'notes.txt');
    writeFileSync(path, 'not a database, just some text that is long enough to have a header');
    expect(() => {
      copyDatabase(path, join(dir, 'copy.sqlite'));
    }).toThrow();
  });
});
