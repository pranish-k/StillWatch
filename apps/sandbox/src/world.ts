/** Fills the writable directories before a run, and lists them before and after. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import {
  INPUT_ITEM,
  placedPath,
  rootPath,
  runsBeforeCommit,
  SANDBOX_HOME,
  SANDBOX_INPUT,
  SANDBOX_LIMITS,
  SANDBOX_PROJECT,
  type SandboxRunSpec,
  type Tree,
  type TreeEntry,
} from '@stillwatch/sandbox';

/** Copies the fake home and the project in, makes the project a repository, and places the item. */
export function prepareWorld(spec: SandboxRunSpec, hook: string): { item: string; head: string } {
  for (const { name, root, path, mode } of spec.files) {
    place(join(SANDBOX_INPUT, name), join(rootPath(root), path), mode);
  }
  const head = createRepository(hook);
  const item = placedPath(spec);
  if (spec.run.how !== 'command') place(join(SANDBOX_INPUT, INPUT_ITEM), item, 0o755);
  return { item, head };
}

function place(source: string, target: string, mode: number): void {
  fs.mkdirSync(dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  fs.chmodSync(target, mode);
}

/** A new repository has no hooks, filters, or settings of the project's, so git runs none of it. */
function createRepository(hook: string): string {
  const git = (...args: string[]): string => {
    const run = spawnSync('/usr/bin/git', args, {
      cwd: SANDBOX_PROJECT,
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin',
        HOME: '/nonexistent',
        GIT_AUTHOR_NAME: 'Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      },
    });
    if (run.status !== 0) throw new Error(`git ${args[0] ?? ''} failed: ${run.stderr}`);
    return run.stdout.trim();
  };
  git('init', '--quiet', '--initial-branch=main', '--template=');
  fs.mkdirSync(join(SANDBOX_PROJECT, '.git/info'));
  fs.mkdirSync(join(SANDBOX_PROJECT, '.git/hooks'));
  fs.writeFileSync(join(SANDBOX_PROJECT, '.git/info/exclude'), '.env\n');
  if (runsBeforeCommit(hook)) {
    git('commit', '--quiet', '--allow-empty', '--message=Start the project');
    git('add', '--all');
    fs.writeFileSync(join(SANDBOX_PROJECT, '.git/COMMIT_EDITMSG'), 'Update the project\n');
  } else {
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '--message=Start the project');
  }
  return git('rev-parse', 'HEAD');
}

/**
 * Lists everything below the writable directories, never following a link.
 * With `afterwards`, when nothing else runs any more, it also opens files and
 * directories the item made unreadable, and marks them.
 */
export function listWorld(afterwards: boolean, onLimit: (limit: string) => void): Tree {
  const tree: Tree = new Map();
  let room = SANDBOX_LIMITS.changesBytes;

  const visit = (path: string): void => {
    if (tree.size >= SANDBOX_LIMITS.treeEntries) {
      onLimit('files');
      return;
    }
    const stat = fs.lstatSync(path);
    const entry: TreeEntry = {
      kind: 'other',
      size: stat.size,
      hash: null,
      target: null,
      unreadable: false,
      text: null,
    };
    tree.set(path, entry);
    if (stat.isSymbolicLink()) {
      entry.kind = 'link';
      entry.target = fs.readlinkSync(path);
      return;
    }
    if (!stat.isDirectory() && !stat.isFile()) return;
    const needed = stat.isDirectory() ? 0o500 : 0o400;
    if ((stat.mode & needed) !== needed) {
      entry.unreadable = true;
      if (!afterwards) return;
      fs.chmodSync(path, stat.mode | needed);
    }
    if (stat.isDirectory()) {
      entry.kind = 'directory';
      entry.size = 0;
      for (const name of fs.readdirSync(path)) tryVisit(join(path, name));
      return;
    }
    entry.kind = 'file';
    const data = fs.readFileSync(path);
    entry.hash = createHash('sha256').update(data).digest('hex');
    const text = data.subarray(0, Math.min(room, SANDBOX_LIMITS.changeBytes));
    room -= text.length;
    entry.text = text.toString('utf8');
  };
  const tryVisit = (path: string): void => {
    try {
      visit(path);
    } catch {
      // Such as a name that is not UTF-8. It must not hide everything else.
      if (!tree.has(path)) {
        const unknown = { size: 0, hash: null, target: null, unreadable: true, text: null };
        tree.set(path, { kind: 'other', ...unknown });
      }
    }
  };
  for (const root of [SANDBOX_HOME, SANDBOX_PROJECT, '/tmp']) {
    for (const name of fs.readdirSync(root)) tryVisit(join(root, name));
  }
  return tree;
}

/** Names the writable directories that are full, because what happened after that is unknown. */
export function fullDirectories(): string[] {
  return [SANDBOX_HOME, SANDBOX_PROJECT, '/tmp'].flatMap((path) => {
    const { bavail, ffree } = fs.statfsSync(path);
    return bavail === 0 || ffree === 0 ? [`disk space in ${path}`] : [];
  });
}
