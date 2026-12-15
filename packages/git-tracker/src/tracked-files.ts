/**
 * Reads files as a commit has them, straight from the object database. The
 * working tree is never read, so nothing untracked can be in the result, and
 * no filter, hook, or attribute of the repository applies.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { DEFAULTS } from './constants';
import { Deadline } from './deadline';
import { gitBlobId, sha256Hex } from './fs-hash';
import { GitRunner } from './git-runner';
import { splitNul } from './nul';

export type TrackedFile = { path: string; content: Buffer; executable: boolean };

export type TrackedFiles = {
  files: TrackedFile[];
  /** Regular files left out because of `limits`. */
  leftOut: number;
  /** Why nothing could be read, such as a repository with no commit, or null. */
  error: string | null;
};

export type TrackedFileLimits = { maxFiles: number; maxFileBytes: number; maxTotalBytes: number };

type TreeFile = { id: string; path: string; size: number; executable: boolean };

const HEADER = /^([0-9a-f]{40,64}) blob (\d+)$/;

/** The regular files of `HEAD` in the repository at `root`. Links and submodules are left out. */
export async function readTrackedFiles(
  root: string,
  limits: TrackedFileLimits,
  options: { gitBinary?: string } = {},
): Promise<TrackedFiles> {
  const git = new GitRunner(options.gitBinary ?? 'git', new Deadline(DEFAULTS.timeoutMs));
  const cwd = resolve(root);
  const none = (error: string): TrackedFiles => ({ files: [], leftOut: 0, error });
  const tree = await git.run(['ls-tree', '-r', '-z', '-l', '--full-tree', 'HEAD'], { cwd });
  if (!tree.ok) return none(tree.error ?? 'git ls-tree failed');

  const all = splitNul(tree.stdout).flatMap((line): TreeFile[] => {
    const match = /^(100\d{3}) blob ([0-9a-f]{40,64}) +(\d+)\t([\s\S]+)$/.exec(line);
    if (match === null) return [];
    const [, mode = '', id = '', size = '', path = ''] = match;
    return [{ id, path, size: Number(size), executable: mode === '100755' }];
  });
  const chosen: TreeFile[] = [];
  let total = 0;
  for (const file of all) {
    if (file.size > limits.maxFileBytes || total + file.size > limits.maxTotalBytes) continue;
    if (chosen.length === limits.maxFiles) break;
    chosen.push(file);
    total += file.size;
  }
  if (chosen.length === 0) return { files: [], leftOut: all.length, error: null };

  const blobs = await git.run(['cat-file', '--batch'], {
    cwd,
    input: chosen.map((file) => `${file.id}\n`).join(''),
    maxBuffer: total + chosen.length * 128,
  });
  if (!blobs.ok) return none(blobs.error ?? 'git cat-file failed');
  const files: TrackedFile[] = [];
  let at = 0;
  for (const { id, path, executable } of chosen) {
    const end = blobs.stdout.indexOf(0x0a, at);
    const header = HEADER.exec(blobs.stdout.toString('latin1', at, Math.max(at, end)));
    if (header?.[1] !== id) return none('unexpected git cat-file output');
    const start = end + 1;
    at = start + Number(header[2]);
    files.push({ path, content: blobs.stdout.subarray(start, at), executable });
    at += 1; // the line break after each object
  }
  return { files, leftOut: all.length - chosen.length, error: null };
}

/** One file as `commit` has it, or null when it is not there or cannot be read. */
export async function readCommittedFile(
  root: string,
  commit: string,
  path: string,
  options: { gitBinary?: string } = {},
): Promise<Buffer | null> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return null;
  const git = new GitRunner(options.gitBinary ?? 'git', new Deadline(DEFAULTS.timeoutMs));
  const blob = await git.run(['cat-file', 'blob', `${commit}:${path}`], { cwd: resolve(root) });
  return blob.ok ? blob.stdout : null;
}

/**
 * Whether `content` is what a snapshot recorded as `hash`: a SHA-256, or the
 * git blob id of a file in a repository. Null when the hash says nothing about
 * content, as for a link or a file that was too large to read.
 */
export function matchesRecordedHash(hash: string, content: Buffer): boolean | null {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) return null;
  if (hash.length === 40) return gitBlobId('sha1', content) === hash;
  return sha256Hex(content) === hash || gitBlobId('sha256', content) === hash;
}

const MAX_APPENDED_BYTES = 1024 * 1024;

/**
 * The beginning of `content` that a snapshot outside a repository recorded as
 * `hash`, when lines were only added after it: what was there before. Null when
 * no beginning matches, so anything may have changed.
 */
export function recordedBeginning(hash: string, content: Buffer): Buffer | null {
  if (!/^[0-9a-f]{64}$/.test(hash) || content.length > MAX_APPENDED_BYTES) return null;
  const sum = createHash('sha256');
  let at = 0;
  const grownTo = (end: number): boolean => {
    sum.update(content.subarray(at, end));
    at = end;
    return sum.copy().digest('hex') === hash;
  };
  if (grownTo(0)) return content.subarray(0, 0);
  while (at < content.length) {
    const lineBreak = content.indexOf(0x0a, at);
    const end = lineBreak === -1 ? content.length : lineBreak;
    // With and without the line break, which the last line may not have had.
    if (grownTo(end) || (end < content.length && grownTo(end + 1))) return content.subarray(0, at);
  }
  return null;
}

/** SHA-256 of `content`, as snapshots record files outside repositories. */
export function contentHash(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}
