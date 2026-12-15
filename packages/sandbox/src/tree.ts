/** Compares two listings of the container's writable directories. */

export type TreeEntry = {
  kind: 'file' | 'directory' | 'link' | 'other';
  size: number;
  /** SHA-256 of a file that could be read. */
  hash: string | null;
  target: string | null;
  unreadable: boolean;
  /** A file's lines, up to a limit, or null when it was not read. */
  text: string | null;
};
export type Tree = Map<string, TreeEntry>;

export type TreeChange = {
  path: string;
  change: 'created' | 'changed' | 'deleted';
  kind: TreeEntry['kind'];
  size: number;
  target: string | null;
  unreadable: boolean;
  added: string | null;
};

const MAX_ADDED = 64 * 1024;

export function compareTrees(before: Tree, after: Tree): TreeChange[] {
  const changes: TreeChange[] = [];
  for (const [path, now] of after) {
    const was = before.get(path);
    if (was !== undefined && sameEntry(was, now)) continue;
    changes.push(describe(path, was === undefined ? 'created' : 'changed', now, was?.text ?? ''));
  }
  for (const [path, was] of before) {
    if (!after.has(path)) changes.push(describe(path, 'deleted', { ...was, text: null }, ''));
  }
  return changes;
}

function sameEntry(a: TreeEntry, b: TreeEntry): boolean {
  if (a.kind !== b.kind || a.target !== b.target || a.unreadable !== b.unreadable) return false;
  return a.kind !== 'file' || (a.hash === b.hash && a.size === b.size);
}

function describe(
  path: string,
  change: TreeChange['change'],
  entry: TreeEntry,
  oldText: string,
): TreeChange {
  const old = new Set(oldText.split('\n'));
  const added = (entry.text ?? '').split('\n').filter((line) => line !== '' && !old.has(line));
  return {
    path,
    change,
    kind: entry.kind,
    size: entry.size,
    target: entry.target,
    unreadable: entry.unreadable,
    added: added.length === 0 ? null : added.join('\n').slice(0, MAX_ADDED),
  };
}
