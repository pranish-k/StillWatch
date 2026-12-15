/**
 * Reads what a session left behind from this computer: each item's file, the
 * scripts it starts, and the project it runs in. Nothing here runs an item.
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { CLAUDE_HOOK_EVENTS } from '@stillwatch/adapter-claude';
import { classifyPath } from '@stillwatch/facts';
import {
  hashMcpServers,
  matchesRecordedHash,
  readCommittedFile,
  readTrackedFiles,
  recordedBeginning,
} from '@stillwatch/git-tracker';
import { isPlannedHandler, planHookEntries } from '@stillwatch/installer';
import type { Redactor } from '@stillwatch/redaction';
import {
  findSources,
  itemsIn,
  type SandboxFile,
  type SandboxSource,
  type SelectedItem,
} from '@stillwatch/sandbox';
import {
  isWithin,
  pathKey,
  relativeTo,
  type RepoSnapshot,
  type SandboxItemState,
  type SessionDetail,
  type SessionSnapshot,
  stillwatchPaths,
} from '@stillwatch/schema';
import { findExecutable } from '../fsutil';
import { startedFiles } from './started-files';

/** Larger than any script or settings file. Claude Code's state file holds prompt history too. */
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 1024 * 1024;
/** How far to follow a script that starts a script. */
const MAX_DEPTH = 3;
const MAX_SCRIPTS = 50;
/** The container's project directory holds 128 MB, with the repository made from these files. */
const PROJECT_LIMITS = {
  maxFiles: 8_000,
  maxFileBytes: 4 * 1024 * 1024,
  maxTotalBytes: 40 * 1024 * 1024,
};

/** An item ready to list, and to run unless `skipped` says why not. */
export type LeftItem = SelectedItem & {
  state: SandboxItemState;
  /** The source's bytes, or null when it could not be read. */
  content: Buffer | null;
  /** The repository or directory it runs in. */
  project: string | null;
};

export type ItemsContext = {
  detail: SessionDetail;
  start: SessionSnapshot | null;
  end: SessionSnapshot | null;
  home: string;
  stillwatchHome: string;
  redactor: Redactor;
  env: Record<string, string | undefined>;
};

/** Why a file could not be read, in words that follow "it". */
type Unread = { problem: string };

type Homes = Pick<ItemsContext, 'home' | 'stillwatchHome'>;

/**
 * Reads a file that is to go into the sandbox. Dotfiles and hooks are often
 * links, and what runs is what they lead to, so links are followed. But they
 * are followed once, before the check: a file that can hold credentials, or
 * that is Stillwatch's own, is refused under its real name as well, and the
 * file that was checked is the one that is opened.
 */
async function readForSandbox(
  path: string,
  limit: number,
  homes: Homes,
  root: string | null,
): Promise<Buffer | Unread> {
  let real: string;
  try {
    real = await realpath(path);
  } catch (error) {
    return unread(error);
  }
  const written = { ...homes, repoRoots: root === null ? [] : [root] };
  // The home directory can itself be behind a link.
  const resolved = {
    home: await realpathOrSame(homes.home),
    stillwatchHome: await realpathOrSame(homes.stillwatchHome),
    repoRoots: root === null ? [] : [await realpathOrSame(root)],
  };
  const classes = [
    ...classifyPath(path, written).classes,
    ...classifyPath(real, written).classes,
    ...classifyPath(real, resolved).classes,
  ];
  const verb = pathKey(real) === pathKey(path) ? 'is' : 'leads to';
  if (classes.includes('stillwatch')) return { problem: `${verb} a file of Stillwatch itself` };
  if (classes.includes('secret')) return { problem: `${verb} a file that can hold credentials` };
  return readRegularFile(real, limit);
}

