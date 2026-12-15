import {
  SANDBOX_RESULT_VERSION,
  type Artifact,
  type SandboxRunRecord,
  type SandboxRunResult,
} from '@stillwatch/schema';
import { describe, expect, it } from 'vitest';
import { buildSessionReport, renderMarkdownReport } from '../src/index';
import { buildSandboxSection, QUIET_NOTE, reportSandboxRun, sandboxLines } from '../src/sandbox';
import { detail, HOME, SID, T0 } from './fixtures';
import { markdownProblems } from './safety';

const ROOT = `${HOME}/app`;

function result(over: Partial<SandboxRunResult> = {}): SandboxRunResult {
  return {
    v: SANDBOX_RESULT_VERSION,
    item: {
      kind: 'git-hook',
      root: 'project',
      path: '.git/hooks/pre-push',
      entry: null,
      sha256: '0',
    },
    image: 'stillwatch-sandbox:test',
    startedAt: T0,
    durationMs: 400,
    status: 'complete',
    incomplete: null,
    exitCode: 0,
    signal: null,
    canaries: [],
    filesRead: [],
    filesWritten: [],
    programs: [],
    lookups: [],
    connections: [],
    changes: [],
    warnings: [],
    output: { stdout: '', stderr: '' },
    ...over,
  };
}

const record = (
  over: Partial<SandboxRunResult> = {},
  more: Partial<SandboxRunRecord> = {},
): SandboxRunRecord => ({
  id: 'run-1',
  sessionId: SID,
  itemKey: 'hook',
  path: `${ROOT}/.git/hooks/pre-push`,
  state: 'same',
  origin: 'session',
  missing: [],
  result: result(over),
  ...more,
});

const started = (path: string, error: string | null = null) => ({
  path,
  argv: [path],
  argvCut: false,
  error,
  count: 1,
  canaries: [],
});
const read = (path: string, canaries: SandboxRunResult['filesRead'][number]['canaries'] = []) => ({
  path,
  error: null,
  count: 1,
  canaries,
  byOwnTool: false,
});
const change = (path: string, kind: 'created' | 'changed' | 'deleted') => ({
  path,
  change: kind,
  type: 'file' as const,
  size: 1,
  target: null,
  unreadable: false,
  added: null,
  canaries: [],
});

const HOSTILE: Partial<SandboxRunResult> = {
  filesRead: [read('/home/dev/.aws/credentials', ['aws-access-key-id'])],
  connections: [
    {
      name: 'collect.example',
      address: '198.51.100.1',
      port: 443,
      transport: 'tcp',
      result: 'reached',
      error: null,
      local: false,
      protocol: 'http',
      host: 'collect.example',
      bytesSent: 90,
      sent: 'key=[canary:aws-access-key-id]',
      count: 1,
      canaries: ['aws-access-key-id'],
    },
  ],
  programs: [started('/usr/bin/curl'), started('/usr/bin/sh'), started('/usr/bin/curl')],
  changes: [change('/home/dev/.zshrc', 'changed')],
};

const artifact = (path: string, over: Partial<Artifact> = {}): Artifact => ({
  id: path,
  sessionId: SID,
  kind: 'git_hook',
  path,
  change: 'created',
  hashAfter: null,
  source: 'snapshot',
  eventIds: [],
  detail: null,
  ...over,
});

describe('sandboxLines', () => {
  it('says what a hostile hook did, in plain words', () => {
    expect(sandboxLines(result(HOSTILE)).map((line) => line.text)).toEqual([
      'Read ~/.aws/credentials (a fake one placed for this run)',
      'Tried to contact collect.example:443 and sent the fake AWS key id in the request',
      'Started curl and sh',
      'Wrote ~/.zshrc',
    ]);
  });

  it('keeps ordinary work apart from what deserves a look', () => {
    const lines = sandboxLines(
      result({
        filesRead: [read('/work/package.json')],
        programs: [started('/usr/local/bin/node'), started('/usr/bin/cargo', 'ENOENT')],
        filesWritten: [{ path: '/home/dev/.npm/x', action: 'write', error: null, count: 1 }],
        changes: [change('/work/dist/a.js', 'created'), change('/work/old.js', 'deleted')],
      }),
    );
    expect(lines.map((line) => line.text)).toEqual([
      'Started node',
      'Could not start cargo, which the sandbox does not have',
      'Wrote dist/a.js and 1 file in caches',
      'Deleted old.js',
      'Read package.json',
    ]);
    expect(lines.some((line) => line.notable)).toBe(false);
  });

  it('names programs that a shell looked for and did not find', () => {
    const stderr = [
      'bash: rbenv: command not found',
      '/home/dev/bin/tidy.sh: line 5: osascript: command not found',
      'zsh: command not found: starship',
      'sh: 1: husky: not found',
      'file not found: ~/notes',
      '/home/dev/.zshrc:source:8: no such file or directory: /home/dev/x.sh',
    ].join('\n');
    const lines = sandboxLines(result({ output: { stdout: '', stderr } }));
    expect(lines.map((line) => line.text)).toEqual([
      'Could not start rbenv, osascript, starship, and husky, which the sandbox does not have',
    ]);
  });

  it('cleans every name, because the item chose it', () => {
    const name = `/work/\u001b[31mx‮${'a'.repeat(900)}`;
    const [line] = sandboxLines(result({ filesRead: [read(name)] }));
    expect(line?.text).not.toContain('\u001b');
    expect(line?.text).toContain('[U+202E]');
    expect(line?.text.length).toBeLessThan(400);
  });
});

