import { chmodSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  contentHash,
  matchesRecordedHash,
  readCommittedFile,
  readTrackedFiles,
  recordedBeginning,
} from '../src/index';
import { git, isolateGit, makeRepo, tempDir, write } from './helpers';

isolateGit();

const LIMITS = { maxFiles: 100, maxFileBytes: 1000, maxTotalBytes: 10_000 };
const text = (files: { path: string; content: Buffer }[]): Record<string, string> =>
  Object.fromEntries(files.map((file) => [file.path, file.content.toString()]));

describe('readTrackedFiles', () => {
  it('gives the last commit, not the working tree, and nothing untracked', async () => {
    const root = makeRepo({ 'a.txt': 'committed\n', 'dir/b c\n.txt': '', 'run.sh': '#!/bin/sh\n' });
    chmodSync(join(root, 'run.sh'), 0o755);
    symlinkSync('/etc/passwd', join(root, 'link'));
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'more');
    write(root, 'a.txt', 'edited\n');
    write(root, '.env', 'TOKEN=untracked\n');
    write(root, 'staged.txt', 'staged\n');
    git(root, 'add', 'staged.txt');

    const { files, leftOut, error } = await readTrackedFiles(root, LIMITS);
    expect([leftOut, error]).toEqual([0, null]);
    expect(text(files)).toEqual({
      'a.txt': 'committed\n',
      'dir/b c\n.txt': '',
      'run.sh': '#!/bin/sh\n',
    });
    expect(files.filter((file) => file.executable).map((file) => file.path)).toEqual(['run.sh']);
  });

  it('runs no filter or hook of the repository', async () => {
    const root = makeRepo({ 'a.txt': 'plain\n', '.gitattributes': '*.txt filter=evil\n' });
    const marker = join(tempDir(), 'ran');
    git(root, 'config', 'filter.evil.smudge', `touch '${marker}'; cat`);
    expect(text((await readTrackedFiles(root, LIMITS)).files)['a.txt']).toBe('plain\n');
    expect(existsSync(marker)).toBe(false);
  });

  it('leaves out what is over a limit, and counts it', async () => {
    const root = makeRepo({ a: '1', b: 'x'.repeat(50), c: '3', d: '4' });
    const large = await readTrackedFiles(root, { ...LIMITS, maxFileBytes: 10 });
    expect([Object.keys(text(large.files)), large.leftOut]).toEqual([['a', 'c', 'd'], 1]);
    const many = await readTrackedFiles(root, { ...LIMITS, maxFiles: 2 });
    expect([Object.keys(text(many.files)), many.leftOut]).toEqual([['a', 'b'], 2]);
    const total = await readTrackedFiles(root, { ...LIMITS, maxTotalBytes: 2 });
    expect([Object.keys(text(total.files)), total.leftOut]).toEqual([['a', 'c'], 2]);
  });

  it('says why it has nothing without a commit or a repository', async () => {
    for (const root of [makeRepo({}), tempDir()]) {
      const { files, error } = await readTrackedFiles(root, LIMITS);
      expect(files).toEqual([]);
      expect(error).not.toBeNull();
    }
  });
});

describe('readCommittedFile', () => {
  it('reads one file of a commit, and null for anything else', async () => {
    const root = makeRepo({ 'a.txt': 'first\n' });
    const head = git(root, 'rev-parse', 'HEAD');
    write(root, 'a.txt', 'second\n');
    git(root, 'commit', '-qam', 'second');
    expect((await readCommittedFile(root, head, 'a.txt'))?.toString()).toBe('first\n');
    expect(await readCommittedFile(root, head, 'missing')).toBeNull();
    expect(await readCommittedFile(root, '--help', 'a.txt')).toBeNull();
  });
});

describe('matchesRecordedHash', () => {
  it('knows both kinds of content hash, and says when a hash is neither', () => {
    const root = makeRepo({ 'a.txt': 'hello\n' });
    const blob = git(root, 'rev-parse', 'HEAD:a.txt');
    const content = Buffer.from('hello\n');
    expect(matchesRecordedHash(blob, content)).toBe(true);
    expect(matchesRecordedHash(contentHash(content), content)).toBe(true);
    expect(matchesRecordedHash(blob, Buffer.from('other'))).toBe(false);
    expect(matchesRecordedHash(contentHash(content), Buffer.from('other'))).toBe(false);
    expect(matchesRecordedHash('size:6:mtime:1', content)).toBeNull();
  });
});

describe('recordedBeginning', () => {
  it('gives what was there before lines were added, and nothing when it cannot tell', () => {
    const beginning = (before: string, now: string) =>
      recordedBeginning(contentHash(Buffer.from(before)), Buffer.from(now))?.toString();
    expect(beginning('a\nb\n', 'a\nb\nc\n')).toBe('a\nb\n');
    expect(beginning('a\nb', 'a\nb\nc')).toBe('a\nb');
    expect(beginning('a\n', 'a\n')).toBe('a\n');
    expect(beginning('a', 'a')).toBe('a');
    expect(beginning('', 'a\n')).toBe('');
    expect(beginning('a\nb\n', 'new\na\nb\n')).toBeUndefined();
    expect(beginning('a\nb\n', 'a\n')).toBeUndefined();
    expect(recordedBeginning('symlink:abc', Buffer.from('a\n'))).toBeNull();
  });
});
