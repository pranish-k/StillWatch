/** What `findItems` can tell about entries from a session's snapshots. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash } from '@stillwatch/git-tracker';
import { createRedactor } from '@stillwatch/redaction';
import type { Artifact, SessionDetail, SessionSnapshot } from '@stillwatch/schema';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { findItems } from '../src/sandbox/items';

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stillwatch-items-')));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const artifact = (kind: Artifact['kind'], path: string): Artifact => ({
  ...{ id: path, sessionId: 's', kind, path, change: 'modified', source: 'snapshot' },
  ...{ hashAfter: null, eventIds: [], detail: null },
});

/** A snapshot that watched one path outside every repository. */
const snapshot = (path: string, hash: string | null) =>
  ({
    repos: [],
    surface: [{ path, exists: hash !== null, hash, children: null, error: null }],
  }) as unknown as SessionSnapshot;

async function list(left: Artifact, start: SessionSnapshot, end: SessionSnapshot) {
  const session = { projectRoot: null, cwd: null };
  const items = await findItems({
    detail: { session, artifacts: [left] } as unknown as SessionDetail,
    ...{ start, end, home, stillwatchHome: join(home, '.stillwatch') },
    redactor: createRedactor({ fingerprintKey: new Uint8Array(32) }),
    env: { PATH: home },
  });
  return items.map((item) => [item.entry, item.origin]);
}

it('leaves out the jobs a crontab had before lines were added to it', async () => {
  const before = '0 1 * * * old\n';
  const now = `${before}0 2 * * * new\n`;
  writeFileSync(join(home, 'crontab.txt'), now);
  const program = `#!/bin/sh\nexec /bin/cat '${join(home, 'crontab.txt')}'\n`;
  writeFileSync(join(home, 'crontab'), program, { mode: 0o755 });
  const hash = (text: string): string => contentHash(Buffer.from(text));
  const at = (text: string | null) => snapshot('crontab', text === null ? null : hash(text));
  const cron = artifact('scheduled_task', 'crontab');
  expect(await list(cron, at(before), at(now))).toEqual([['line 2', 'session']]);
  expect(await list(cron, at(null), at(now))).toEqual([
    ['line 1', 'session'],
    ['line 2', 'session'],
  ]);
  // Something other than an addition: the hash no longer says which lines are old.
  expect(await list(cron, at('0 3 * * * gone\n'), at(now))).toEqual([
    ['line 1', 'unknown'],
    ['line 2', 'unknown'],
  ]);
});

it('keeps every hook of settings that were there before, and says it cannot tell', async () => {
  const path = join(home, 'settings/.claude/settings.json');
  mkdirSync(join(home, 'settings/.claude'), { recursive: true });
  const hook = (command: string) => ({ hooks: [{ type: 'command', command }] });
  writeFileSync(path, JSON.stringify({ hooks: { Stop: [hook('old'), hook('new')] } }));
  const settings = artifact('agent_config', path);
  const end = snapshot(path, 'b'.repeat(64));
  expect(await list(settings, snapshot(path, 'a'.repeat(64)), end)).toEqual([
    ['Stop', 'unknown'],
    ['Stop (2)', 'unknown'],
  ]);
  expect(await list(settings, snapshot(path, null), end)).toEqual([
    ['Stop', 'session'],
    ['Stop (2)', 'session'],
  ]);
});
