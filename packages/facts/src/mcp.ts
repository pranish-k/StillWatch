/**
 * Reads what an MCP tool call did to this computer from its name and input.
 *
 * MCP has no standard input shape, so this relies on conventions: a verb in
 * the tool name (`write_file`, `readFile`) and common argument names (`path`,
 * `source`, `command`). It errs toward fewer facts:
 * - Only absolute paths, `~` paths, and `file://` URIs count. A relative path
 *   such as `README.md` often names a file in a remote repository.
 * - Text counts as a command only when the tool's name or the text itself
 *   looks like a command line.
 */
import {
  normalizeInputKey,
  parseMcpToolName,
  type FileOp,
  type JsonValue,
  type ToolCall,
} from '@stillwatch/schema';
import { forEachString } from './text';

export type McpFileAccess = { path: string; op: FileOp };

export type McpCallFacts = {
  files: McpFileAccess[];
  /** A shell command line the server was asked to run. */
  command: string | null;
  /** Directory the command runs in, when the input names one. */
  cwd: string | null;
  /** True when the tool's name says it writes or deletes. */
  writes: boolean;
};

const MAX_PATH = 4_096;
const INPUT_BUDGET = 1_000_000;

const DELETE_VERBS = new Set(['delete', 'remove', 'unlink', 'rm', 'rmdir', 'trash']);
const WRITE_VERBS = new Set([
  'write',
  'create',
  'edit',
  'update',
  'append',
  'save',
  'put',
  'insert',
  'replace',
  'patch',
  'modify',
  'overwrite',
  'move',
  'mv',
  'rename',
  'copy',
  'cp',
  'touch',
  'mkdir',
]);
const READ_VERBS = new Set(['read', 'cat', 'content', 'contents', 'grep', 'view', 'load', 'open']);
const LIST_VERBS = new Set([
  'list',
  'ls',
  'tree',
  'glob',
  'stat',
  'info',
  'metadata',
  'exists',
  'search',
  'find',
]);
const MOVE_VERBS = new Set(['move', 'mv', 'rename']);
const EXEC_VERBS = new Set([
  'run',
  'exec',
  'execute',
  'shell',
  'bash',
  'sh',
  'zsh',
  'terminal',
  'command',
  'commands',
  'cmd',
  'spawn',
  'process',
]);

const PATH_KEYS = new Set([
  'path',
  'paths',
  'filepath',
  'filepaths',
  'filename',
  'filenames',
  'file',
  'files',
  'absolutepath',
  'fullpath',
  'localpath',
  'targetpath',
  'targetfile',
  'target',
  'inputpath',
  'inputfile',
  'notebookpath',
  'directory',
  'dir',
  'folder',
  'uri',
  'uris',
  'fileuri',
]);
const SOURCE_KEYS = new Set(['source', 'src', 'sourcepath', 'from', 'frompath', 'oldpath']);
const DESTINATION_KEYS = new Set([
  'destination',
  'dest',
  'destinationpath',
  'destpath',
  'to',
  'topath',
  'newpath',
]);
/** Where a tool that otherwise only reads, such as a screenshot tool, saves its result. */
const OUTPUT_KEYS = new Set(['outputpath', 'outputfile', 'savepath', 'saveto']);
const COMMAND_KEYS = new Set(['command', 'cmd', 'commandline', 'shellcommand', 'commands']);
/** Keys whose one-word value can name the operation. */
const ACTION_KEYS = new Set(['command', 'action', 'operation', 'mode']);
const ARGUMENT_KEYS = new Set(['args', 'argv', 'arguments']);
const CWD_KEYS = new Set(['cwd', 'workdir', 'workingdirectory', 'workingdir']);

/** Lowercase words of a tool or server name: `readFile` and `read_file` are both `read`, `file`. */
function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
}

const some = (list: readonly string[], set: ReadonlySet<string>): boolean =>
  list.some((w) => set.has(w));

/** What a tool does to the paths it is given, or null when no known verb says so. */
function operationOf(toolWords: readonly string[]): FileOp | null {
  if (some(toolWords, DELETE_VERBS)) return 'delete';
  if (some(toolWords, WRITE_VERBS)) return 'write';
  if (some(toolWords, READ_VERBS)) return 'read';
  if (some(toolWords, LIST_VERBS)) return 'list';
  return null;
}

