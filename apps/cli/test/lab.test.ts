/** `stillwatch lab --guard-replay` through the real command: options, errors, and output. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyFacts, type NormalizedEvent } from '@stillwatch/schema';
import { installSqliteWarningFilter, openStore } from '@stillwatch/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type CliDeps } from '../src/main';

installSqliteWarningFilter();

let root: string;
let home: string;
let db: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stillwatch-cli-lab-')));
  home = join(root, 'home');
  mkdirSync(join(home, '.stillwatch'), { recursive: true });
  db = join(root, 'copy.db');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seed(): void {
  const command = 'git push --force origin main';
  const event = {
    id: 'ev-1',
    sourceId: 'src-1',
    agent: 'claude-code',
    sessionId: 's1',
    agentId: null,
    agentType: null,
    promptId: null,
    sourceEvent: 'PreToolUse',
    ts: 1_000_000,
    cwd: home,
    permissionMode: 'default',
    transcriptPath: null,
    tool: {
      name: 'Bash',
      useId: 'toolu-1',
      category: 'shell',
      input: { command },
      response: null,
      error: null,
      isInterrupt: null,
      durationMs: null,
      mcpServer: null,
      filePath: null,
      url: null,
      command,
      sandboxDisabled: false,
      runInBackground: false,
      changedFiles: [],
    },
    kind: 'tool.pre',
    data: {},
  } satisfies NormalizedEvent;
  const store = openStore({ path: db });
  store.insertEvents([{ event, facts: emptyFacts(1), redactions: [], projectRoot: null }]);
  store.close();
}

type Run = { code: number; out: string; err: string };

async function run(args: string[]): Promise<Run> {
  let out = '';
  let err = '';
  const overrides: Partial<CliDeps> = {
    stdout: { write: (text) => (out += text), isTTY: false },
    stderr: { write: (text) => (err += text), isTTY: false },
    env: { HOME: home, STILLWATCH_HOME: join(home, '.stillwatch') },
    home,
    cwd: root,
  };
  const code = await main(['lab', ...args], overrides);
  return { code, out, err };
}

describe('stillwatch lab --guard-replay', () => {
  it('prints the replay of a database given relative to the working directory', async () => {
    seed();
    const r = await run(['--guard-replay', 'copy.db']);
    expect(r.code).toBe(0);
    expect(r.err).toContain('(read-only)');
    expect(r.out).toContain('Tool calls 1 in 1 of 1 sessions');
    expect(r.out).toContain('ask mode: 1 prompts (1 ask, 0 deny)');
    expect(r.out).not.toContain('Prompts, oldest first');
  });

  it('lists prompts with --details and prints JSON with --json', async () => {
    seed();
    const details = await run(['--guard-replay', db, '--details']);
    expect(details.out).toContain('Prompts, oldest first');
    expect(details.out).toContain('overwrites history on the remote');
    const json = await run(['--guard-replay', db, '--json']);
    expect(json.err).toBe('');
    const report = JSON.parse(json.out) as { toolCalls: number; prompts: unknown[] };
    expect(report).toMatchObject({ toolCalls: 1, prompts: [] });
  });

  it('fails clearly for a missing database', async () => {
    const r = await run(['--guard-replay', 'missing.db']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Cannot replay .*missing\.db: .*does not exist/);
  });

  it('refuses options that belong to the scenario runs', async () => {
    for (const extra of [['--benchmark'], ['--scenario', 'git-hook'], ['--keep']]) {
      const r = await run(['--guard-replay', db, ...extra]);
      expect(r.code).toBe(2);
      expect(r.err).toContain('--guard-replay cannot be combined');
    }
    const r = await run(['--details']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--details needs --guard-replay');
  });
});
