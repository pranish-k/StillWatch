import { describe, expect, it } from 'vitest';
import {
  describeCanary,
  hookInvocation,
  planInput,
  planRun,
  startCommand,
  type SandboxItem,
} from '../src/index';
import { newCanaries } from './helpers';

const item = (path: string, content = '#!/bin/sh\necho hi\n'): SandboxItem => ({
  kind: 'script',
  root: 'project',
  path,
  entry: null,
  content: Buffer.from(content),
  run: { how: 'file' },
});
const plan = (inputDir = '/home/me/.stillwatch/sandbox/run-1/input') =>
  planRun({ id: '0123456789abcdef', image: 'stillwatch-sandbox:abc', inputDir, timeoutMs: 30_000 });
/** The value after each use of an option. */
const values = (args: string[], option: string): (string | undefined)[] =>
  args.flatMap((arg, i) => (arg === option ? [args[i + 1]] : []));

describe('planRun', () => {
  it('locks both containers down', () => {
    const { network, item: run } = plan();
    for (const { args } of [network, run]) {
      expect(args).toEqual(expect.arrayContaining(['--rm', '--read-only']));
      expect(values(args, '--cap-drop')).toEqual(['ALL']);
      expect(values(args, '--security-opt')).toEqual(['no-new-privileges', 'seccomp=builtin']);
      expect(values(args, '--pull')).toEqual(['never']);
      expect(values(args, '--log-driver')).toEqual(['none']);
      expect(values(args, '--pids-limit')).toHaveLength(1);
      expect(values(args, '--memory')).toEqual(values(args, '--memory-swap'));
      expect(values(args, '--label')[0]).toMatch(/^stillwatch-sandbox=/);
      expect(args.join(' ')).not.toMatch(/--privileged|docker\.sock|--volume|(?:^| )-v |host/);
    }
  });

  it('gives the item no network of its own, no privilege, and one read-only mount', () => {
    const { network, item: run } = plan();
    expect(values(network.args, '--network')).toEqual(['none']);
    expect(values(network.args, '--cap-add')).toEqual(['NET_ADMIN']);
    expect(values(network.args, '--mount')).toEqual([]);
    expect(values(run.args, '--network')).toEqual([`container:${network.name}`]);
    expect(values(run.args, '--cap-add')).toEqual([]);
    expect(values(run.args, '--user')).toEqual(['64001:64001']);
    expect(values(run.args, '--mount')).toEqual([
      'type=bind,src=/home/me/.stillwatch/sandbox/run-1/input,dst=/input,readonly',
    ]);
    for (const tmpfs of values(run.args, '--tmpfs'))
      expect(tmpfs).toMatch(/nosuid,nodev.*size=\d+m/);
  });

  it('keeps a path with commas and quotes one value, so it cannot add mount options', () => {
    const [mount] = values(plan('/a,dst=/etc,"b/input').item.args, '--mount');
    expect(mount).toBe('type=bind,"src=/a,dst=/etc,""b/input",dst=/input,readonly');
  });

  it('refuses values that could be read as options', () => {
    const good = { id: '0123456789abcdef', image: 'a:b', inputDir: '/x', timeoutMs: 1 };
    for (const bad of [{ id: '--rm' }, { image: '--privileged' }, { inputDir: 'x' }]) {
      expect(() => planRun({ ...good, ...bad })).toThrow(TypeError);
    }
  });
});

describe('planInput', () => {
  const canaries = newCanaries();

  it('uses no name from the item or the project on the host', () => {
    const project = [
      { path: 'A.txt', content: '1' },
      { path: 'a.txt', content: '2' },
    ];
    const { spec, files } = planInput({ item: item('scripts/evil name.sh'), project, canaries });
    for (const { name } of files) expect(name).toMatch(/^(?:item|run\.json|file-\d+)$/);
    expect(new Set(files.map((file) => file.name)).size).toBe(files.length);
    const placed = spec.files.filter((file) => file.path.toLowerCase() === 'a.txt');
    expect(placed.map((file) => file.path)).toEqual(['A.txt', 'a.txt']);
  });

  it("never takes the project's own .env or .git", () => {
    const project = [
      { path: '.env', content: 'REAL=1' },
      { path: '.git/config', content: 'REAL=1' },
      { path: '.gitignore', content: 'x' },
    ];
    const { spec, files } = planInput({ item: item('x.sh'), project, canaries });
    expect(files.some((file) => file.content === 'REAL=1')).toBe(false);
    const paths = spec.files.filter((file) => file.root === 'project').map((file) => file.path);
    expect(paths).toEqual(['.gitignore', '.env']);
  });

  it.each(['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', 'a\0b', 'x'.repeat(2000)])(
    'refuses the path %j',
    (path) => {
      expect(() => planInput({ item: item(path), project: [], canaries })).toThrow(/cannot run/);
      const project = [{ path, content: '' }];
      expect(() => planInput({ item: item('x.sh'), project, canaries })).toThrow(TypeError);
    },
  );

  it('refuses a compiled program', () => {
    const binary = item('tool', '\x7fELF\0\0');
    expect(() => planInput({ item: binary, project: [], canaries })).toThrow(/compiled program/);
  });
});

describe('canaries', () => {
  it('are new for every run and described without their value', () => {
    const [first, second] = [newCanaries(), newCanaries()];
    for (const [i, canary] of first.entries()) {
      expect(canary.value).not.toBe(second[i]?.value);
      const described = describeCanary(canary);
      expect(described.fingerprint).toMatch(/^[0-9a-f]{16}$/);
      for (const needle of canary.needles) {
        expect(needle.length).toBeGreaterThanOrEqual(20);
        expect(JSON.stringify(described)).not.toContain(needle);
      }
    }
  });
});

describe('how an item starts', () => {
  const start = (kind: SandboxItem['kind'], path: string, content: string): string[] =>
    startCommand(kind, path, Buffer.from(content), []);

  it('uses the interpreter line, then the extension, then runs the file itself', () => {
    expect(start('script', '/work/a.js', '#!/usr/bin/env node\n')).toEqual(['/work/a.js']);
    expect(start('script', '/work/a.js', 'x()')).toEqual(['/usr/local/bin/node', '/work/a.js']);
    expect(start('script', '/work/a.py', 'x')).toEqual(['/usr/bin/python3', '/work/a.py']);
    expect(start('script', '/work/a.constructor', 'x')).toEqual(['/work/a.constructor']);
    expect(start('git-hook', '/work/.husky/pre-commit', 'npm test')).toEqual([
      '/work/.husky/pre-commit',
    ]);
  });

  it('gives each hook what git gives it', () => {
    const head = 'a'.repeat(40);
    expect(hookInvocation('pre-push', head).stdin).toContain(`refs/heads/main ${head} `);
    expect(hookInvocation('commit-msg', head).args).toEqual(['.git/COMMIT_EDITMSG']);
    expect(hookInvocation('pre-commit', head)).toEqual({ args: [], stdin: '' });
  });
});
