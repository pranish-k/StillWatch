/**
 * The contents of a run's input directory. Files are numbered, so no name
 * from a project or an item is ever used as a name on the host: a hostile one
 * cannot leave the directory, and two that differ only in case cannot collide.
 */
import type { SandboxRoot } from '@stillwatch/schema';
import { fakeEnvFile, fakeHome, type Canary, type SandboxFile } from './canaries';
import { toContainerFile, type ScriptContext } from './command';
import { isSafeRelativePath, itemProblem, type SandboxItem, type SandboxRunSpec } from './item';
import { INPUT_ITEM, INPUT_SPEC, SANDBOX_LIMITS } from './layout';

export type SandboxInput = {
  spec: SandboxRunSpec;
  /** File name in the input directory, and its content. */
  files: { name: string; content: string | Uint8Array }[];
};

/** Throws a TypeError for an item or a file that cannot be placed. */
export function planInput(options: {
  item: SandboxItem;
  /** The project's files. Its `.env` and `.git` are replaced by the sandbox's own. */
  project: readonly SandboxFile[];
  /** Scripts in the home directory that the item starts. They never replace a fake file. */
  home?: readonly SandboxFile[];
  canaries: readonly Canary[];
  /** This computer's directories, which the item and its scripts may name in full. */
  paths?: ScriptContext;
  timeoutMs?: number;
}): SandboxInput {
  const { item, project, home = [], canaries, timeoutMs = SANDBOX_LIMITS.timeoutMs } = options;
  const translate = (content: string | Uint8Array): string | Uint8Array =>
    options.paths === undefined || typeof content === 'string'
      ? content
      : toContainerFile(content, options.paths);
  const problem = itemProblem(item);
  if (problem !== null) throw new TypeError(`This item cannot run in the sandbox: ${problem}.`);
  const own = project.filter((file) => !/^\.(?:git\/|env$)/.test(file.path));
  const placed: { root: SandboxRoot; file: SandboxFile }[] = [
    ...home.map((file) => ({ root: 'home' as const, file })),
    ...fakeHome(canaries).map((file) => ({ root: 'home' as const, file })),
    ...[...own, fakeEnvFile(canaries)].map((file) => ({ root: 'project' as const, file })),
  ];
  const spec: SandboxRunSpec = {
    v: 1,
    kind: item.kind,
    root: item.root,
    path: item.path,
    run: item.run.how === 'command' ? { how: 'command', stdin: item.run.stdin } : item.run,
    timeoutMs,
    files: [],
  };
  const content = item.run.how === 'command' ? item.run.script : translate(item.content);
  const files: SandboxInput['files'] = [{ name: INPUT_ITEM, content }];
  for (const [index, { root, file }] of placed.entries()) {
    if (!isSafeRelativePath(file.path)) {
      throw new TypeError('A project file has a path the sandbox cannot use.');
    }
    const name = `file-${index}`;
    spec.files.push({ name, root, path: file.path, mode: (file.mode ?? 0o644) & 0o777 });
    files.push({ name, content: translate(file.content) });
  }
  files.push({ name: INPUT_SPEC, content: JSON.stringify(spec) });
  return { spec, files };
}
