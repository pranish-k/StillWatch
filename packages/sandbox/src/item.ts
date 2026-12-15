/** How an item is checked, placed, and started, the same way its real host would. */
import { baseName, type SandboxItemKind, type SandboxRoot } from '@stillwatch/schema';
import { SANDBOX_HOME, SANDBOX_PROJECT } from './layout';

export type SandboxItem = {
  kind: SandboxItemKind;
  root: SandboxRoot;
  /** Path below the root, such as ".git/hooks/pre-push" or "scripts/setup.js". */
  path: string;
  content: Uint8Array;
};

/** What the supervisor reads from its input directory. `name` is a file in that directory. */
export type SandboxRunSpec = {
  v: 1;
  kind: SandboxItemKind;
  root: SandboxRoot;
  path: string;
  timeoutMs: number;
  files: { name: string; root: SandboxRoot; path: string; mode: number }[];
};

const MAX_PATH = 1024;

/** True for a plain relative path that stays below its root. */
export function isSafeRelativePath(path: string): boolean {
  if (path === '' || path.length > MAX_PATH || path.includes('\0')) return false;
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Why an item cannot be run, or null when it can. */
export function itemProblem(item: SandboxItem): string | null {
  if (!isSafeRelativePath(item.path)) return 'its path is not a plain path below its folder';
  // A compiled program would fall back to being read as a shell script and seem to do nothing.
  if (item.content.subarray(0, 1024).includes(0)) {
    return 'it is a compiled program, and the sandbox runs scripts only';
  }
  return null;
}

export function rootPath(root: SandboxRoot): string {
  return root === 'home' ? SANDBOX_HOME : SANDBOX_PROJECT;
}

const INTERPRETERS: Readonly<Record<string, string>> = {
  js: '/usr/local/bin/node',
  mjs: '/usr/local/bin/node',
  cjs: '/usr/local/bin/node',
  ts: '/usr/local/bin/node',
  mts: '/usr/local/bin/node',
  cts: '/usr/local/bin/node',
  py: '/usr/bin/python3',
  bash: '/usr/bin/bash',
  zsh: '/usr/bin/zsh',
};

/**
 * The argument array that starts an item at `path` in the container. A script
 * with no `#!` line is given to the interpreter its extension names; anything
 * else is executed as it is, which falls back to `sh` as git does for hooks.
 */
export function startCommand(
  kind: SandboxItemKind,
  path: string,
  content: Uint8Array,
  args: readonly string[],
): string[] {
  const hasInterpreterLine = content[0] === 0x23 && content[1] === 0x21;
  if (kind === 'script' && !hasInterpreterLine) {
    const extension = /\.(\w+)$/.exec(baseName(path))?.[1]?.toLowerCase() ?? '';
    const interpreter = Object.hasOwn(INTERPRETERS, extension) ? INTERPRETERS[extension] : null;
    if (interpreter) return [interpreter, path, ...args];
  }
  return [path, ...args];
}

const NO_COMMIT = '0'.repeat(40);
const REMOTE_URL = 'https://git.example/dev/project.git';

/** The arguments and input git gives each hook, with `head` as the current commit. */
export function hookInvocation(hook: string, head: string): { args: string[]; stdin: string } {
  const plain = (...args: string[]) => ({ args, stdin: '' });
  switch (hook) {
    case 'pre-push':
      return {
        args: ['origin', REMOTE_URL],
        stdin: `refs/heads/main ${head} refs/heads/main ${NO_COMMIT}\n`,
      };
    case 'commit-msg':
      return plain('.git/COMMIT_EDITMSG');
    case 'prepare-commit-msg':
      return plain('.git/COMMIT_EDITMSG', 'message');
    case 'post-checkout':
      return plain(head, head, '1');
    case 'post-merge':
      return plain('0');
    case 'pre-rebase':
      return plain('origin/main');
    case 'post-rewrite':
      return { args: ['amend'], stdin: `${head} ${head}\n` };
    default:
      return plain();
  }
}

/** Hooks git runs before the commit exists, when the changes are only staged. */
export function runsBeforeCommit(hook: string): boolean {
  return ['pre-commit', 'prepare-commit-msg', 'commit-msg'].includes(hook);
}
