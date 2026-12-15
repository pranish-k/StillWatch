import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_HOOK_EVENTS } from '@stillwatch/adapter-claude';
import { createDefaultConfig, type StillwatchConfig } from '@stillwatch/schema';
import {
  addHooksToSettings,
  checkHookInstall,
  guardHookState,
  planGuardEntry,
  planHookEntries,
  removeHooksFromSettings,
  setGuardInSettings,
  SettingsParseError,
} from './index';

const SCRIPT = '/home/u/.stillwatch/bin/hook.sh';
const capture = planHookEntries({
  hookScript: SCRIPT,
  agent: 'claude-code',
  events: CLAUDE_HOOK_EVENTS,
});
const guard = planGuardEntry({ port: 7391, strict: false });
const strict = planGuardEntry({ port: 7391, strict: true });

const userSettings = JSON.stringify({
  model: 'opus',
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
  },
});

function installed(): { text: string; created: string[] } {
  const add = addHooksToSettings(userSettings, capture);
  return { text: add.text, created: add.createdEventKeys };
}

type Group = { matcher?: string; hooks: Record<string, unknown>[] };
const preToolUse = (text: string): Group[] =>
  (JSON.parse(text) as { hooks: { PreToolUse: Group[] } }).hooks.PreToolUse;

describe('planGuardEntry', () => {
  it('points at the collector on 127.0.0.1 with a 2 second timeout', () => {
    expect(guard).toEqual({
      matcher: '^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*)$',
      url: 'http://127.0.0.1:7391/hook/pre-tool-use',
      timeoutSec: 2,
      blockOnFailure: false,
    });
    expect(strict.blockOnFailure).toBe(true);
  });

  it('matches the guarded tools and leaves read-only tools alone', () => {
    const matcher = new RegExp(guard.matcher);
    for (const name of ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch'])
      expect(matcher.test(name)).toBe(true);
    expect(matcher.test('mcp__github__create_issue')).toBe(true);
    for (const name of ['Read', 'Grep', 'Glob', 'WebSearch', 'TodoWrite', 'BashOutput'])
      expect(matcher.test(name)).toBe(false);
  });
});

describe('setGuardInSettings', () => {
  it('adds the entry in its own group after every other group, keeping the rest', () => {
    const { text } = installed();
    const result = setGuardInSettings(text, guard);
    expect(result).toMatchObject({ changed: true, added: true, removed: 0 });
    const groups = preToolUse(result.text);
    expect(groups.at(0)?.matcher).toBe('Bash');
    expect(groups.at(-1)).toEqual({
      matcher: guard.matcher,
      hooks: [{ type: 'http', url: guard.url, timeout: 2 }],
    });
    expect((JSON.parse(result.text) as { model: string }).model).toBe('opus');
    expect(result.text.endsWith('}\n')).toBe(true);
  });

  it('is idempotent and leaves a matching entry where it is', () => {
    const once = setGuardInSettings(installed().text, guard);
    const twice = setGuardInSettings(once.text, guard);
    expect(twice).toEqual({ text: once.text, changed: false, removed: 0, added: false });
  });

  it('switches between guard and strict in one entry', () => {
    const asGuard = setGuardInSettings(installed().text, guard).text;
    const asStrict = setGuardInSettings(asGuard, strict);
    expect(asStrict).toMatchObject({ changed: true, removed: 1, added: true });
    const ours = preToolUse(asStrict.text).filter((g) => g.matcher === guard.matcher);
    expect(ours).toHaveLength(1);
    expect(ours[0]?.hooks[0]).toMatchObject({ onFailure: 'block' });
    expect(guardHookState(asStrict.text, 7391)).toBe('strict');
  });

  it('replaces an entry for an old port, and repairs duplicates', () => {
    const old = setGuardInSettings(installed().text, planGuardEntry({ port: 7000, strict: false }));
    expect(guardHookState(old.text, 7391)).toBe('different');
    const fixed = setGuardInSettings(old.text, guard);
    expect(guardHookState(fixed.text, 7391)).toBe('guard');

    const root = JSON.parse(fixed.text) as { hooks: { PreToolUse: Group[] } };
    root.hooks.PreToolUse.push({ hooks: [{ type: 'http', url: guard.url, timeout: 2 }] });
    const doubled = JSON.stringify(root);
    expect(guardHookState(doubled, 7391)).toBe('different');
    expect(guardHookState(setGuardInSettings(doubled, guard).text, 7391)).toBe('guard');
  });

  it('removes only the guard entry, leaving the user and capture hooks as they were', () => {
    const { text } = installed();
    const added = setGuardInSettings(text, guard);
    const removed = setGuardInSettings(added.text, null);
    expect(removed).toMatchObject({ changed: true, removed: 1, added: false });
    expect(removed.text).toBe(text);
    expect(setGuardInSettings(text, null)).toMatchObject({ changed: false, text });
  });

  it('never touches a user http hook to another address', () => {
    const own = JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'http', url: 'http://localhost:8080/check' }] }] },
    });
    expect(setGuardInSettings(own, null).changed).toBe(false);
    const added = setGuardInSettings(own, guard);
    expect(preToolUse(setGuardInSettings(added.text, null).text)).toEqual(preToolUse(own));
  });

  it('removes the event key it leaves empty only when Stillwatch created it', () => {
    const bare = setGuardInSettings('{}', guard).text;
    expect(JSON.parse(setGuardInSettings(bare, null, ['PreToolUse']).text)).toEqual({ hooks: {} });
    expect(JSON.parse(setGuardInSettings(bare, null).text)).toEqual({ hooks: { PreToolUse: [] } });
  });

  it('refuses settings it cannot read, without changing them', () => {
    expect(() => setGuardInSettings('{ not json', guard)).toThrow(SettingsParseError);
    expect(() => setGuardInSettings('{"hooks": []}', guard)).toThrow(SettingsParseError);
    expect(() => setGuardInSettings('{"hooks": {"PreToolUse": {}}}', guard)).toThrow(
      SettingsParseError,
    );
  });

  it('uninstall removes the guard together with the capture hooks', () => {
    const { text, created } = installed();
    const withGuard = setGuardInSettings(text, strict, created).text;
    const unguarded = setGuardInSettings(withGuard, null, created);
    const removed = removeHooksFromSettings(unguarded.text, SCRIPT, created);
    expect(JSON.parse(removed.text)).toEqual(JSON.parse(userSettings));
  });
});