/** The operation some tools take as an argument, such as `command: "view"` for a text editor. */
function actionWords(tool: ToolCall): string[] {
  for (const [key, value] of Object.entries(tool.input)) {
    if (!ACTION_KEYS.has(normalizeInputKey(key)) || typeof value !== 'string') continue;
    if (/^[\w-]{1,40}$/.test(value)) return words(value);
  }
  return [];
}

/** The local path in `text`, or null when it is relative, a remote URI, or not a path. */
function localPath(text: string): string | null {
  if (text.length > MAX_PATH || text.includes('\n') || text.includes('\0')) return null;
  if (/^file:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (url.hostname !== '' && url.hostname !== 'localhost') return null;
      return decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  }
  return text.startsWith('/') || text === '~' || text.startsWith('~/') ? text : null;
}

/** Normalized name of the closest object key in a JSON pointer, skipping array indexes. */
function keyOf(pointer: string): string {
  const parts = pointer.split('/');
  for (let i = parts.length - 1; i > 0; i--) {
    const part = parts[i] ?? '';
    if (!/^\d+$/.test(part))
      return normalizeInputKey(part.replaceAll('~1', '/').replaceAll('~0', '~'));
  }
  return '';
}

/** Single-quotes one argument so joining a program with its arguments parses back to the same words. */
function quoteArgument(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

function strings(value: JsonValue | undefined): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((v) => typeof v === 'string');
}

function commandOf(tool: ToolCall, executes: boolean): string | null {
  let command: string | null = null;
  let args: string[] = [];
  for (const [key, value] of Object.entries(tool.input)) {
    const name = normalizeInputKey(key);
    if (ARGUMENT_KEYS.has(name)) args = strings(value) ?? [];
    if (!COMMAND_KEYS.has(name) || command !== null) continue;
    if (typeof value === 'string') command = value;
    else {
      const list = strings(value);
      if (list === null || list.length === 0) continue;
      // `commands` is a list of command lines; `command` as a list is one argument vector.
      command = name === 'commands' ? list.join('\n') : list.map(quoteArgument).join(' ');
    }
  }
  if (command === null || command.trim() === '') return null;
  // Editors take `command: "view"`. A lone word is a command only for a tool that runs things.
  if (!executes && !/\s/.test(command.trim())) return null;
  return [command, ...args.map(quoteArgument)].join(' ');
}

/** Files, command, and intent of one MCP tool call. Pure and bounded. */
export function readMcpCall(tool: ToolCall): McpCallFacts {
  const parsed = parseMcpToolName(tool.name);
  const toolWords = words(parsed?.tool ?? tool.name);
  const action = actionWords(tool);
  // The argument is more exact than the name: an edit tool can also only view. A path that
  // goes to a tool with no known verb was at least read.
  const op = operationOf(action) ?? operationOf(toolWords) ?? 'read';
  const moves = some([...action, ...toolWords], MOVE_VERBS);
  const files: McpFileAccess[] = [];
  let cwd: string | null = null;

  forEachString(tool.input, INPUT_BUDGET, (text, pointer) => {
    const key = keyOf(pointer);
    if (CWD_KEYS.has(key)) {
      cwd ??= localPath(text);
      return;
    }
    const source = SOURCE_KEYS.has(key);
    const known =
      source ||
      PATH_KEYS.has(key) ||
      DESTINATION_KEYS.has(key) ||
      OUTPUT_KEYS.has(key) ||
      // A browser or fetch server given a file:// URL reads a local file.
      (key === 'url' && /^file:/i.test(text));
    if (!known) return;
    const path = localPath(text);
    if (path === null) return;
    if (OUTPUT_KEYS.has(key)) files.push({ path, op: 'write' });
    else if (source && op === 'write') files.push({ path, op: moves ? 'delete' : 'read' });
    else files.push({ path, op });
  });

  const executes = some([...toolWords, ...words(parsed?.server ?? '')], EXEC_VERBS);
  return {
    files,
    command: commandOf(tool, executes),
    cwd,
    writes: op === 'write' || op === 'delete',
  };
}