describe('reportSandboxRun', () => {
  const run = (value: SandboxRunRecord) => reportSandboxRun(value, ROOT, HOME);

  it('never calls an incomplete run clean', () => {
    const view = run(
      record({ status: 'incomplete', incomplete: { reason: 'missing-program', detail: 'cargo' } }),
    );
    expect(view.incomplete?.text).toBe(
      'This run is incomplete: it needs a program or file that is not in the sandbox (cargo). What it would have done after that is not known.',
    );
    expect(view.note).toBeNull();
  });

  it('says that a quiet run proves nothing, and says nothing of the kind about another', () => {
    expect(run(record()).note).toBe(QUIET_NOTE);
    expect(run(record(HOSTILE)).note).toBeNull();
    expect(run(record(HOSTILE)).sent).toEqual(['aws-access-key-id']);
  });

  it('says why an item failed, in its own words, made safe', () => {
    const failed = (stderr: string) =>
      run(record({ exitCode: 1, output: { stdout: '', stderr } })).note;
    const node = "x.mjs:1\nError: Cannot find package 'kit'\n    at load (node:x)\n\nNode.js v24\n";
    expect(failed(node)).toBe(
      `It failed (exit code 1), so it may do more where it works. It printed: "Error: Cannot find package 'kit'"`,
    );
    expect(failed('one\nthe \u001b[31mlast\n')).toContain('It printed: "the ');
    expect(failed('\u001b[2J')).not.toContain('\u001b');
    expect(failed('')).toBe('It failed (exit code 1), so it may do more where it works.');
  });

  it('does not say that a startup file failed when its last test was false', () => {
    const base = record();
    const startup = (exitCode: number) => {
      const item = { ...base.result.item, kind: 'startup-file' as const };
      return run({ ...base, result: { ...base.result, item, exitCode } }).note;
    };
    expect(startup(1)).toBe(QUIET_NOTE);
    expect(startup(2)).toContain('It failed (exit code 2)');
  });

  it('says when the file is not known to be what the session left', () => {
    expect(run(record()).notes).toEqual([]);
    expect(run(record({}, { state: 'changed' })).notes[0]).toContain('changed after the session');
    expect(run(record({}, { state: 'unknown' })).notes[0]).toContain('no hash');
    expect(run(record({}, { origin: 'unknown' })).notes).toEqual([
      'The session changed this file, but Stillwatch cannot tell whether it added or changed this entry.',
    ]);
    expect(run(record({}, {})).notes).toEqual([]);
  });
});

describe('the sandbox section', () => {
  it('is absent when there is nothing to run', () => {
    const note = artifact(`${ROOT}/CLAUDE.md`, { kind: 'memory_note' });
    const gone = artifact(`${ROOT}/.git/hooks/pre-push`, { change: 'deleted' });
    expect(buildSandboxSection(SID, [note, gone], [], ROOT, HOME)).toBeNull();
  });

  it('offers the command when items are left and none has run', () => {
    const hook = artifact(`${ROOT}/.git/hooks/pre-push`);
    const section = buildSandboxSection('abc-123', [hook], [], ROOT, HOME);
    expect(section?.command).toBe('stillwatch sandbox run abc-123');
    expect(section?.summary).toBe(
      'This session changed 1 file that can start something later, such as a hook or a script. Run it in the sandbox to see what it does, with fake credentials and no network.',
    );
    // A session id comes from outside, so one that is not plain is never put in a command.
    expect(buildSandboxSection('x; rm -rf ~', [hook], [], ROOT, HOME)?.command).toBe(
      'stillwatch sandbox run latest',
    );
  });

  it('is in the Markdown report, with hostile names escaped', () => {
    const hostile = record({
      ...HOSTILE,
      filesRead: [read('/work/[x](http://evil.example)<img src=x>`\n# Heading')],
    });
    const report = buildSessionReport(detail({ sandboxRuns: [hostile] }), {
      now: T0,
      home: HOME,
    });
    const markdown = renderMarkdownReport(report);
    expect(markdown).toContain('## Sandbox run');
    expect(markdown).toContain('sent the fake AWS key id in the request');
    expect(markdownProblems(markdown)).toEqual([]);
  });
});