describe('guardHookState', () => {
  it('reads none, guard, strict, and different', () => {
    const { text } = installed();
    expect(guardHookState(null, 7391)).toBe('none');
    expect(guardHookState(text, 7391)).toBe('none');
    expect(guardHookState(setGuardInSettings(text, guard).text, 7391)).toBe('guard');
    expect(guardHookState(setGuardInSettings(text, strict).text, 7391)).toBe('strict');
    expect(guardHookState('{ broken', 7391)).toBe('none');
  });
});

describe('checkHookInstall guard status', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function configWith(mode: StillwatchConfig['mode'], settings: string) {
    const dir = await mkdtemp(join(tmpdir(), 'stillwatch-guard-'));
    dirs.push(dir);
    const settingsPath = join(dir, 'settings.json');
    await writeFile(settingsPath, settings);
    const config: StillwatchConfig = {
      ...createDefaultConfig(0),
      mode,
      install: {
        installedAt: 0,
        scope: 'user',
        settingsPath,
        settingsExisted: true,
        backupPath: null,
        events: [],
        hookScript: SCRIPT,
        nodePath: '',
        cliPath: '',
        claudeVersion: null,
        stillwatchVersion: '',
      },
    };
    return checkHookInstall(config, { claudeVersion: '2.1.347' });
  }

  it('matches when the entry is what the mode needs', async () => {
    const { text } = installed();
    expect((await configWith('watch', text)).guard).toEqual({
      mode: 'watch',
      hook: 'none',
      matches: true,
    });
    const withGuard = setGuardInSettings(text, guard).text;
    expect((await configWith('guard', withGuard)).guard).toMatchObject({ matches: true });
  });

  it('does not match when the mode and the entry disagree', async () => {
    const { text } = installed();
    expect((await configWith('strict', text)).guard).toEqual({
      mode: 'strict',
      hook: 'none',
      matches: false,
    });
    const withGuard = setGuardInSettings(text, guard).text;
    expect((await configWith('watch', withGuard)).guard).toMatchObject({
      hook: 'guard',
      matches: false,
    });
    expect((await configWith('strict', withGuard)).guard.matches).toBe(false);
  });

  it('reports the mode with no entry when Stillwatch is not installed', async () => {
    const status = await checkHookInstall(
      { ...createDefaultConfig(0), mode: 'guard' },
      { claudeVersion: null },
    );
    expect(status.guard).toEqual({ mode: 'guard', hook: 'none', matches: false });
  });
});