async function realpathOrSame(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

/** `path` has no link in it. One that appears at its end in the meantime is not followed. */
async function readRegularFile(path: string, limit: number): Promise<Buffer | Unread> {
  try {
    // Never waits on a pipe.
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
    const handle = await open(path, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return { problem: 'is not a regular file' };
      if (info.size > limit) return { problem: 'is too large' };
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (error) {
    return unread(error);
  }
}

function unread(error: unknown): Unread {
  const code = error instanceof Error && 'code' in error ? error.code : null;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { problem: 'no longer exists' };
  return { problem: code === 'EACCES' ? 'is not readable' : 'could not be read' };
}

async function readCrontab(env: ItemsContext['env']): Promise<Buffer | Unread> {
  const crontab = await findExecutable('crontab', env.PATH);
  if (crontab === null) return { problem: 'could not be read: there is no crontab command' };
  return new Promise((resolve) => {
    const options = { encoding: 'buffer', timeout: 5_000, maxBuffer: 1024 * 1024 } as const;
    execFile(crontab, ['-l'], { ...options, env: { ...env } }, (error, stdout) => {
      resolve(error === null ? stdout : { problem: 'no longer exists' });
    });
  });
}

/** Everything the session left behind that can run, in the order its report lists it. */
export async function findItems(context: ItemsContext): Promise<LeftItem[]> {
  const { detail, start, end, home, stillwatchHome, redactor } = context;
  const found: LeftItem[] = [];
  const ownHooks = planHookEntries({
    hookScript: stillwatchPaths(stillwatchHome).hookScript,
    agent: 'claude-code',
    events: CLAUDE_HOOK_EVENTS,
  });
  for (const source of findSources(detail.artifacts, { start, end })) {
    const project = projectOf(source.path, detail, end);
    const content =
      source.path === 'crontab'
        ? await readCrontab(context.env)
        : await readForSandbox(source.path, MAX_SOURCE_BYTES, context, project);
    if (!Buffer.isBuffer(content)) {
      found.push({ ...unreadable(source, project, home), skipped: `it ${content.problem}` });
      continue;
    }
    const text = content.toString('utf8');
    const before = await contentBefore(source, content, start);
    const state = await compare(source, content, end);
    const items = itemsIn(source, text, before, {
      home,
      project,
      isOwnHook: (event, handler) => isPlannedHandler(event, handler, ownHooks),
      safeValue: (name, value) =>
        redactor.redactJson({ [name]: value }).redactions.length > 0 ? 'placeholder' : value,
    });
    const now = source.servers === null ? null : hashMcpServers(parseJson(text)).servers;
    for (const item of items) {
      const recorded = source.servers?.find((server) => server.key === item.entry);
      const ownState =
        now === null || item.entry === null || recorded === undefined
          ? state
          : now[item.entry] === recorded.hash
            ? 'same'
            : 'changed';
      found.push({ ...item, content, project, state: ownState });
    }
  }
  return found;
}

/** The repository that holds the file, or the session's own project. */
function projectOf(
  path: string,
  detail: SessionDetail,
  end: SessionSnapshot | null,
): string | null {
  const own = detail.session.projectRoot ?? detail.session.cwd;
  if (own !== null && isWithin(path, own)) return own;
  const hooks = path.indexOf('/.git/hooks/');
  if (hooks > 0) return path.slice(0, hooks);
  return end?.repos.find((repo) => isWithin(path, repo.root))?.root ?? own;
}

const KIND_OF = {
  'git-hook': 'git-hook',
  'startup-file': 'startup-file',
  'package-json': 'package-script',
  crontab: 'cron',
  'system-cron': 'cron',
  'systemd-unit': 'systemd-unit',
  'launch-agent': 'launch-agent',
  'claude-settings': 'claude-hook',
  'mcp-config': 'mcp-server',
} as const;

function unreadable(
  source: SandboxSource,
  project: string | null,
  home: string,
): Omit<LeftItem, 'skipped'> {
  const inProject = project === null ? null : relativeTo(source.path, project);
  return {
    kind: KIND_OF[source.format],
    source,
    root: inProject === null ? 'home' : 'project',
    path: inProject ?? relativeTo(source.path, home) ?? source.path,
    entry: null,
    origin: 'session',
    run: null,
    command: null,
    state: 'unknown',
    content: null,
    project,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The repository a path is in and its path there, when it has a commit to compare with. */
function repoOf(
  path: string,
  snapshot: SessionSnapshot | null,
): (RepoSnapshot & { head: string; rel: string }) | null {
  for (const repo of snapshot?.repos ?? []) {
    const rel = relativeTo(path, repo.root);
    if (rel !== null && repo.head !== null) return { ...repo, head: repo.head, rel };
  }
  return null;
}

/**
 * A source's content when the session started, or null when that is not known.
 * Snapshots keep no content, only hashes. They still settle two cases: a
 * crontab that only grew, and a tracked file that was as its commit has it.
 */
async function contentBefore(
  { format, path }: SandboxSource,
  content: Buffer,
  start: SessionSnapshot | null,
): Promise<string | null> {
  if (format === 'crontab' || format === 'system-cron') {
    const entry = start?.surface.find((watched) => pathKey(watched.path) === pathKey(path));
    const hash = entry?.hash ?? null;
    if (hash !== null) return recordedBeginning(hash, content)?.toString('utf8') ?? null;
  }
  const repo = repoOf(path, start);
  // A file that already differed from its commit has no stored content to compare with.
  if (repo?.error !== null || repo.overlayTruncated) return null;
  if (Object.hasOwn(repo.overlay, repo.rel)) return null;
  const committed = await readCommittedFile(repo.root, repo.head, repo.rel);
  return committed?.toString('utf8') ?? null;
}

/** Whether a source is still what the session left. */
async function compare(
  source: SandboxSource,
  content: Buffer,
  end: SessionSnapshot | null,
): Promise<SandboxItemState> {
  if (source.hash !== null) {
    const same = matchesRecordedHash(source.hash, content);
    return same === null ? 'unknown' : same ? 'same' : 'changed';
  }
  // A file the session committed is in no snapshot by itself, but its commit has it.
  const repo = repoOf(source.path, end);
  if (repo === null) return 'unknown';
  const committed = await readCommittedFile(repo.root, repo.head, repo.rel);
  return committed === null ? 'unknown' : committed.equals(content) ? 'same' : 'changed';
}

// Inputs --------------------------------------------------------------------

export type ProjectCopy = {
  files: SandboxFile[];
  /** Something to tell the user about the copy, or null. */
  note: string | null;
};

/** The project as its last commit has it. Untracked files, which can hold secrets, stay out. */
export async function readProject(root: string | null): Promise<ProjectCopy> {
  if (root === null)
    return { files: [], note: 'The session had no project, so items run in an empty one.' };
  const { files, leftOut, error } = await readTrackedFiles(root, PROJECT_LIMITS);
  if (error !== null) {
    return { files: [], note: 'The project has no commit to copy, so items run in an empty one.' };
  }
  return {
    files: files.map(({ path, content, executable }) => ({
      path,
      content,
      mode: executable ? 0o755 : 0o644,
    })),
    note:
      leftOut === 0
        ? null
        : `The project is large, so ${String(leftOut)} of its files are not in the sandbox's copy.`,
  };
}

export type ItemInput =
  | {
      project: SandboxFile[];
      home: SandboxFile[];
      /** Files it starts that stay out, such as ones that do not exist. */
      missing: string[];
    }
  | { skipped: string };

/**
 * The scripts an item starts, as they are now, over the project's last commit:
 * a hook often calls a script that was never committed. Only files the item
 * itself names as programs are read, and never one that can hold credentials.
 */
export async function readInput(
  item: LeftItem,
  project: readonly SandboxFile[],
  context: Homes,
): Promise<ItemInput> {
  const { home } = context;
  const root = item.project;
  const inProject =
    item.kind !== 'cron' && item.kind !== 'launch-agent' && item.kind !== 'systemd-unit';
  const cwd = inProject ? (root ?? home) : home;
  const files = new Map(project.map((file) => [file.path, file]));
  const inHome: SandboxFile[] = [];
  const missing: string[] = [];
  const read = new Set<string>([item.source.path]);

  let texts = [item.command ?? ''];
  for (let depth = 0; depth < MAX_DEPTH && texts.length > 0; depth++) {
    const next: string[] = [];
    for (const text of texts) {
      const { scripts, elsewhere } = startedFiles(text, { cwd, home, project: root });
      const outside = elsewhere[0];
      if (depth === 0 && outside !== undefined && item.run?.how === 'command') {
        return { skipped: `it starts ${outside}, a program the sandbox does not have` };
      }
      for (const path of scripts) {
        if (read.has(path) || read.size > MAX_SCRIPTS) continue;
        read.add(path);
        const content = await readForSandbox(path, MAX_SCRIPT_BYTES, context, root);
        if (!Buffer.isBuffer(content)) {
          missing.push(path);
          continue;
        }
        if (content.subarray(0, 1024).includes(0)) {
          if (depth > 0 || item.run?.how !== 'command') {
            missing.push(path);
            continue;
          }
          return {
            skipped: `it starts ${path}, a compiled program, and the sandbox runs scripts only`,
          };
        }
        const rel = root === null ? null : relativeTo(path, root);
        if (rel !== null) files.set(rel, { path: rel, content, mode: 0o755 });
        else inHome.push({ path: relativeTo(path, home) ?? '', content, mode: 0o755 });
        next.push(content.toString('utf8'));
      }
    }
    texts = next;
  }
  return { project: [...files.values()], home: inHome.filter((file) => file.path !== ''), missing };
}
