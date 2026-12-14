/** `stillwatch mcp` through the real command: options, scope, and clean standard output. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { emptyFacts, type JsonObject, type NormalizedEvent } from '@stillwatch/schema';
import { installSqliteWarningFilter, openStore } from '@stillwatch/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type CliDeps } from '../src/main';

installSqliteWarningFilter();

let root: string;
let home: string;
let app: string;
let other: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stillwatch-cli-mcp-')));
  home = join(root, 'home');
  app = join(home, 'app');
  other = join(home, 'other');
  mkdirSync(join(app, 'src'), { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(join(home, '.stillwatch'));
  execFileSync('git', ['init', '-q', app], { env: { ...process.env, HOME: home } });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seed(): void {
  const store = openStore({ path: join(home, '.stillwatch', 'stillwatch.db') });
  for (const [id, projectRoot] of [
    ['in-app', app],
    ['in-other', other],
  ] as const) {
    const event = {
      id: `ev-${id}`,
      sourceId: `src-${id}`,
      agent: 'claude-code',
      sessionId: id,
      agentId: null,
      agentType: null,
      promptId: null,
      sourceEvent: 'SessionStart',
      ts: 1_000_000,
      cwd: projectRoot,
      permissionMode: null,
      transcriptPath: null,
      tool: null,
      kind: 'session.start',
      data: { source: 'startup', model: null, sessionTitle: id },
    } satisfies NormalizedEvent;
    store.insertEvents([{ event, facts: emptyFacts(1), redactions: [], projectRoot }]);
  }
  store.close();
}

type Run = { code: number; replies: JsonObject[]; out: string; err: string };

/** Runs the command with these requests on standard input, then closes it. */
async function run(
  args: string[],
  requests: JsonObject[],
  over: { env?: Record<string, string>; cwd?: string; tty?: boolean } = {},
): Promise<Run> {
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = '';
  let out = '';
  let err = '';
  output.on('data', (chunk: Buffer) => (raw += chunk.toString()));
  for (const request of requests) input.write(`${JSON.stringify(request)}\n`);
  input.end();
  const overrides: Partial<CliDeps> = {
    stdout: { write: (text) => (out += text), isTTY: false },
    stderr: { write: (text) => (err += text), isTTY: false },
    stdinIsTTY: over.tty ?? false,
    stdio: { input, output },
    env: { HOME: home, STILLWATCH_HOME: join(home, '.stillwatch'), ...over.env },
    home,
    cwd: over.cwd ?? home,
  };
  const code = await main(['mcp', ...args], overrides);
  const replies = raw
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as JsonObject);
  return { code, replies, out, err };
}

const LIST: JsonObject[] = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'list_sessions',
      arguments: {},
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  },
];

function listed({ replies }: Run): { scope: unknown; ids: unknown[] } {
  const result = replies[0]!.result as JsonObject;
  const data = result.structuredContent as JsonObject;
  return {
    scope: data.scope,
    ids: (data.sessions as JsonObject[]).map((s) => s.sessionId).sort(),
  };
}

describe('stillwatch mcp', () => {
  beforeEach(seed);

  it('serves the project the client names, resolved to its repository', async () => {
    const env = { CLAUDE_PROJECT_DIR: join(app, 'src') };
    expect(listed(await run([], LIST, { env }))).toEqual({
      scope: 'project ~/app',
      ids: ['in-app'],
    });
  });

  it('falls back to the working directory', async () => {
    const env = { CLAUDE_PROJECT_DIR: '' };
    expect(listed(await run([], LIST, { env, cwd: other })).ids).toEqual(['in-other']);
  });

  it('lets the user choose another project or all of them', async () => {
    const env = { CLAUDE_PROJECT_DIR: app };
    expect(listed(await run(['--project', other], LIST, { env })).ids).toEqual(['in-other']);
    expect(listed(await run(['--all-projects'], LIST, { env }))).toEqual({
      scope: 'all projects',
      ids: ['in-app', 'in-other'],
    });
  });

  it('writes nothing but protocol messages to standard output', async () => {
    const quiet = await run([], LIST);
    expect(quiet).toMatchObject({ code: 0, out: '', err: '' });
    expect(quiet.replies).toHaveLength(1);
    const terminal = await run([], LIST, { tty: true });
    expect(terminal.out).toBe('');
    expect(terminal.err).toContain('claude mcp add');
  });

  it('rejects bad options before it starts', async () => {
    expect(await run(['--project', app, '--all-projects'], LIST)).toMatchObject({
      code: 2,
      replies: [],
    });
    const missing = await run(['--project', join(home, 'nope')], LIST);
    expect(missing).toMatchObject({ code: 1, replies: [] });
    expect(missing.err).toContain('~/nope is not a directory');
  });
});

it('works before anything was recorded', async () => {
  const { code, replies } = await run([], LIST);
  expect(code).toBe(0);
  expect(JSON.stringify(replies[0])).toContain('stillwatch status');
});
